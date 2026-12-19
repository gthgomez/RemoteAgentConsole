import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudRepositorySchema } from "@remote-agent-console/contracts";
import { PairingAuthService } from "./auth/device-auth.js";
import { createCommandCloud } from "./command-cloud.js";
import { acquireHostDatabase, assertHostDatabaseFiles } from "./host-database-owner.js";
import { resolveHostLaunch } from "./host-launch-config.js";
import type { HostAdmission, HostProject } from "./index.js";
import { createHostApp } from "./index.js";
import { canonicalizeStartupProjects } from "./projects/canonicalize.js";
import { readProjectsFile } from "./projects/registry.js";
import { createRuntimeSupervisor } from "./runtime-supervisor.js";
import { SQLiteHostStore } from "./store.js";
import { readUpdateStatus } from "./update-status.js";

function readProjects(value: string | undefined): HostProject[] {
  if (!value) return [];
  let input: unknown;
  try {
    input = JSON.parse(value);
  } catch {
    throw new Error("RAC_PROJECTS_JSON must contain a JSON array of allowlisted projects");
  }
  if (!Array.isArray(input)) throw new Error("RAC_PROJECTS_JSON must be an array");
  return input.map((entry, index) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("id" in entry) ||
      !("displayName" in entry) ||
      !("path" in entry) ||
      typeof entry.id !== "string" ||
      typeof entry.displayName !== "string" ||
      typeof entry.path !== "string" ||
      !entry.id.trim() ||
      !entry.displayName.trim() ||
      !isAbsolute(entry.path)
    ) {
      throw new Error(
        `RAC_PROJECTS_JSON entry ${index} requires id, displayName, and an absolute path`,
      );
    }
    const cloud =
      "cloudRepository" in entry
        ? cloudRepositorySchema.safeParse(entry.cloudRepository)
        : undefined;
    if (cloud && !cloud.success)
      throw new Error(`RAC_PROJECTS_JSON entry ${index} has an invalid cloudRepository`);
    return {
      id: entry.id,
      displayName: entry.displayName,
      path: entry.path,
      ...(cloud?.success && { cloudRepository: cloud.data.toLowerCase() }),
    };
  });
}

const launch = resolveHostLaunch(
  process.argv.slice(2),
  process.env,
  fileURLToPath(new URL("../../../", import.meta.url)),
);
const { databasePath, controlDirectory, port: portValue, revision, updateStatusPath } = launch;
assertHostDatabaseFiles(databasePath);
const readyFile = controlDirectory && join(controlDirectory, "host.json");
const readinessCollision =
  "Fieldwork readiness already exists. Recover its owner before starting another listener";
if (launch.validateOnly) {
  if (!launch.validateRunning && readyFile && existsSync(readyFile))
    throw new Error(readinessCollision);
  process.exit(0);
}

if (launch.pair) {
  if (!process.stdout.isTTY) throw new Error("Request a pairing code from an interactive terminal");
  if (!existsSync(databasePath))
    throw new Error("Start the Fieldwork host before requesting a code");
  const pairingStore = new SQLiteHostStore({ filename: databasePath });
  try {
    const pairing = new PairingAuthService(pairingStore).issuePairingCode();
    console.info(
      `Fieldwork pairing code: ${pairing.code} (expires ${new Date(pairing.expiresAt).toISOString()})`,
    );
  } finally {
    pairingStore.close();
  }
  process.exit(0);
}

const projectsFilePath = join(dirname(databasePath), "projects.json");
const persistedProjects = existsSync(projectsFilePath)
  ? await readProjectsFile(projectsFilePath)
  : [];
const configuredProjects =
  persistedProjects.length > 0 ? persistedProjects : readProjects(process.env.RAC_PROJECTS_JSON);
