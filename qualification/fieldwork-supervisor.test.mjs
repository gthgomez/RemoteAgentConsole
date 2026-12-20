import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequestWithHost } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const supervisor = fileURLToPath(
  new URL("../distribution/fieldwork-supervisor.mjs", import.meta.url),
);
const baseline = "1".repeat(40);
const candidate = "2".repeat(40);

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function fixtureRelease(root, id, launcherContent) {
  const directory = join(root, "releases", id);
  const launcher = "scripts/fieldwork.ps1";
  const hostEntry = "apps/host/src/server.ts";
  const webIndex = "apps/web/dist/index.html";
  const webAsset = "apps/web/dist/assets/index-test.js";
  const archive = ".fieldwork-source.tar";
  write(
    join(directory, launcher),
    launcherContent ?? "throw 'The receipt fixture must never start a host.'\n",
  );
  write(join(directory, hostEntry), "// Structural release fixture.\n");
  write(
    join(directory, webIndex),
    '<!doctype html><script type="module" src="/assets/index-test.js"></script>' + "\n",
  );
  write(join(directory, webAsset), "console.log('Fieldwork fixture');\n");
  await run("tar.exe", ["-cf", archive, launcher, hostEntry], { cwd: directory });
  const record = (path) => ({
    path,
    sha256: createHash("sha256")
      .update(readFileSync(join(directory, path)))
      .digest("hex"),
  });
  write(
    join(directory, "release.json"),
    JSON.stringify({
      schemaVersion: 1,
      revision: id,
      validation: {
        install: "passed",
        verify: "passed",
        build: "passed",
        runtimeDependencies: "passed",
      },
      archive: record(archive),
      hostEntry: record(hostEntry),
      webIndex: record(webIndex),
      webFiles: [record(webIndex), record(webAsset)],
    }),
  );
}

function reservePort() {
  return new Promise((done, fail) => {
    const listener = createServer();
    listener.once("error", fail);
    listener.listen(0, "127.0.0.1", () => done(listener));
  });
}

function close(listener) {
  return new Promise((done, fail) => listener.close((error) => (error ? fail(error) : done())));
}

