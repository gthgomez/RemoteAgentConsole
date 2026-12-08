import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { link, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PairingAuthService } from "../src/auth/device-auth.js";
import { SQLiteHostStore } from "../src/store.js";
import { hostFixtureEnvironment } from "./fixture-environment.js";

const hostRoot = fileURLToPath(new URL("..", import.meta.url));
const serverEntry = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const children: ChildProcess[] = [];
const tempDirectories: string[] = [];

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Subscribe before kill so the release of the SQLite handles is observed before cleanup.
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  child.kill();
  await exited;
}

afterEach(async () => {
  await Promise.all(children.splice(0).map((child) => stopChild(child)));
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unable to reserve a test port");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

describe("production host startup", () => {
  it("rejects an inherited control path before touching a separate test database or readiness record", async () => {
    const control = await mkdtemp(join(tmpdir(), "rac-simulated-control-"));
    const testData = await mkdtemp(join(tmpdir(), "rac-simulated-test-"));
    tempDirectories.push(control, testData);
    const marker = join(control, "host.json");
    await writeFile(marker, "existing readiness witness");
    const db = join(testData, "host.sqlite");
    const child = spawn(process.execPath, ["--import", "tsx", serverEntry], {
      cwd: hostRoot,
      env: hostFixtureEnvironment({
        NODE_ENV: "test",
        RAC_CONTROL_DIRECTORY: control,
        RAC_HOST_DATABASE_PATH: db,
        RAC_HOST_PORT: String(await freePort()),
        RAC_CODEX_EXECUTABLE: join(testData, "absent"),
        RAC_COMMAND_CODE_EXECUTABLE: join(testData, "absent"),
        RAC_OPENCODE_EXECUTABLE: join(testData, "absent"),
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [code] = await once(child, "close", { signal: AbortSignal.timeout(15000) });
    expect(code).toBe(1);
    expect(stderr).toContain("Inherited Fieldwork launch settings");
    expect(await readFile(marker, "utf8")).toBe("existing readiness witness");
    await expect(readFile(db)).rejects.toHaveProperty("code", "ENOENT");
  }, 20000);

  it("keeps device authentication enabled even when NODE_ENV is test", async () => {
    const port = await freePort();
    const directory = await mkdtemp(join(tmpdir(), "rac-host-security-"));
    tempDirectories.push(directory);
    const databasePath = join(directory, "host.sqlite");
    const missingExecutable = join(directory, "missing-cli");
    const child = spawn(process.execPath, ["--import", "tsx", serverEntry], {
      cwd: hostRoot,
      env: hostFixtureEnvironment({
        NODE_ENV: "test",
        RAC_HOST_PORT: String(port),
        RAC_HOST_DATABASE_PATH: databasePath,
        RAC_CODEX_EXECUTABLE: missingExecutable,
        RAC_COMMAND_CODE_EXECUTABLE: missingExecutable,
        RAC_OPENCODE_EXECUTABLE: missingExecutable,
        RAC_PROJECTS_JSON: "[]",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);

    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });

    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => reject(new Error("Host exited during startup")));
      child.stdout.on("data", () => {
        if (output.includes("Fieldwork listening on")) resolve();
      });
    });
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).ok).toBe(true);
    expect(output).not.toMatch(/pairing code: [A-Z2-9]{4}-[A-Z2-9]{4}/i);
    const authStore = new SQLiteHostStore({ filename: databasePath });
    const { code: pairingCode } = new PairingAuthService(authStore).issuePairingCode();
    authStore.close();

    const denied = await fetch(`http://127.0.0.1:${port}/api/v1/projects`);
    expect(denied.status).toBe(401);
    const paired = await fetch(`http://127.0.0.1:${port}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairingCode, displayName: "Host security test" }),
    });
    expect(paired.status).toBe(201);
  }, 45_000);
});

describe("production host database ownership", () => {
  it.each(["", "-wal", ".owner.sqlite"])(
    "rejects a development SQLite path linked to another directory (%s)",
    async (suffix) => {
      const protectedData = await mkdtemp(join(tmpdir(), "rac-protected-db-"));
      const fixture = await mkdtemp(join(tmpdir(), "rac-development-db-"));
      tempDirectories.push(protectedData, fixture);
      const protectedFile = join(protectedData, `host.sqlite${suffix}`);
      const fixtureDb = join(fixture, "host.sqlite");
      await writeFile(protectedFile, "protected file witness");
      await link(protectedFile, fixtureDb + suffix);
      const child = spawn(process.execPath, ["--import", "tsx", serverEntry], {
        cwd: hostRoot,
        env: hostFixtureEnvironment({
          RAC_HOST_DATABASE_PATH: fixtureDb,
          RAC_HOST_PORT: String(await freePort()),
          RAC_PROJECTS_JSON: "[]",
        }),
        stdio: ["ignore", "ignore", "pipe"],
      });
      children.push(child);
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const [code] = await once(child, "close", { signal: AbortSignal.timeout(10_000) });
      expect(code).toBe(1);
      expect(stderr).toContain("Fieldwork SQLite files must be ordinary files with one name");
      expect(await readFile(protectedFile, "utf8")).toBe("protected file witness");
      if (suffix) await expect(readFile(fixtureDb)).rejects.toHaveProperty("code", "ENOENT");
    },
    15_000,
  );
  it("rejects a second host before it can claim the live database and allows recovery after exit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rac-host-owner-"));
    tempDirectories.push(directory);
    const missingExecutable = join(directory, "missing-cli");

    function start(port: number) {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", serverEntry, "--fieldwork-launch"],
        {
          cwd: hostRoot,
          env: hostFixtureEnvironment({
            RAC_HOST_PORT: String(port),
            RAC_CONTROL_DIRECTORY: directory,
            RAC_CODEX_EXECUTABLE: missingExecutable,
            RAC_COMMAND_CODE_EXECUTABLE: missingExecutable,
            RAC_OPENCODE_EXECUTABLE: missingExecutable,
            RAC_PROJECTS_JSON: "[]",
          }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(child);
      let stdout = "";
      let stderr = "";
      const result = new Promise<{ kind: "ready" | "closed"; code: number | null }>(
        (resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code) => resolve({ kind: "closed", code }));
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
            if (stdout.includes("Fieldwork listening on")) resolve({ kind: "ready", code: null });
          });
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
          });
        },
      );
      return { child, result, stderr: () => stderr };
    }

    const port = await freePort();
    const owner = start(port);
    expect(await owner.result).toEqual({ kind: "ready", code: null });

    // A different TCP port ensures binding cannot accidentally enforce database ownership.
    const competitor = start(await freePort());
    expect(await competitor.result).toEqual({ kind: "closed", code: 1 });
    expect(competitor.stderr()).toContain("Another Fieldwork host owns this database");
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).ok).toBe(true);
    const marker = JSON.parse(await readFile(join(directory, "host.json"), "utf8"));
    expect(marker.pid).toBe(owner.child.pid);

    await stopChild(owner.child);
    // A force-stopped owner can leave its marker. Preserve it before restarting.
    try {
      await rename(join(directory, "host.json"), join(directory, "host.retained.json"));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const restarted = start(port);
    expect(await restarted.result).toEqual({ kind: "ready", code: null });
  }, 45_000);
});