const startupProjects = await canonicalizeStartupProjects(configuredProjects);
for (const warning of startupProjects.warnings) console.warn(warning);
const projects = startupProjects.active;
function positiveIntegerSetting(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return Number(value);
}
const configuredWebRoot = controlDirectory ? undefined : process.env.RAC_WEB_DIST_PATH;
const webRoot = configuredWebRoot ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));
if (configuredWebRoot && !existsSync(configuredWebRoot)) {
  throw new Error("RAC_WEB_DIST_PATH must point to an existing web build directory");
}
if (!existsSync(webRoot)) {
  console.warn("PWA build not found; run pnpm build to serve the web app from this host");
}
mkdirSync(dirname(databasePath), { recursive: true });
const releaseDatabase = acquireHostDatabase(databasePath);
if (readyFile && existsSync(readyFile)) {
  releaseDatabase();
  throw new Error(readinessCollision);
}
const store = new SQLiteHostStore({
  filename: databasePath,
  projects,
  maxEventsPerSession: positiveIntegerSetting("RAC_EVENT_HISTORY_LIMIT", 10_000),
  idempotencyRetentionMs: positiveIntegerSetting(
    "RAC_IDEMPOTENCY_RETENTION_MS",
    7 * 24 * 60 * 60 * 1000,
  ),
});
const pairingAuth = new PairingAuthService(store);
const cloudEntry = join(
  dirname(databasePath),
  "cloud-controller",
  "node_modules",
  "command-code",
  "dist",
  "index.mjs",
);

const admission: HostAdmission = {
  draining: false,
  activationHold: launch.activationHold,
  isQuiescent: () => false,
};
const app = createHostApp({
  idleGraceMinutes: Number(process.env.RAC_IDLE_GRACE_MINUTES ?? 0),
  admission,
  ...(updateStatusPath && { updateStatus: () => readUpdateStatus(updateStatusPath) }),
  machineId: process.env.RAC_MACHINE_ID ?? hostname(),
  projects,
  registeredProjects: startupProjects.registered,
  vaultDirectory: join(dirname(databasePath), "vault"),
  projectsFilePath: join(dirname(databasePath), "projects.json"),
  ...(process.env.RAC_OWNER_ROOTS
    ? {
        ownerRoots: process.env.RAC_OWNER_ROOTS.split(
          process.platform === "win32" ? ";" : ",",
        ).filter(Boolean),
      }
    : {}),
  supervisor: createRuntimeSupervisor({
    projects,
    includeFake: false,
    verifyProjectIdentity: true,
  }),
  cloud: createCommandCloud(
    process.env,
    process.env.RAC_COMMAND_CODE_CLOUD_EXECUTABLE ??
      (existsSync(cloudEntry) ? cloudEntry : undefined),
  ),
  store,
  pairingAuth,
  ...(existsSync(webRoot) ? { webRoot } : {}),
});

let stopping = false;
let stopWatcher: ReturnType<typeof setInterval> | undefined;
let removeControlFile: (() => void) | undefined;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(stopWatcher);
  try {
    await app.close();
  } finally {
    try {
      removeControlFile?.();
    } finally {
      releaseDatabase();
    }
  }
};
await app.listen({ host: "127.0.0.1", port: portValue });
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void stop();
  });
}
if (controlDirectory && readyFile) {
  const instance = randomUUID();
  const marker = JSON.stringify({ instance, pid: process.pid, port: portValue, revision });
  const pendingReadyFile = join(controlDirectory, `host.${instance}.pending`);
  try {
    writeFileSync(pendingReadyFile, marker, { mode: 0o600, flag: "wx", flush: true });
    // Publish atomically without replacing another listener's readiness evidence.
    linkSync(pendingReadyFile, readyFile);
  } catch (error) {
    await stop();
    throw error;
  } finally {
    try {
      unlinkSync(pendingReadyFile);
    } catch {
      // Failure to unlink the temporary alias cannot invalidate the published marker.
    }
  }
  removeControlFile = () => {
    try {
      const marker = JSON.parse(readFileSync(readyFile, "utf8")) as { instance?: string };
      if (marker.instance === instance) unlinkSync(readyFile);
    } catch {
      // A stale readiness marker must never remove a newer host's marker.
    }
  };
  function consumeRequest(name: "stop" | "drain" | "activate"): boolean {
    const path = join(controlDirectory as string, name);
    try {
      if (readFileSync(path, "utf8").trim() !== instance) return false;
      unlinkSync(path);
      return true;
    } catch {
      return false;
    }
  }
  stopWatcher = setInterval(() => {
    if (admission.activationHold && consumeRequest("activate")) admission.activationHold = false;
    if (!admission.draining && consumeRequest("drain")) admission.draining = true;
    if (consumeRequest("stop") || (admission.draining && admission.isQuiescent())) void stop();
  }, 500);
} else if (process.stdout.isTTY) {
  const pairing = pairingAuth.issuePairingCode();
  console.info(
    `Fieldwork pairing code: ${pairing.code} (expires ${new Date(pairing.expiresAt).toISOString()})`,
  );
}
console.info(`Fieldwork listening on http://127.0.0.1:${portValue}`);
