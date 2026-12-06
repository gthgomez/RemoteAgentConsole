import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudRepositorySchema } from "@remote-agent-console/contracts";
import { PairingAuthService } from "./auth/device-auth.js";
import { createCommandCloud } from "./command-cloud.js";
import { acquireHostDatabase } from "./host-database-owner.js";
import type { HostAdmission, HostProject } from "./index.js";
import { createHostApp } from "./index.js";
import { canonicalizeConfiguredProjects } from "./projects/canonicalize.js";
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
    const worktreeRoot = "worktreeRoot" in entry ? entry.worktreeRoot : undefined;
    if (worktreeRoot !== undefined && typeof worktreeRoot !== "string")
      throw new Error(`RAC_PROJECTS_JSON entry ${index} requires an absolute worktreeRoot`);
    return {
      id: entry.id,
      displayName: entry.displayName,
      path: entry.path,
      ...(cloud?.success && { cloudRepository: cloud.data.toLowerCase() }),
      ...(worktreeRoot !== undefined && { worktreeRoot }),
    };
  });
}

const databasePath =
  process.env.RAC_HOST_DATABASE_PATH ??
  join(process.env.LOCALAPPDATA ?? homedir(), ".remote-agent-console", "host.sqlite");
if (process.argv.includes("--pair")) {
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

const projects = await canonicalizeConfiguredProjects(readProjects(process.env.RAC_PROJECTS_JSON));
function positiveIntegerSetting(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return Number(value);
}
const configuredWebRoot = process.env.RAC_WEB_DIST_PATH;
const webRoot = configuredWebRoot ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));
if (configuredWebRoot && !existsSync(configuredWebRoot)) {
  throw new Error("RAC_WEB_DIST_PATH must point to an existing web build directory");
}
if (!existsSync(webRoot)) {
  console.warn("PWA build not found; run pnpm build to serve the web app from this host");
}
mkdirSync(dirname(databasePath), { recursive: true });
const releaseDatabase = acquireHostDatabase(databasePath);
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
const controlDirectory = process.env.RAC_CONTROL_DIRECTORY;
if (controlDirectory && !isAbsolute(controlDirectory))
  throw new Error("Control directory must be absolute");
const cloudEntry = join(
  dirname(databasePath),
  "cloud-controller",
  "node_modules",
  "command-code",
  "dist",
  "index.mjs",
);

const revision = process.env.RAC_FIELDWORK_REVISION;
if (revision && !/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid Fieldwork revision");
const admission: HostAdmission = {
  draining: false,
  activationHold: process.env.RAC_FIELDWORK_ACTIVATION_HOLD === "1",
  isQuiescent: () => false,
};
if (admission.activationHold && (!revision || !controlDirectory))
  throw new Error("Activation hold requires a managed revision and control directory");
const updateStatusPath = process.env.RAC_FIELDWORK_UPDATE_STATUS_FILE;
const app = createHostApp({
  admission,
  ...(updateStatusPath && { updateStatus: () => readUpdateStatus(updateStatusPath) }),
  machineId: process.env.RAC_MACHINE_ID ?? hostname(),
  projects,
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

const portValue = Number(process.env.RAC_HOST_PORT ?? "4318");
if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
  throw new Error("RAC_HOST_PORT must be an integer from 1 to 65535");
}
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
if (controlDirectory) {
  mkdirSync(controlDirectory, { recursive: true });
  const instance = randomUUID();
  const readyFile = join(controlDirectory, "host.json");
  const marker = JSON.stringify({ instance, pid: process.pid, port: portValue, revision });
  const pendingReadyFile = join(controlDirectory, `host.${instance}.pending`);
  writeFileSync(pendingReadyFile, marker, { mode: 0o600, flag: "wx", flush: true });
  renameSync(pendingReadyFile, readyFile);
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