test("owner maintenance binds scoped authorization to the exact sealed request while the app is offline", {
  skip: process.platform !== "win32",
  timeout: 30_000,
}, async () => {
  const parent = realpathSync(resolve(process.env.RAC_SUPERVISOR_FIXTURE_ROOT ?? tmpdir()));
  const root = mkdtempSync(join(parent, "fieldwork-owner-maintenance-"));
  const library = join(root, "library.mjs");
  const portReservation = await reservePort();
  const endpoint = portReservation.address().port;
  await close(portReservation);
  const origin = "https://fixture.tail.test.ts.net:8444";
  const live = await reservePort();
  const validation = await reservePort();
  const config = {
    id: randomUUID(),
    data: join(root, "data"),
    productionPort: live.address().port,
    validationPort: validation.address().port,
  };
  mkdirSync(config.data);
  await close(validation);
  const credential = randomBytes(32).toString("base64url");
  const generation = randomUUID();
  write(
    library,
    `${readFileSync(supervisor, "utf8")}\nexport { currentOwnerGrant, dirs, makeBackup, startMaintenance, step };\n`,
  );
  const { currentOwnerGrant, dirs, makeBackup, startMaintenance, step, releaseArtifactTree } =
    await import(pathToFileURL(library).href);
  const layout = dirs(root);
  mkdirSync(layout.approvals, { recursive: true });
  mkdirSync(layout.results, { recursive: true });
  const enroll = (token, generation) =>
    write(
      layout.maintenance,
      JSON.stringify({
        schemaVersion: 1,
        installation: config.id,
        origin,
        port: endpoint,
        generation,
        credentialDigest: createHash("sha256").update(token).digest("hex"),
      }),
    );
  enroll(credential, generation);
  write(
    layout.journal,
    JSON.stringify({
      schemaVersion: 1,
      phase: "managed",
      current: {
        id: baseline,
        manifestDigest: "a".repeat(64),
      },
      previous: null,
      pending: null,
      lastResult: null,
    }),
  );
  write(layout.status, JSON.stringify({ installedRevision: baseline, phase: "recovery-needed" }));
  await fixtureRelease(root, candidate);
  const artifact = join(root, "releases", candidate);
  const manifestPath = join(artifact, "release.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.artifactTree = await releaseArtifactTree(artifact);
  write(manifestPath, JSON.stringify(manifest));
  const manifestDigest = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
  write(
    join(layout.requests, `${candidate}.json`),
    JSON.stringify({
      installation: config.id,
      id: candidate,
      manifestDigest,
    }),
  );
  const http = await startMaintenance(layout, config);
  try {
    const witness = JSON.parse(readFileSync(layout.maintenanceReady, "utf8"));
    assert.equal(witness.installation, config.id);
    assert.equal(witness.pid, process.pid);
    assert.equal(witness.port, endpoint);
    assert.equal(
      witness.supervisorDigest,
      createHash("sha256").update(readFileSync(library)).digest("hex"),
    );
    await assert.rejects(startMaintenance(layout, config), { code: "EADDRINUSE" });
    const httpRequest = (path, { token, post, from = origin, host = new URL(origin).host } = {}) =>
      new Promise((resolve, reject) => {
        const req = httpRequestWithHost(
          {
            hostname: "127.0.0.1",
            port: endpoint,
            path,
            method: post ? "POST" : "GET",
            headers: {
              Host: host,
              Connection: "close",
              ...(token && { Authorization: `Bearer ${token}` }),
              ...(post && { Origin: from, "Content-Type": "application/json" }),
            },
            signal: AbortSignal.timeout(5000),
          },
          (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.once("error", reject);
            response.once("end", () =>
              resolve({
                status: response.statusCode,
                json: () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
              }),
            );
          },
        );
        req.once("error", reject);
        req.end(post ? JSON.stringify(post) : undefined);
      });
    assert.equal((await httpRequest("/")).status, 200);
    assert.equal((await httpRequest("/maintenance/status")).status, 401);
    assert.equal((await httpRequest("/maintenance/status", { token: "x".repeat(43) })).status, 401);
    assert.equal(
      (await httpRequest("/maintenance/status", { token: credential, host: "localhost" })).status,
      421,
    );
    const status = await (await httpRequest("/maintenance/status", { token: credential })).json();
    assert.equal(status.status.phase, "recovery-needed");
    const snapshot = async (token = credential) => {
      const response = await httpRequest("/maintenance/status", { token });
      assert.equal(response.status, 200);
      return response.json().requests.find((entry) => entry.revision === candidate);
    };
    assert.equal(status.requests.length, 1);
    const post = {
      revision: candidate,
      manifestDigest,
      operationId: status.requests[0].operationId,
      notBefore: new Date(Date.now() + 60_000).toISOString(),
    };
    assert.equal(
      (
        await httpRequest("/maintenance/authorize", {
          token: credential,
          post,
          from: "https://elsewhere.invalid",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await httpRequest("/maintenance/authorize", {
          token: credential,
          post: { ...post, manifestDigest: "b".repeat(64) },
        })
      ).status,
      409,
    );
    const originalManifest = readFileSync(manifestPath, "utf8");
    write(manifestPath, `${originalManifest}\n`);
    assert.equal(
      (await httpRequest("/maintenance/authorize", { token: credential, post })).status,
      409,
    );
    assert.equal(existsSync(join(layout.approvals, `${candidate}.json`)), false);
    write(manifestPath, originalManifest);
    assert.equal(
      (await httpRequest("/maintenance/authorize", { token: credential, post })).status,
      200,
    );
    const grant = JSON.parse(readFileSync(join(layout.approvals, `${candidate}.json`), "utf8"));
    assert.match(grant.attempt, /^[a-f0-9-]{36}$/);
    assert.equal(grant.installation, config.id);
    assert.equal(grant.manifestDigest, manifestDigest);
    assert.equal(grant.ownerGeneration, generation);
    assert.equal(grant.notBefore, post.notBefore);
    assert.equal((await snapshot()).state, "authorized");
    assert.equal(currentOwnerGrant(layout, config, grant), true);
    const rotated = randomBytes(32).toString("base64url");
    enroll(rotated, randomUUID());
    assert.equal(currentOwnerGrant(layout, config, grant), false);
    assert.equal(currentOwnerGrant(layout, config, { installation: config.id }), true);
    assert.equal((await httpRequest("/maintenance/status", { token: credential })).status, 401);
    assert.equal((await snapshot(rotated)).state, "requested");
    enroll(credential, generation);
    assert.equal(
      (await httpRequest("/maintenance/cancel", { token: credential, post })).status,
      409,
    );
    const cancel = await snapshot();
    assert.equal(
      (await httpRequest("/maintenance/cancel", { token: credential, post: cancel })).status,
      200,
    );
    assert.equal(
      (await httpRequest("/maintenance/authorize", { token: credential, post })).status,
      409,
    );

    // The worker can report rollback for an unchanged artifact. A fresh explicit
    // owner authorization creates a distinct attempt and retains the old receipt.
    const resultPath = join(layout.results, `${candidate}.json`);
    write(
      resultPath,
      JSON.stringify({
        installation: config.id,
        revision: candidate,
        status: "rolled-back",
        validation: "failed",
        attempt: grant.attempt,
      }),
    );
    const retryPost = await snapshot();
    const retry = await httpRequest("/maintenance/retry", { token: credential, post: retryPost });
    assert.equal(retry.status, 200);
    const { attempt } = await retry.json();
    const archived = join(layout.control, "maintenance-history", `${candidate}-${attempt}.json`);
    const firstReceipt = JSON.parse(readFileSync(archived, "utf8"));
    assert.equal(firstReceipt.status, "rolled-back");
    assert.equal((await snapshot()).state, "authorized");
    write(resultPath, JSON.stringify({ ...firstReceipt, attempt }));
    assert.equal(
      (await httpRequest("/maintenance/retry", { token: credential, post: retryPost })).status,
      409,
    );
    const available = await snapshot();
    assert.equal(available.state, "rolled-back");
    assert.equal(
      (await httpRequest("/maintenance/retry", { token: credential, post: available })).status,
      200,
    );
    // The current release is missing. An unrelated listener must block a
    // replacement. Once it leaves, the same grant can reach candidate validation.
    await assert.rejects(step(layout, config));
    assert.equal(JSON.parse(readFileSync(layout.journal, "utf8")).pending, null);
    assert.equal(live.listening, true);
    await close(live);
    await assert.rejects(step(layout, config), /no completed validation manifest/);
    const failedValidation = JSON.parse(readFileSync(resultPath, "utf8"));
    assert.equal(failedValidation.status, "rolled-back");
    assert.equal(failedValidation.validation, "failed");
    assert.notEqual(failedValidation.attempt, attempt);
    const state = JSON.parse(readFileSync(layout.journal, "utf8"));
    assert.equal(state.pending, null);

    // Reproduce interruption after backup followed by loss of the candidate.
    // There is no trusted prior launcher, but no process is using the database.
    const database = join(config.data, "host.sqlite");
    const persisted = new DatabaseSync(database);
    persisted.exec("CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES('before');");
    persisted.close();
    const nonce = randomUUID();
    mkdirSync(layout.backups, { recursive: true });
    const snapshotPath = join(layout.backups, `${nonce}.sqlite`);
    const protectedFile = join(root, "unrelated-protected-fixture");
    write(protectedFile, "preserve the protected fixture");
    linkSync(protectedFile, `${database}-wal`);
    await assert.rejects(makeBackup(database, snapshotPath), /one ordinary local name/);
    assert.equal(readFileSync(protectedFile, "utf8"), "preserve the protected fixture");
    assert.equal(existsSync(snapshotPath), false);
    unlinkSync(`${database}-wal`);
    const backupDigest = await makeBackup(database, snapshotPath);
    const partial = new DatabaseSync(database);
    partial.exec("UPDATE retained SET value='candidate migration';");
    partial.close();
    unlinkSync(manifestPath);
    write(
      layout.journal,
      JSON.stringify({
        ...state,
        pending: {
          id: candidate,
          manifestDigest,
          prior: state.current,
          phase: "activating",
          validation: "passed",
          nonce,
          backupDigest,
        },
      }),
    );
    await assert.rejects(step(layout, config), /no completed validation manifest/);
    const restored = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(restored.prepare("SELECT value FROM retained").get().value, "before");
    } finally {
      restored.close();
    }
    assert.equal(JSON.parse(readFileSync(layout.journal, "utf8")).pending, null);

    // An already-held, identifiable candidate can also finish activation
    // after an interruption and the loss of the prior release.
    write(manifestPath, originalManifest);
    const instance = randomUUID();
    const activate = join(config.data, "activate");
    write(
      join(config.data, "host.json"),
      JSON.stringify({
        instance,
        pid: process.pid,
        port: config.productionPort,
        revision: candidate,
      }),
    );
    const held = createHttpServer((request, response) => {
      if (request.url === "/api/v1/projects") {
        response.statusCode = existsSync(activate) ? 401 : 503;
        return response.end();
      }
      if (request.url === "/api/v1/health") return response.end('{"status":"ok"}');
      const route = request.url === "/" ? "index.html" : "assets/index-test.js";
      response.end(readFileSync(join(artifact, "apps/web/dist", route)));
    });
    await new Promise((resolve, reject) => {
      held.once("error", reject);
      held.listen(config.productionPort, "127.0.0.1", resolve);
    });
    try {
      write(
        layout.journal,
        JSON.stringify({
          ...state,
          pending: {
            id: candidate,
            manifestDigest,
            prior: state.current,
            phase: "activating",
            validation: "passed",
            nonce,
            backupDigest,
          },
        }),
      );
      const completed = await step(layout, config);
      assert.equal(completed.current.id, candidate);
      assert.equal(completed.lastResult.status, "activated");
      assert.equal(readFileSync(activate, "utf8"), instance);
    } finally {
      await close(held);
    }
  } finally {
    if (live.listening) await close(live);
    await close(http);
    const owned = realpathSync(root);
    assert.equal(dirname(owned), parent);
    rmSync(owned, { recursive: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the Windows launcher removes inherited database settings and protects its fixture host", {
  skip: process.platform !== "win32",
  timeout: 60_000,
}, async () => {
  const parent = realpathSync(resolve(process.env.RAC_SUPERVISOR_FIXTURE_ROOT ?? tmpdir()));
  const workspace = mkdtempSync(join(parent, "fieldwork-launcher-environment-"));
  const data = join(workspace, "data");
  const inheritedControl = join(workspace, "inherited-control");
  const witness = join(inheritedControl, "host.json");
  const overriddenDatabase = join(workspace, "overridden.sqlite");
  const launcher = fileURLToPath(new URL("../scripts/fieldwork.ps1", import.meta.url));
  const listener = await reservePort();
  const port = String(listener.address().port);
  await close(listener);
  write(witness, "Synthetic inherited readiness");
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^RAC_/i.test(key)),
  );
  const absentRuntime = join(workspace, "agent-not-installed.exe");
  Object.assign(environment, {
    RAC_CONTROL_DIRECTORY: inheritedControl,
    RAC_HOST_DATABASE_PATH: overriddenDatabase,
    RAC_HOST_PORT: "4318",
    RAC_PROJECTS_JSON: "invalid inherited project configuration",
    RAC_CODEX_EXECUTABLE: absentRuntime,
    RAC_OPENCODE_EXECUTABLE: absentRuntime,
    RAC_COMMAND_CODE_EXECUTABLE: absentRuntime,
    RAC_COMMAND_CODE_CLOUD_EXECUTABLE: absentRuntime,
  });
  const launch = (action) =>
    run(
      "pwsh.exe",
      ["-NoProfile", "-File", launcher, action, "-DataDirectory", data, "-Port", port],
      { env: environment, windowsHide: true, timeout: 35_000 },
    );
  try {
    await launch("Start");
    const origin = `http://127.0.0.1:${port}`;
    const ready = JSON.parse(readFileSync(join(data, "host.json"), "utf8"));
    assert.equal(ready.port, Number(port));
    const health = await fetch(`${origin}/api/v1/health`, { headers: { Connection: "close" } });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    const projects = await fetch(`${origin}/api/v1/projects`, { headers: { Connection: "close" } });
    assert.equal(projects.status, 401);
    await projects.body?.cancel();
    assert.ok(existsSync(join(data, "host.sqlite")));
    assert.equal(existsSync(overriddenDatabase), false);
    assert.equal(readFileSync(witness, "utf8"), "Synthetic inherited readiness");
  } finally {
    if (existsSync(join(data, "host.json"))) await launch("Stop");
    assert.equal(existsSync(join(data, "host.json")), false);
    const owned = realpathSync(workspace);
    assert.equal(owned, workspace);
    assert.equal(dirname(owned), parent);
    rmSync(owned, { recursive: true });
  }
});

test("an exited Windows launcher is complete while its detached child retains inherited handles", {
  skip: process.platform !== "win32",
  timeout: 30_000,
}, async () => {
  const parent = realpathSync(resolve(process.env.RAC_SUPERVISOR_FIXTURE_ROOT ?? tmpdir()));
  const workspace = mkdtempSync(join(parent, "fieldwork-launcher-exit-fixture-"));
  const launcher = join(workspace, "launch.ps1");
  const library = join(workspace, "supervisor.mjs");
  const ready = join(workspace, "child-ready");
  const released = join(workspace, "release-child");
  const finished = join(workspace, "child-finished");
  const parentPid = join(workspace, "launcher-pid");
  const waitUntil = async (check) => {
    const deadline = Date.now() + 12_000;
    while (!check()) {
      assert.ok(Date.now() < deadline, "The launcher fixture barrier did not arrive");
      await sleep(25);
    }
  };
  function processExited(pid) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code === "ESRCH") return true;
      throw error;
    }
  }
  let invocation;
  try {
    write(
      launcher,
      [
        "param($Action, $DataDirectory, $Port)",
        "$ErrorActionPreference = 'Stop'",
        "$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source",
        "$script = Join-Path $PSScriptRoot 'child.mjs'",
        "$stdout = Join-Path $PSScriptRoot 'child.out.log'",
        "$stderr = Join-Path $PSScriptRoot 'child.err.log'",
        "try {",
        "  Start-Process -FilePath $node -ArgumentList ('\"' + $script + '\"') -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr",
        "} catch {",
        "  [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'launcher-error'), $_.Exception.Message)",
        "  throw",
        "}",
        "[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'launcher-pid'), [string]$PID)",
      ].join("\n"),
    );
    write(
      join(workspace, "child.mjs"),
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        'import { setTimeout as sleep } from "node:timers/promises";',
        "const file = (name) => new URL(name, import.meta.url);",
        'writeFileSync(file("child-ready"), String(process.pid));',
        "const deadline = Date.now() + 20_000;",
        'while (!existsSync(file("release-child")) && Date.now() < deadline) await sleep(25);',
        'writeFileSync(file("child-finished"), "complete");',
      ].join("\n"),
    );
    write(library, `${readFileSync(supervisor, "utf8")}\nexport { invoke };\n`);
    const { invoke } = await import(pathToFileURL(library).href);
    const launcherDigest = createHash("sha256").update(readFileSync(launcher)).digest("hex");
    invocation = invoke(
      { id: baseline, launcher, launcherDigest, directory: workspace },
      "Start",
      workspace,
      49322,
      false,
    );
    invocation.catch(() => {});
    await waitUntil(() => existsSync(ready) && existsSync(parentPid));
    const pid = Number(readFileSync(parentPid, "utf8"));
    await waitUntil(() => processExited(pid));
    const completed = await Promise.race([
      invocation.then(() => true),
      sleep(2_000, false, { ref: false }),
    ]);
    assert.equal(
      completed,
      true,
      "Supervisor must observe launcher exit before the child is released",
    );
    assert.equal(existsSync(finished), false);
  } catch (error) {
    const diagnostic = join(workspace, "launcher-error");
    if (existsSync(diagnostic)) throw new Error(readFileSync(diagnostic, "utf8"), { cause: error });
    throw error;
  } finally {
    write(released, "release");
    if (invocation) await invocation.catch(() => {});
    if (existsSync(ready)) {
      await waitUntil(() => existsSync(finished));
      const pid = Number(readFileSync(ready, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 0, "The child fixture must report its PID");
      await waitUntil(() => processExited(pid));
    }
    const owned = realpathSync(workspace);
    assert.equal(owned, workspace);
    assert.equal(dirname(owned), parent);
    // Windows can retain the child's working directory briefly after PID exit.
    // Retry only cleanup, keeping the launcher and process exit deadlines intact.
    rmSync(owned, { recursive: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("independent supervisor preserves a concurrent update request and gates owner authorization", {
  skip: process.platform !== "win32",
  timeout: 60_000,
}, async () => {
  const parent = realpathSync(resolve(process.env.RAC_SUPERVISOR_FIXTURE_ROOT ?? tmpdir()));
  const workspace = mkdtempSync(join(parent, "fieldwork-supervisor-fixture-"));
  try {
    let releases = join(workspace, "installation");
    const competingRelease = join(workspace, "competing-installation");
    const data = join(workspace, "data");
    await fixtureRelease(releases, baseline);
    await fixtureRelease(releases, candidate);
    await fixtureRelease(competingRelease, baseline);
    await fixtureRelease(competingRelease, candidate);

    const productionLease = await reservePort();
    const validationLease = await reservePort();
    const production = String(productionLease.address().port);
    const validation = String(validationLease.address().port);
    await close(validationLease);
    try {
      await assert.rejects(
        run(process.execPath, [
          supervisor,
          "initialize",
          releases,
          data,
          production,
          validation,
          baseline,
        ]),
        { stderr: /Exit the legacy Fieldwork host cleanly/ },
      );
      assert.equal(existsSync(data), false);
    } finally {
      await close(productionLease);
    }
    const initialize = (root, target) =>
      run(process.execPath, [
        supervisor,
        "initialize",
        root,
        target,
        production,
        validation,
        baseline,
      ]);
    const legacy = join(workspace, "legacy-data");
    const legacyDatabase = join(legacy, "host.sqlite");
    write(legacyDatabase, "The unmanaged database bytes must remain unchanged.");
    await assert.rejects(initialize(releases, legacy), {
      stderr: /Legacy SQLite adoption is unavailable/,
    });
    assert.equal(
      readFileSync(legacyDatabase, "utf8"),
      "The unmanaged database bytes must remain unchanged.",
    );
    assert.equal(existsSync(join(legacy, "fieldwork-installation.json")), false);
    assert.equal(existsSync(join(legacy, "host.sqlite.owner.sqlite")), false);

    const claims = await Promise.allSettled([
      initialize(releases, data),
      initialize(competingRelease, data),
    ]);
    assert.equal(claims.filter((result) => result.status === "fulfilled").length, 1);
    const firstRoot = releases;
    if (claims[1].status === "fulfilled") releases = competingRelease;
    const losingRoot = releases === firstRoot ? competingRelease : firstRoot;
    assert.equal(existsSync(join(losingRoot, "supervisor", "config.json")), false);
    await assert.rejects(initialize(losingRoot, data), {
      stderr: /already bound to another installation/,
    });
    const binding = JSON.parse(readFileSync(join(data, "fieldwork-installation.json"), "utf8"));
    assert.equal(binding.root, releases);
    assert.equal(binding.data, realpathSync.native(data));
    const installed = join(releases, "supervisor", "fieldwork-supervisor.mjs");
    const call = async (...args) => {
      const response = await run(process.execPath, [
        installed,
        args[0],
        releases,
        ...args.slice(1),
      ]);
      return JSON.parse(response.stdout);
    };
    const asset = join(
      releases,
      "releases",
      candidate,
      "apps",
      "web",
      "dist",
      "assets",
      "index-test.js",
    );
    const original = readFileSync(asset);
    write(asset, "tampered");
    await assert.rejects(call("request", candidate), { stderr: /bundled PWA file differs/ });
    unlinkSync(asset);
    await assert.rejects(call("request", candidate), { stderr: /missing a bundled PWA file/ });
    write(asset, original);
    const [first, second] = await Promise.all([
      call("request", candidate),
      call("request", candidate),
    ]);
    assert.equal(first.status, "requested");
    assert.deepEqual(first, second);
    assert.equal(existsSync(join(releases, "supervisor", "grants", `${candidate}.json`)), false);

    const status = await call("status");
    assert.equal(status.installedRevision, baseline);
    assert.equal(status.phase, "idle");
    assert.deepEqual(Object.keys(status).sort(), [
      "candidateRevision",
      "installedRevision",
      "phase",
      "schemaVersion",
      "updatedAt",
    ]);
    const ready = join(data, "host.json");
    const recorded = JSON.stringify({
      instance: "b381ac16-be86-4944-af20-2f2d6f145a58",
      pid: process.pid,
      port: Number(production),
      revision: baseline,
    });
    write(ready, recorded);
    const hostOwner = new DatabaseSync(join(data, "host.sqlite.owner.sqlite"));
    try {
      hostOwner.exec("BEGIN IMMEDIATE");
      await assert.rejects(call("recover"), { stderr: /ownership lock is unavailable/ });
      assert.equal(readFileSync(ready, "utf8"), recorded);
    } finally {
      hostOwner.close();
    }
    await assert.rejects(call("recover"), { stderr: /launcher could not finish Start/ });
    assert.equal(existsSync(ready), false);
    write(ready, "{malformed");
    await assert.rejects(call("recover"), { stderr: /launcher could not finish Start/ });
    assert.equal(existsSync(ready), false);
    assert.deepEqual(
      readdirSync(data)
        .filter((name) => name.startsWith("host.stale-"))
        .map((name) => readFileSync(join(data, name), "utf8"))
        .sort(),
      [recorded, "{malformed"].sort(),
    );
    const journal = join(releases, "supervisor", "journal.json");
    const state = JSON.parse(readFileSync(journal, "utf8"));
    state.pending = {
      id: candidate,
      manifestDigest: first.manifestDigest,
      nonce: "e888c87a-4e8e-4224-bfe4-b71b3427812f",
      phase: "draining",
      prior: state.current,
      validation: "passed",
      old: { instance: "b381ac16-be86-4944-af20-2f2d6f145a58", pid: process.pid },
    };
    write(journal, JSON.stringify(state));
    const closingOwner = new DatabaseSync(join(data, "host.sqlite.owner.sqlite"));
    closingOwner.exec("BEGIN IMMEDIATE");
    const worker = execFile(process.execPath, [installed, "run", releases], { windowsHide: true });
    const closed = new Promise((resolve) => worker.once("close", resolve));
    try {
      const deadline = Date.now() + 10_000;
      let phase = "idle";
      while (phase === "idle" && Date.now() < deadline) {
        phase = (await call("status")).phase;
        if (phase === "idle") await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(phase, "draining");
      assert.equal(JSON.parse(readFileSync(journal, "utf8")).pending.phase, "draining");
    } finally {
      worker.kill();
      await closed;
      closingOwner.close();
    }
    state.pending = {
      id: candidate,
      manifestDigest: first.manifestDigest,
      nonce: "../outside",
      phase: "backing-up",
      prior: state.current,
      validation: "passed",
    };
    write(journal, JSON.stringify(state));
    await assert.rejects(call("recover"), { stderr: /pending update journal is invalid/ });
    assert.equal(existsSync(join(data, "host.sqlite")), false);
  } finally {
    const owned = realpathSync(workspace);
    assert.equal(owned, workspace);
    assert.equal(dirname(owned), parent);
    rmSync(owned, { recursive: true });
  }
});

const legacyRevision = "e96361bc9c3ee6ec8070556c123ff21f5675a21d";

test("offline legacy import preserves the source and resumes a partial managed copy behind hold", {
  skip: process.platform !== "win32",
  timeout: 60_000,
}, async () => {
  const parent = realpathSync(resolve(process.env.RAC_SUPERVISOR_FIXTURE_ROOT ?? tmpdir()));
  const workspace = mkdtempSync(join(parent, "fieldwork-legacy-import-fixture-"));
  const ports = [];
  try {
    const root = join(workspace, "installation");
    const data = join(workspace, "managed-data");
    const source = join(workspace, "legacy-data");
    const fixtureLauncher = [
      "param($Action, $DataDirectory, $Port)",
      "$ErrorActionPreference = 'Stop'",
      "$deadline = [DateTime]::UtcNow.AddSeconds(30)",
      "if ($Action -eq 'Start') {",
      "  [IO.File]::AppendAllText((Join-Path $DataDirectory 'observed-hold'), $env:RAC_FIELDWORK_ACTIVATION_HOLD)",
      "  $barrier = Join-Path $DataDirectory 'fixture-owner-ready'",
      "} elseif ($Action -eq 'Stop') {",
      "  [IO.File]::AppendAllText((Join-Path $DataDirectory 'fixture-stop-request'), 'stop')",
      "  $barrier = Join-Path $DataDirectory 'fixture-owner-stopped'",
      "} else { throw 'Unexpected fixture action' }",
      "while (!(Test-Path -LiteralPath $barrier)) {",
      "  if ([DateTime]::UtcNow -ge $deadline) { throw 'Fixture barrier timed out' }",
      "  Start-Sleep -Milliseconds 25",
      "}",
    ].join("\n");
    await fixtureRelease(root, baseline, fixtureLauncher);
    mkdirSync(source);
    const sourceDatabase = join(source, "host.sqlite");
    const sourceProjects = join(source, "projects.json");
    write(
      sourceProjects,
      JSON.stringify([{ id: "fixture", displayName: "Fixture", path: workspace }]),
    );
    const legacy = new DatabaseSync(sourceDatabase);
    try {
      legacy.exec(
        "PRAGMA journal_mode=WAL;" +
          "CREATE TABLE projects(id TEXT PRIMARY KEY,display_name TEXT,path TEXT);" +
          "CREATE TABLE sessions(id TEXT PRIMARY KEY,summary_json TEXT);" +
          "CREATE TABLE turns(id TEXT PRIMARY KEY,session_id TEXT,status TEXT);" +
          "CREATE TABLE events(session_id TEXT,sequence INTEGER,event_json TEXT);" +
          "CREATE TABLE idempotency_keys(request_key TEXT,fingerprint TEXT,status_code INTEGER);" +
          "CREATE TABLE permissions(permission_id TEXT,options_json TEXT,resolved INTEGER);" +
          "CREATE TABLE devices(id TEXT PRIMARY KEY,credential_hash TEXT,revoked_at INTEGER);" +
          "CREATE TABLE pairings(code_hash TEXT,expires_at INTEGER);" +
          "INSERT INTO sessions VALUES('native-history','{}');" +
          "INSERT INTO devices VALUES('fixture-active','hash-active',NULL);" +
          "INSERT INTO devices VALUES('fixture-revoked','hash-revoked',7);" +
          "INSERT INTO pairings VALUES('fixture-pairing-hash',99);",
      );
    } finally {
      legacy.close();
    }
    const original = readFileSync(sourceDatabase);
    const allowlist = readFileSync(sourceProjects);
    for (let i = 0; i < 3; i += 1) ports.push(await reservePort());
    const [production, validation, legacyPort] = ports.map((lease) => String(lease.address().port));
    await close(ports[0]);
    await close(ports[1]);
    await run(process.execPath, [
      supervisor,
      "initialize",
      root,
      data,
      production,
      validation,
      baseline,
    ]);
    const installed = join(root, "supervisor", "fieldwork-supervisor.mjs");
    const call = async (action, ...args) => {
      const result = await run(process.execPath, [installed, action, root, ...args]);
      return JSON.parse(result.stdout);
    };
    const installedUrl = pathToFileURL(installed);
    assert.equal(Object.hasOwn(await import(installedUrl.href), "prepareLegacy"), false);
    await assert.rejects(call("adopt-legacy", source, legacyPort, legacyRevision), {
      stderr: /interactive owner terminal/,
    });
    await assert.rejects(call("adopt-legacy", source, legacyPort, baseline), {
      stderr: /explicitly stopped e96361b/,
    });
    await assert.rejects(call("abort-legacy", legacyRevision), {
      stderr: /interactive owner terminal/,
    });
    write(
      installed,
      Buffer.concat([readFileSync(installed), Buffer.from("\nexport { prepareLegacy };\n")]),
    );
    installedUrl.search = "?disposable-fixture";
    const implementation = await import(installedUrl.href);
    const adopt = () => implementation.prepareLegacy(root, source, legacyPort);
    await assert.rejects(adopt(), { message: /free the managed ports/ });
    await close(ports[2]);

    const marker = join(source, "host.json");
    write(marker, "{}");
    await assert.rejects(adopt(), { message: /Stop and close the selected legacy/ });
    unlinkSync(marker);
    write(`${sourceDatabase}-wal`, "fixture-sidecar");
    await assert.rejects(adopt(), { message: /Stop and close the selected legacy/ });
    unlinkSync(`${sourceDatabase}-wal`);

    const prepared = await adopt();
    assert.deepEqual(prepared, { status: "prepared", revision: baseline });
    assert.equal((await call("status")).validation, "pending");
    assert.deepEqual(await adopt(), prepared);
    assert.equal(existsSync(join(data, "host.sqlite")), false);
    assert.deepEqual(readFileSync(sourceDatabase), original);
    assert.deepEqual(readdirSync(source).sort(), ["host.sqlite", "projects.json"]);
    const journal = join(root, "supervisor", "journal.json");
    const transaction = JSON.parse(readFileSync(journal, "utf8")).adoption;

    write(sourceProjects, Buffer.concat([allowlist, Buffer.from("\n")]));
    await assert.rejects(call("recover"), { stderr: /changed after the owner selected/ });
    assert.equal(existsSync(join(data, "host.sqlite")), false);
    write(sourceProjects, allowlist);

    // Simulate worker interruption between publishing the database and the project allowlist.
    const staged = join(root, "supervisor", "legacy-import", transaction.nonce, "validated.sqlite");
    copyFileSync(staged, join(data, "host.sqlite"));
    const targetBefore = readFileSync(join(data, "host.sqlite"));

    const markerPath = join(data, "host.json");
    const startWitness = join(data, "observed-hold");
    const stopWitness = join(data, "fixture-stop-request");
    const owner = {
      instance: "b381ac16-be86-4944-af20-2f2d6f145a58",
      pid: process.pid,
      port: Number(production),
      revision: baseline,
    };
    let shellRequests = 0;
    const fixtureApp = createHttpServer((request, response) => {
      if (request.url === "/api/v1/health") return response.end('{"status":"ok"}');
      if (request.url === "/api/v1/projects") {
        response.statusCode = 401; // A held host must return 503 before authentication.
        return response.end();
      }
      // Reproduce a transient loopback reset while the same candidate owns the listener.
      if (request.url === "/" && ++shellRequests === 1) {
        request.socket.destroy();
        return;
      }
      const file = request.url === "/assets/index-test.js" ? "assets/index-test.js" : "index.html";
      return response.end(readFileSync(join(root, "releases", baseline, "apps/web/dist", file)));
    });
    const bound = async (listener) =>
      new Promise((done, fail) => {
        listener.once("error", fail);
        listener.listen(owner.port, "127.0.0.1", done);
      });
    const waitFile = async (file) => {
      const expires = Date.now() + 25_000;
      while (!existsSync(file)) {
        assert.ok(Date.now() < expires, "Expected fixture barrier did not arrive");
        await sleep(25);
      }
    };
    const managed = async () => {
      await waitFile(startWitness);
      assert.equal((await call("status")).validation, "pending");
      const lease = new DatabaseSync(join(data, "host.sqlite.owner.sqlite"));
      try {
        lease.exec("BEGIN IMMEDIATE");
        await bound(fixtureApp);
        write(markerPath, JSON.stringify(owner));
        write(join(data, "fixture-owner-ready"), "yes");
        await waitFile(stopWitness);
        const failed = JSON.parse(readFileSync(journal, "utf8")).adoption;
        assert.equal(failed.phase, "blocked");
        assert.equal(failed.cleanup, "pending");
        assert.equal((await call("status")).validation, "failed");
        fixtureApp.closeAllConnections();
        await close(fixtureApp);
        unlinkSync(markerPath);
      } finally {
        if (fixtureApp.listening) {
          fixtureApp.closeAllConnections();
          await close(fixtureApp);
        }
        lease.close();
        write(join(data, "fixture-owner-stopped"), "yes");
      }
    };
    const [recovered, managedResult] = await Promise.allSettled([call("recover"), managed()]);
    if (managedResult.status === "rejected") throw managedResult.reason;
    if (recovered.status === "rejected") throw recovered.reason;
    const blocked = recovered.value;
    assert.equal(blocked.phase, "rolled-back");
    assert.equal(blocked.validation, "failed");
    assert.equal(readFileSync(startWitness, "utf8"), "1");
    assert.equal(readFileSync(stopWitness, "utf8"), "stop");
    const recorded = JSON.parse(readFileSync(journal, "utf8"));
    assert.equal(recorded.adoption.phase, "blocked");
    assert.equal(recorded.adoption.cleanup, "complete");
    assert.equal(shellRequests, 2);
    assert.match(recorded.adoption.failure, /did not hold application traffic/);

    // Simulate interruption after managed stop but before cleanup publication. An
    // original process has since reclaimed the port, with no managed ownership.
    recorded.adoption.cleanup = "pending";
    write(
      join(root, "releases", baseline, "apps/web/dist/assets/index-test.js"),
      "unusable candidate",
    );
    write(journal, JSON.stringify(recorded));
    const originalListener = createServer((socket) => socket.destroy());
    await bound(originalListener);
    try {
      assert.equal((await call("recover")).phase, "rolled-back");
      assert.equal((await call("recover")).validation, "failed");
      assert.equal(originalListener.listening, true);
      assert.equal(readFileSync(startWitness, "utf8"), "1");
      assert.equal(readFileSync(stopWitness, "utf8"), "stop");
    } finally {
      await close(originalListener);
    }
    assert.deepEqual(readFileSync(join(data, "host.sqlite")), targetBefore);
    assert.deepEqual(readFileSync(join(data, "projects.json")), allowlist);
    const imported = new DatabaseSync(join(data, "host.sqlite"), { readOnly: true });
    try {
      const devices = imported
        .prepare("SELECT id, credential_hash, revoked_at FROM devices ORDER BY id")
        .all();
      assert.deepEqual(
        devices.map((row) => Array.from(Object.values(row))),
        [
          ["fixture-active", "hash-active", null],
          ["fixture-revoked", "hash-revoked", 7],
        ],
      );
      assert.equal(imported.prepare("SELECT count(*) AS count FROM pairings").get().count, 1);
      assert.equal(imported.prepare("SELECT count(*) AS count FROM sessions").get().count, 1);
    } finally {
      imported.close();
    }
    assert.deepEqual(readFileSync(sourceDatabase), original);
    assert.deepEqual(readFileSync(sourceProjects), allowlist);
    assert.deepEqual(readdirSync(source).sort(), ["host.sqlite", "projects.json"]);
  } finally {
    for (const listener of ports) {
      if (listener.listening) await close(listener);
    }
    const owned = realpathSync(workspace);
    assert.equal(owned, workspace);
    assert.equal(dirname(owned), parent);
    rmSync(owned, { recursive: true });
  }
});
