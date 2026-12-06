import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const sourceFile = fileURLToPath(import.meta.url);
const revisionPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const instancePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function revision(value) {
  if (typeof value !== "string" || !revisionPattern.test(value))
    throw new Error("Invalid revision");
  return value;
}

function port(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1024 || number > 65535) {
    throw new Error("Expected a local port between 1024 and 65535");
  }
  return number;
}

function within(path, root) {
  const child = relative(root, path);
  return !child || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function plainPath(path) {
  if (typeof path !== "string" || !/^[a-z]:[\\/]/i.test(path)) {
    throw new Error("Expected an absolute path on a Windows drive");
  }
  const full = resolve(path);
  for (let one = full; dirname(one) !== one; one = dirname(one)) {
    try {
      if (lstatSync(one).isSymbolicLink()) {
        throw new Error("Fieldwork requires a path without junctions or symbolic links");
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return full;
}

function read(path) {
  if (!existsSync(path)) return null;
  const info = lstatSync(plainPath(path));
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error("Invalid supervisor state file");
  return JSON.parse(readFileSync(path, "utf8"));
}

function durableWrite(path, bytes, exclusive = false) {
  const ready = plainPath(path);
  const temporary = join(dirname(ready), `.${randomUUID()}.pending`);
  const file = openSync(temporary, "wx");
  try {
    writeFileSync(file, bytes, "utf8");
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  if (exclusive) {
    // An atomic hard link gives create-if-absent semantics without exposing partial JSON.
    try {
      linkSync(temporary, ready);
    } finally {
      unlinkSync(temporary);
    }
  } else {
    renameSync(temporary, ready);
  }
}

function writeJson(path, value, exclusive = false) {
  durableWrite(path, `${JSON.stringify(value)}\n`, exclusive);
}

async function hash(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(plainPath(path))) digest.update(chunk);
  return digest.digest("hex");
}

async function verifyWeb(directory, manifest) {
  const root = plainPath(join(directory, "apps", "web", "dist"));
  const files = new Map();
  const index = "apps/web/dist/index.html";
  if (!Array.isArray(manifest.webFiles) || !manifest.webFiles.length) {
    throw new Error("The release has no complete PWA file manifest");
  }
  for (const file of manifest.webFiles) {
    if (
      typeof file?.path !== "string" ||
      !/^apps\/web\/dist\/(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(
        file.path,
      ) ||
      file.path.split("/").some((segment) => segment.endsWith(".")) ||
      !digestPattern.test(file.sha256) ||
      files.has(file.path)
    ) {
      throw new Error("Invalid PWA file manifest");
    }
    files.set(file.path, file.sha256);
  }
  if (files.get(index) !== manifest.webIndex.sha256) {
    throw new Error("The PWA index does not match its file manifest");
  }
  const verified = new Set();
  async function visit(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const diskPath = plainPath(join(folder, entry.name));
      if (entry.isDirectory()) {
        await visit(diskPath);
      } else {
        const path = relative(directory, diskPath).split(sep).join("/");
        const expected = files.get(path);
        if (!entry.isFile() || !expected || (await hash(diskPath)) !== expected) {
          throw new Error("A bundled PWA file differs from the release manifest");
        }
        verified.add(path);
      }
    }
  }
  await visit(root);
  if (verified.size !== files.size) throw new Error("The release is missing a bundled PWA file");

  const html = readFileSync(join(directory, index), "utf8");
  const references = Array.from(
    html.matchAll(
      /<(script|link)\b[^>]*?\b(?:src|href)=["'](?:\.\/|\/)?(assets\/[A-Za-z0-9._-]+)["']/gi,
    ),
  );
  for (const [, , route] of references) {
    if (!files.has(`apps/web/dist/${route}`)) {
      throw new Error("The PWA index references a missing bundle");
    }
  }
  const entry = references.find(
    ([, tag, route]) => tag.toLowerCase() === "script" && route.endsWith(".js"),
  );
  if (!entry) throw new Error("The PWA index has no local JavaScript entry asset");
  return { route: `/${entry[2]}`, digest: files.get(`apps/web/dist/${entry[2]}`) };
}

async function release(root, id) {
  const directory = plainPath(join(root, "releases", revision(id)));
  const path = join(directory, "release.json");
  const manifest = read(path);
  if (
    manifest?.schemaVersion !== 1 ||
    manifest.revision !== id ||
    !["install", "verify", "build", "runtimeDependencies"].every(
      (key) => manifest.validation?.[key] === "passed",
    )
  ) {
    throw new Error("The release has no completed validation manifest");
  }
  for (const [name, expected] of [
    ["archive", ".fieldwork-source.tar"],
    ["webIndex", "apps/web/dist/index.html"],
    ["hostEntry", "apps/host/src/server.ts"],
  ]) {
    const record = manifest[name];
    if (
      record?.path !== expected ||
      !digestPattern.test(record.sha256) ||
      (await hash(join(directory, expected))) !== record.sha256
    ) {
      throw new Error("The release no longer matches its validation manifest");
    }
  }
  const entryAsset = await verifyWeb(directory, manifest);
  const launcherPath = "scripts/fieldwork.ps1";
  const launcher = plainPath(join(directory, launcherPath));
  const { stdout } = await execute(
    "tar.exe",
    ["-xOf", join(directory, manifest.archive.path), launcherPath],
    { cwd: directory, windowsHide: true, timeout: 10_000, maxBuffer: 128_000, encoding: "buffer" },
  );
  if (createHash("sha256").update(stdout).digest("hex") !== (await hash(launcher))) {
    throw new Error("The packaged launcher differs from its archived source");
  }
  return {
    directory,
    id,
    manifestDigest: await hash(path),
    webDigest: manifest.webIndex.sha256,
    entryAsset,
    webManifest: manifest,
    launcher,
    launcherDigest: createHash("sha256").update(stdout).digest("hex"),
  };
}

function dirs(root) {
  return {
    root,
    control: plainPath(join(root, "supervisor")),
    config: plainPath(join(root, "supervisor", "config.json")),
    journal: plainPath(join(root, "supervisor", "journal.json")),
    status: plainPath(join(root, "supervisor", "status.json")),
    approvals: plainPath(join(root, "supervisor", "grants")),
    requests: plainPath(join(root, "supervisor", "requests")),
    results: plainPath(join(root, "supervisor", "results")),
    checks: plainPath(join(root, "supervisor", "validation")),
    backups: plainPath(join(root, "supervisor", "backups")),
  };
}

function installationBinding(data) {
  return join(data, "fieldwork-installation.json");
}

function sameInstallation(binding, configuration) {
  return (
    binding?.schemaVersion === 1 &&
    binding.id === configuration.id &&
    binding.root === configuration.root &&
    binding.data === configuration.data &&
    binding.productionPort === configuration.productionPort &&
    binding.validationPort === configuration.validationPort
  );
}

function hasLegacyDatabase(data) {
  return ["", "-wal", "-shm", "-journal"].some((suffix) =>
    existsSync(plainPath(join(data, `host.sqlite${suffix}`))),
  );
}

function configuration(layout) {
  const cfg = read(layout.config);
  if (
    cfg?.schemaVersion !== 1 ||
    cfg.root !== layout.root ||
    !instancePattern.test(cfg.id) ||
    cfg.data !== realpathSync.native(plainPath(cfg.data)) ||
    !sameInstallation(read(installationBinding(cfg.data)), cfg) ||
    within(cfg.data, cfg.root) ||
    within(cfg.root, cfg.data) ||
    port(cfg.productionPort) === port(cfg.validationPort)
  ) {
    throw new Error("The installation configuration is invalid");
  }
  return cfg;
}

function checkInstalled(layout) {
  const installed = realpathSync(plainPath(join(layout.control, "fieldwork-supervisor.mjs")));
  if (realpathSync(sourceFile).toLowerCase() !== installed.toLowerCase()) {
    throw new Error("Run the independent supervisor installed under the installation root");
  }
}

function objectPath(directory, id) {
  return join(directory, `${revision(id)}.json`);
}

function marker(directory, expectedPort, expectedRevision) {
  const value = read(join(directory, "host.json"));
  if (value === null) return null;
  if (
    !instancePattern.test(value.instance) ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    value.port !== expectedPort ||
    value.revision !== expectedRevision
  ) {
    throw new Error("The Fieldwork host identity could not be established");
  }
  return value;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function listening(localPort) {
  return new Promise((result, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: localPort });
    socket.setTimeout(1500);
    socket.once("connect", () => {
      socket.destroy();
      result(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error("Could not establish whether the Fieldwork port is free"));
    });
    socket.once("error", (error) => {
      if (error.code === "ECONNREFUSED") result(false);
      else reject(error);
    });
  });
}

async function fetchLocal(localPort, route, limit) {
  const response = await fetch(`http://127.0.0.1:${localPort}${route}`, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Fieldwork probe ${route} returned HTTP ${response.status}`);
  }
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("Fieldwork health response exceeded its size limit");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

async function ready(directory, localPort, artifact) {
  const owner = marker(directory, localPort, artifact.id);
  if (!owner || !alive(owner.pid)) throw new Error("Fieldwork did not publish a live ready record");
  const probe = (route, limit) =>
    probeOwnedHost(directory, localPort, artifact, owner, route, () =>
      fetchLocal(localPort, route, limit),
    );
  const health = JSON.parse(await probe("/api/v1/health", 16_384));
  const shell = await probe("/", 1_048_576);
  const script = await probe(artifact.entryAsset.route, 16_777_216);
  if (
    health.status !== "ok" ||
    createHash("sha256").update(shell).digest("hex") !== artifact.webDigest ||
    createHash("sha256").update(script).digest("hex") !== artifact.entryAsset.digest
  ) {
    throw new Error("Health, revision or UI evidence did not match the staged release");
  }
  return owner;
}

async function projectStatus(localPort) {
  const response = await fetch(`http://127.0.0.1:${localPort}/api/v1/projects`, {
    redirect: "error",
    signal: AbortSignal.timeout(2_000),
  });
  await response.body?.cancel();
  return response.status;
}

function assertSameOwner(data, localPort, artifact, expected) {
  const actual = marker(data, localPort, artifact.id);
  if (actual?.instance !== expected.instance || actual.pid !== expected.pid || !alive(actual.pid)) {
    throw new Error("The Fieldwork process changed during activation");
  }
}

function loopbackTransportFailure(error) {
  if (error.name === "TimeoutError") return "timeout";
  const code = error.cause?.code;
  if (
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_SOCKET",
    ].includes(code)
  ) {
    return code;
  }
  return null;
}

async function probeOwnedHost(data, localPort, artifact, owner, route, probe) {
  for (let attempt = 0; ; attempt += 1) {
    assertSameOwner(data, localPort, artifact, owner);
    try {
      const result = await probe();
      assertSameOwner(data, localPort, artifact, owner);
      return result;
    } catch (error) {
      const transport = loopbackTransportFailure(error);
      if (!transport) throw error;
      if (attempt > 0) {
        throw new Error(`Fieldwork loopback probe ${route} failed twice (${transport})`);
      }
      await sleep(150);
    }
  }
}

async function requireHold(data, localPort, artifact, owner) {
  const status = await probeOwnedHost(data, localPort, artifact, owner, "/api/v1/projects", () =>
    projectStatus(localPort),
  );
  if (status !== 503) {
    throw new Error("The candidate did not hold application traffic during activation");
  }
}

async function unlockCommitted(data, localPort, artifact, owner) {
  assertSameOwner(data, localPort, artifact, owner);
  durableWrite(join(data, "activate"), owner.instance);
  const deadline = Date.now() + 15_000;
  do {
    const status = await projectStatus(localPort).catch(() => undefined);
    assertSameOwner(data, localPort, artifact, owner);
    if (status === 401) return;
    if (status !== 503 && status !== undefined) {
      throw new Error("The committed installation returned an unexpected authentication status");
    }
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error("The committed Fieldwork process did not confirm activation");
}

async function invoke(artifact, action, data, localPort, hold, layout) {
  if ((await hash(artifact.launcher)) !== artifact.launcherDigest) {
    throw new Error("The packaged launcher changed after verification");
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^RAC_/i.test(key) ||
        (layout &&
          /^RAC_(?:CODEX_EXECUTABLE|COMMAND_CODE(?:_CLOUD)?_EXECUTABLE|OPENCODE_EXECUTABLE|MACHINE_ID|EVENT_HISTORY_LIMIT|IDEMPOTENCY_RETENTION_MS)$/i.test(
            key,
          )),
    ),
  );
  env.RAC_FIELDWORK_REVISION = artifact.id;
  if (hold) env.RAC_FIELDWORK_ACTIVATION_HOLD = "1";
  if (layout) {
    env.RAC_FIELDWORK_INSTALL_ROOT = layout.root;
    env.RAC_FIELDWORK_UPDATE_STATUS_FILE = layout.status;
  } else {
    // Isolated validation must not reach the production runtime profiles.
    const absentRuntime = join(data, "validation-runtime-unavailable.exe");
    env.RAC_CODEX_EXECUTABLE = absentRuntime;
    env.RAC_COMMAND_CODE_EXECUTABLE = absentRuntime;
    env.RAC_OPENCODE_EXECUTABLE = absentRuntime;
    env.RAC_COMMAND_CODE_CLOUD_EXECUTABLE = absentRuntime;
  }
  const launcher = spawn(
    "pwsh.exe",
    [
      "-NoProfile",
      "-File",
      artifact.launcher,
      action,
      "-DataDirectory",
      data,
      "-Port",
      String(localPort),
    ],
    { env, cwd: artifact.directory, windowsHide: true, timeout: 95_000, stdio: "ignore" },
  );
  // A detached Windows child can keep inherited pipe handles open after PowerShell exits.
  // The launcher exit is authoritative here. Readiness and ownership are checked separately.
  await new Promise((resolve, reject) => {
    const failed = () =>
      reject(new Error(`The packaged Fieldwork launcher could not finish ${action}`));
    launcher.once("error", failed);
    launcher.once("exit", (code) => {
      if (code === 0) resolve();
      else failed();
    });
  });
}

function databaseOwnerPath(data) {
  const database = plainPath(join(data, "host.sqlite"));
  const canonical = existsSync(database)
    ? realpathSync.native(database)
    : join(realpathSync.native(data), "host.sqlite");
  return `${canonical}.owner.sqlite`;
}

async function quarantineOfflineMarker(data, localPort) {
  if (await listening(localPort)) return false;
  return locked(databaseOwnerPath(data), async () => {
    if (await listening(localPort)) return false;
    const recorded = plainPath(join(data, "host.json"));
    if (existsSync(recorded)) {
      renameSync(recorded, join(data, `host.stale-${randomUUID()}.json`));
    }
    return true;
  });
}

async function start(artifact, data, localPort, hold, layout) {
  if (!(await quarantineOfflineMarker(data, localPort))) {
    return ready(data, localPort, artifact);
  }
  await verifyWeb(artifact.directory, artifact.webManifest);
  await invoke(artifact, "Start", data, localPort, hold, layout);
  return ready(data, localPort, artifact);
}

async function stop(artifact, data, localPort, expectedRevision = artifact.id, expectedOwner) {
  if (await quarantineOfflineMarker(data, localPort)) return;
  const owner = marker(data, localPort, expectedRevision);
  if (
    !owner ||
    !alive(owner.pid) ||
    (expectedOwner &&
      (owner.instance !== expectedOwner.instance || owner.pid !== expectedOwner.pid))
  ) {
    throw new Error("Refusing to stop an unrecognized Fieldwork listener");
  }
  // The packaged launcher independently proves that the listener belongs to the recorded PID.
  await invoke(artifact, "Stop", data, localPort, false);
  if (!(await quarantineOfflineMarker(data, localPort))) {
    throw new Error("The identified Fieldwork process did not stop");
  }
}

class OwnershipBusy extends Error {}

function locked(path, awaitWork) {
  const lease = new DatabaseSync(plainPath(path));
  try {
    lease.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
  } catch (error) {
    lease.close();
    // The low byte is the primary SQLite result code, including for extended BUSY/LOCKED errors.
    const code = error.errcode & 0xff;
    if (code === 5 || code === 6) {
      throw new OwnershipBusy(
        "A Fieldwork owner is already active or the ownership lock is unavailable",
        { cause: error },
      );
    }
    throw error;
  }
  return Promise.resolve()
    .then(awaitWork)
    .finally(() => lease.close());
}

function integrity(dbFile) {
  const database = new DatabaseSync(plainPath(dbFile), { readOnly: true });
  try {
    const results = database.prepare("PRAGMA integrity_check").all();
    if (results.length !== 1 || results[0].integrity_check !== "ok") {
      throw new Error("The Fieldwork backup failed SQLite integrity verification");
    }
  } finally {
    database.close();
  }
}

async function makeBackup(dbFile, destination) {
  const database = new DatabaseSync(plainPath(dbFile), { readOnly: true });
  try {
    // SQLite may append internal suffixes to the pathname on Windows.
    const temporary = join(dirname(destination), `${randomUUID()}.sqlite`);
    closeSync(openSync(temporary, "wx"));
    await sqliteBackup(database, temporary);
    integrity(temporary);
    const fd = openSync(temporary, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, plainPath(destination));
    return hash(destination);
  } finally {
    database.close();
  }
}

async function restore(dbFile, source, digest) {
  if (!digestPattern.test(digest) || (await hash(source)) !== digest) {
    throw new Error("The rollback backup no longer matches its verified digest");
  }
  integrity(source);
  const temporary = plainPath(`${dbFile}.${randomUUID()}.restore`);
  copyFileSync(source, temporary, constants.COPYFILE_EXCL);
  const fd = openSync(temporary, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = plainPath(dbFile + suffix);
    if (existsSync(sidecar)) renameSync(sidecar, `${temporary + suffix}.retained`);
  }
  renameSync(temporary, plainPath(dbFile));
}

async function initialize(layout, data, productionPort, validationPort, id) {
  const artifact = await release(layout.root, id);
  if (within(data, layout.root) || within(layout.root, data) || productionPort === validationPort) {
    throw new Error("Installation, persistent state and validation ports must be independent");
  }
  if (hasLegacyDatabase(data) && !read(installationBinding(data))) {
    throw new Error("Legacy SQLite adoption is unavailable. Use a new, isolated data directory");
  }
  if (
    existsSync(join(data, "host.json")) ||
    (await listening(productionPort)) ||
    (await listening(validationPort))
  ) {
    throw new Error(
      "Exit the legacy Fieldwork host cleanly and free both ports before initializing",
    );
  }
  mkdirSync(plainPath(data), { recursive: true });
  data = realpathSync.native(plainPath(data));
  if (within(data, layout.root) || within(layout.root, data)) {
    throw new Error("The canonical installation and data directories must be independent");
  }

  return locked(databaseOwnerPath(data), async () => {
    const bindingPath = installationBinding(data);
    const existingBinding = read(bindingPath);
    const existing = read(layout.config);
    const config = {
      schemaVersion: 1,
      root: layout.root,
      data,
      productionPort,
      validationPort,
      id: existing?.id ?? existingBinding?.id ?? randomUUID(),
    };
    if (
      (existing && !sameInstallation(existing, config)) ||
      (existingBinding && !sameInstallation(existingBinding, config))
    ) {
      throw new Error(
        "This Fieldwork data directory or installation is already bound to another installation",
      );
    }
    if (!existingBinding && hasLegacyDatabase(data)) {
      throw new Error("Legacy SQLite adoption is unavailable. Use a new, isolated data directory");
    }
    if (!existingBinding) {
      writeJson(bindingPath, { ...config, initialRevision: id }, true);
    } else if (
      !instancePattern.test(existingBinding.id) ||
      (!read(layout.journal) && existingBinding.initialRevision !== id)
    ) {
      throw new Error("Incomplete Fieldwork initialization requires its original release");
    }
    for (const path of [
      layout.control,
      layout.approvals,
      layout.requests,
      layout.results,
      layout.checks,
      layout.backups,
    ]) {
      mkdirSync(plainPath(path), { recursive: true });
    }
    const installed = join(layout.control, "fieldwork-supervisor.mjs");
    if (!existsSync(installed)) copyFileSync(sourceFile, installed, constants.COPYFILE_EXCL);
    if (!existing) writeJson(layout.config, config, true);
    if (!read(layout.journal)) {
      writeJson(
        layout.journal,
        { current: { id, manifestDigest: artifact.manifestDigest }, previous: null, pending: null },
        true,
      );
    }
    const state = requireJournal(layout);
    publicStatus(layout, state);
    return { installed, revision: state.current.id };
  });
}

const legacyRevision = "e96361bc9c3ee6ec8070556c123ff21f5675a21d";

function adoptionInProgress(state) {
  return state.adoption && state.adoption.phase !== "completed";
}

async function unchangedLegacy(config, evidence, heldPort) {
  const { source, sourcePort } = evidence;
  if (
    realpathSync.native(plainPath(source)) !== source ||
    within(source, config.data) ||
    within(config.data, source) ||
    within(source, config.root) ||
    within(config.root, source)
  ) {
    throw new Error(
      "Legacy source, managed data and installation must be separate canonical paths",
    );
  }
  for (const name of [
    "host.json",
    "fieldwork-installation.json",
    "host.sqlite-wal",
    "host.sqlite-shm",
    "host.sqlite-journal",
  ]) {
    if (existsSync(plainPath(join(source, name)))) {
      throw new Error("Stop and close the selected legacy Fieldwork database before importing");
    }
  }
  for (const candidate of new Set([sourcePort, config.productionPort, config.validationPort])) {
    if (candidate !== heldPort && (await listening(candidate))) {
      throw new Error("Stop the selected legacy host and free the managed ports before importing");
    }
  }
  const database = plainPath(join(source, "host.sqlite"));
  const projects = plainPath(join(source, "projects.json"));
  const projectsFile = lstatSync(projects);
  if (!lstatSync(database).isFile() || !projectsFile.isFile() || projectsFile.size > 1024 * 1024) {
    throw new Error("Legacy import requires plain host.sqlite and projects.json files");
  }
  const databaseDigest = await hash(database);
  const projectsDigest = await hash(projects);
  if (
    evidence.databaseDigest &&
    (databaseDigest !== evidence.databaseDigest || projectsDigest !== evidence.projectsDigest)
  ) {
    throw new Error("The stopped legacy files changed after the owner selected them");
  }
  return { ...evidence, databaseDigest, projectsDigest };
}

function adoptionPaths(layout, transaction) {
  const folder = plainPath(join(layout.control, "legacy-import", transaction.nonce));
  return {
    folder,
    database: plainPath(join(folder, "validated.sqlite")),
    projects: plainPath(join(folder, "projects.json")),
  };
}

function assertLegacyFormat(snapshot) {
  integrity(snapshot);
  const database = new DatabaseSync(snapshot, { readOnly: true });
  try {
    for (const [table, columns] of [
      ["projects", ["id", "display_name", "path"]],
      ["sessions", ["id", "summary_json"]],
      ["turns", ["id", "session_id", "status"]],
      ["events", ["session_id", "sequence", "event_json"]],
      ["idempotency_keys", ["request_key", "fingerprint", "status_code"]],
      ["permissions", ["permission_id", "options_json", "resolved"]],
      ["devices", ["id", "credential_hash", "revoked_at"]],
      ["pairings", ["code_hash", "expires_at"]],
    ]) {
      const schema = database.prepare("SELECT name FROM pragma_table_info(?)").all(table);
      if (!columns.every((column) => schema.some(({ name }) => column === name))) {
        throw new Error("The database does not have the expected legacy Fieldwork schema");
      }
    }
  } finally {
    database.close();
  }
}

async function installVerifiedCopy(source, target, expected, exclusive = false) {
  if (exclusive && existsSync(target)) {
    if ((await hash(target)) !== expected)
      throw new Error("The managed import destination changed");
    return;
  }
  const temporary = plainPath(`${target}.${randomUUID()}.pending`);
  let copied = false;
  try {
    copyFileSync(source, temporary, constants.COPYFILE_EXCL);
    copied = true;
    if ((await hash(temporary)) !== expected)
      throw new Error("Legacy import bytes changed while copying");
    const fd = openSync(temporary, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (exclusive) linkSync(temporary, plainPath(target));
    else renameSync(temporary, plainPath(target));
  } finally {
    if (copied && existsSync(temporary)) unlinkSync(temporary);
  }
}

async function prepareLegacyCopy(layout, config, selectedSource, sourcePort) {
  const state = requireJournal(layout);
  const source = realpathSync.native(plainPath(selectedSource));
  if (state.pending || state.previous || state.lastResult) {
    throw new Error("Legacy adoption requires a fresh managed installation");
  }
  const existing = state.adoption;
  if (existing && (existing.source !== source || existing.sourcePort !== sourcePort)) {
    throw new Error("This managed installation already has a different legacy adoption");
  }
  if (existing && existing.phase !== "copying") {
    return { status: existing.phase, revision: state.current.id };
  }
  if (hasLegacyDatabase(config.data) || existsSync(join(config.data, "projects.json"))) {
    throw new Error("The managed adoption destination must be unused");
  }
  const transaction = existing ?? {
    nonce: randomUUID(),
    phase: "copying",
    revision: state.current.id,
    ...(await unchangedLegacy(config, { source, sourcePort })),
  };
  state.adoption = transaction;
  writeJson(layout.journal, state);

  const staged = adoptionPaths(layout, transaction);
  mkdirSync(staged.folder, { recursive: true });
  // Freeze the stopped input by byte-copying it before opening SQLite. Even a read-only
  // SQLite connection to a WAL-mode database can create sidecars in its directory.
  const frozen = plainPath(join(staged.folder, `source-${randomUUID()}.sqlite`));
  closeSync(openSync(frozen, "wx"));
  try {
    await unchangedLegacy(config, transaction);
    await installVerifiedCopy(join(source, "host.sqlite"), frozen, transaction.databaseDigest);
    await installVerifiedCopy(
      join(source, "projects.json"),
      staged.projects,
      transaction.projectsDigest,
    );
    await unchangedLegacy(config, transaction);
    const projectText = readFileSync(staged.projects, "utf8");
    if (Buffer.byteLength(projectText) > 1024 * 1024) {
      throw new Error("The selected legacy project allowlist exceeds its size limit");
    }
    const projects = JSON.parse(projectText.replace(/^\uFEFF/, ""));
    if (
      !Array.isArray(projects) ||
      projects.some(
        (project) =>
          typeof project?.id !== "string" ||
          typeof project.displayName !== "string" ||
          typeof project.path !== "string" ||
          !isAbsolute(project.path),
      )
    ) {
      throw new Error("The selected legacy project allowlist is invalid");
    }
    assertLegacyFormat(frozen);
    transaction.snapshotDigest = await makeBackup(frozen, staged.database);
    await unchangedLegacy(config, transaction);
    transaction.phase = "prepared";
    writeJson(layout.journal, state);
    publicStatus(layout, state);
    return { status: "prepared", revision: state.current.id };
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = frozen + suffix;
      if (existsSync(file)) unlinkSync(file);
    }
  }
}

function legacyFootprint(dbFile, cutoff) {
  const database = new DatabaseSync(plainPath(dbFile), { readOnly: true });
  try {
    // Verify the held migration without returning any device credential or pairing hashes.
    const counts = database
      .prepare(
        "SELECT (SELECT COUNT(*) FROM sessions) AS sessions, " +
          "(SELECT COUNT(*) FROM devices) AS devices, " +
          "(SELECT COUNT(*) FROM devices WHERE revoked_at IS NOT NULL) AS revoked, " +
          "(SELECT COUNT(*) FROM pairings WHERE expires_at > ?) AS active_pairings",
      )
      .get(cutoff);
    return JSON.stringify(counts);
  } finally {
    database.close();
  }
}

async function finishBlockedLegacy(layout, config, state) {
  const transaction = state.adoption;
  const { data, productionPort } = config;
  if (transaction.cleanup === "complete") {
    const late = marker(data, productionPort, state.current.id);
    if (!late || !alive(late.pid)) return state;
    // A launch attempt owned by an interrupted supervisor may publish a ready
    // record later. Resume cleanup using the same exact marker and lease checks.
    transaction.cleanup = "pending";
    writeJson(layout.journal, state);
    publicStatus(layout, state);
  }
  if (!(await quarantineOfflineMarker(data, productionPort))) {
    let managedOwner = false;
    try {
      await locked(databaseOwnerPath(data), () => {});
    } catch (error) {
      if (!(error instanceof OwnershipBusy)) throw error;
      managedOwner = true;
    }
    // A free managed lease means no managed host needs stopping even if the
    // original or another process has already reclaimed this port.
    if (managedOwner) {
      const observed = marker(data, productionPort, state.current.id);
      if (
        !transaction.attempted ||
        !observed ||
        (transaction.owner &&
          (observed.instance !== transaction.owner.instance ||
            observed.pid !== transaction.owner.pid))
      ) {
        throw new Error("Waiting for the exact held Fieldwork host before cleanup");
      }
      transaction.owner = observed;
      writeJson(layout.journal, state);
      // Stop only needs the launcher verified before Start. Candidate asset
      // verification can have failed, so it cannot gate access to cleanup.
      const id = revision(state.current.id);
      const directory = plainPath(join(layout.root, "releases", id));
      await stop(
        {
          id,
          directory,
          launcher: plainPath(join(directory, "scripts", "fieldwork.ps1")),
          launcherDigest: transaction.launcherDigest,
        },
        data,
        productionPort,
        id,
        observed,
      );
    }
  }
  transaction.cleanup = "complete";
  writeJson(layout.journal, state);
  publicStatus(layout, state);
  return state;
}

async function blockLegacy(layout, config, state, reason) {
  const transaction = state.adoption;
  if (["committed", "completed"].includes(transaction.phase)) {
    throw new Error("Legacy startup is forbidden after the managed import commits");
  }
  if (transaction.phase !== "blocked") {
    transaction.phase = "blocked";
    transaction.cleanup = "pending";
    transaction.failure = reason;
    writeJson(layout.journal, state);
    publicStatus(layout, state);
  }
  return finishBlockedLegacy(layout, config, state);
}

async function bootstrapLegacy(layout, config, state, current) {
  const transaction = state.adoption;
  const staged = adoptionPaths(layout, transaction);
  const { data, productionPort } = config;
  const save = () => {
    writeJson(layout.journal, state);
    publicStatus(layout, state);
  };
  const targetDatabase = plainPath(join(data, "host.sqlite"));
  const targetProjects = plainPath(join(data, "projects.json"));
  if (transaction.phase === "blocked") return finishBlockedLegacy(layout, config, state);
  if (transaction.phase === "copying") {
    throw new Error("Repeat the owner-selected adopt-legacy action to finish preparing the import");
  }
  if (transaction.phase === "prepared") {
    await locked(databaseOwnerPath(data), async () => {
      await unchangedLegacy(config, transaction);
      await installVerifiedCopy(staged.database, targetDatabase, transaction.snapshotDigest, true);
      await installVerifiedCopy(staged.projects, targetProjects, transaction.projectsDigest, true);
      transaction.phase = "holding";
      save();
    });
  }
  if (transaction.phase === "holding") {
    try {
      if (await listening(productionPort)) {
        const existing = await ready(data, productionPort, current);
        await requireHold(data, productionPort, current, existing);
        await unchangedLegacy(config, transaction, productionPort);
      } else {
        await unchangedLegacy(config, transaction);
      }
      transaction.attempted = true;
      transaction.launcherDigest = current.launcherDigest;
      save();
      const owner = await start(current, data, productionPort, true, layout);
      transaction.owner = owner;
      save();
      await requireHold(data, productionPort, current, owner);
      await unchangedLegacy(config, transaction, productionPort);
      integrity(targetDatabase);
      const cutoff = Date.now();
      if (legacyFootprint(staged.database, cutoff) !== legacyFootprint(targetDatabase, cutoff)) {
        throw new Error("The held migration changed legacy session, pairing or device counts");
      }
      if ((await hash(targetProjects)) !== transaction.projectsDigest) {
        throw new Error("The imported project allowlist changed during held bootstrap");
      }
      transaction.phase = "committed";
      save();
    } catch (error) {
      if (transaction.phase === "committed") throw error;
      return blockLegacy(layout, config, state, String(error.message).slice(0, 300));
    }
  }
  if (transaction.phase === "committed") {
    const owner = await start(current, data, productionPort, true, layout);
    await unlockCommitted(data, productionPort, current, owner);
    transaction.phase = "completed";
    save();
  }
  return state;
}

function validReleaseRecord(record) {
  return revisionPattern.test(record?.id) && digestPattern.test(record?.manifestDigest);
}

function requireJournal(layout) {
  const journal = read(layout.journal);
  if (!validReleaseRecord(journal?.current)) {
    throw new Error("The installation is missing its known-good release");
  }
  if (journal.previous !== null && !validReleaseRecord(journal.previous)) {
    throw new Error("The previous Fieldwork release record is invalid");
  }
  if (
    journal.lastResult &&
    (!revisionPattern.test(journal.lastResult.revision) ||
      !["activated", "rolled-back"].includes(journal.lastResult.status) ||
      !["pending", "passed", "failed"].includes(journal.lastResult.validation))
  ) {
    throw new Error("The last update result is invalid");
  }
  const adoption = journal.adoption;
  if (
    adoption &&
    (!instancePattern.test(adoption.nonce) ||
      !["copying", "prepared", "holding", "committed", "completed", "blocked"].includes(
        adoption.phase,
      ) ||
      typeof adoption.source !== "string" ||
      adoption.sourcePort !== port(adoption.sourcePort) ||
      !digestPattern.test(adoption.databaseDigest) ||
      !digestPattern.test(adoption.projectsDigest) ||
      (!["copying", "blocked"].includes(adoption.phase) &&
        !digestPattern.test(adoption.snapshotDigest)) ||
      (adoption.phase === "blocked" && !["pending", "complete"].includes(adoption.cleanup)) ||
      (adoption.attempted === true && !digestPattern.test(adoption.launcherDigest)) ||
      !revisionPattern.test(adoption.revision) ||
      (adoption.phase !== "completed" &&
        (adoption.revision !== journal.current.id || journal.pending)))
  ) {
    throw new Error("The legacy adoption journal is invalid");
  }
  const pending = journal.pending;
  if (!pending) return journal;
  if (
    !validReleaseRecord(pending) ||
    !validReleaseRecord(pending.prior) ||
    !instancePattern.test(pending.nonce) ||
    !["pending", "passed", "failed"].includes(pending.validation) ||
    ![
      "validating",
      "draining",
      "backing-up",
      "activating",
      "committed",
      "rolling-back",
      "restored",
    ].includes(pending.phase)
  ) {
    throw new Error("The pending update journal is invalid");
  }
  const active = pending.phase === "committed" ? pending : pending.prior;
  if (
    active.id !== journal.current.id ||
    active.manifestDigest !== journal.current.manifestDigest
  ) {
    throw new Error("The pending update does not match the installed release");
  }
  if (
    (pending.phase === "draining" &&
      (!instancePattern.test(pending.old?.instance) ||
        !Number.isSafeInteger(pending.old.pid) ||
        pending.old.pid < 1)) ||
    (["activating", "committed", "restored"].includes(pending.phase) &&
      !digestPattern.test(pending.backupDigest)) ||
    (pending.phase === "rolling-back" &&
      !["validating", "draining", "backing-up", "activating"].includes(pending.failedPhase))
  ) {
    throw new Error("The pending update is missing recovery evidence");
  }
  return journal;
}

let cachedInstalled;

async function boundRelease(layout, record, rememberInstalled = false) {
  const directory = join(layout.root, "releases", revision(record.id));
  if (rememberInstalled && cachedInstalled?.directory === directory) {
    if (
      cachedInstalled.manifestDigest !== record.manifestDigest ||
      (await hash(join(directory, "release.json"))) !== record.manifestDigest
    ) {
      throw new Error("The installed release manifest changed after verification");
    }
    return cachedInstalled;
  }
  const artifact = await release(layout.root, record.id);
  if (artifact.manifestDigest !== record.manifestDigest) {
    throw new Error("The release manifest changed after it was selected");
  }
  if (rememberInstalled) cachedInstalled = artifact;
  return artifact;
}

function publicStatus(layout, state, override) {
  const adoption = adoptionInProgress(state) ? state.adoption : undefined;
  const completedAdoption = state.adoption?.phase === "completed" ? state.adoption : undefined;
  const id =
    adoption?.revision ??
    state.pending?.id ??
    state.lastResult?.revision ??
    completedAdoption?.revision ??
    null;
  const adoptionPhase =
    adoption &&
    {
      copying: "validating",
      prepared: "activating",
      holding: "activating",
      committed: "committed",
      blocked: adoption.cleanup === "complete" ? "rolled-back" : "recovery-needed",
    }[adoption.phase];
  const phase =
    override ??
    adoptionPhase ??
    state.pending?.phase ??
    state.lastResult?.status ??
    (completedAdoption ? "activated" : "idle");
  const status = {
    schemaVersion: 1,
    installedRevision: state.current.id,
    candidateRevision: id,
    phase,
  };
  if (id) {
    status.validation = adoption
      ? ({
          committed: "passed",
          blocked: "failed",
        }[adoption.phase] ?? "pending")
      : (state.pending?.validation ??
        state.lastResult?.validation ??
        (completedAdoption ? "passed" : "pending"));
  }
  const before = read(layout.status);
  if (before && JSON.stringify({ ...before, updatedAt: undefined }) === JSON.stringify(status)) {
    return;
  }
  writeJson(layout.status, { ...status, updatedAt: new Date().toISOString() });
}

async function step(layout, config, recovery = false) {
  const state = requireJournal(layout);
  const save = () => {
    writeJson(layout.journal, state);
    publicStatus(layout, state);
  };
  if (state.adoption?.phase === "blocked") return finishBlockedLegacy(layout, config, state);
  let current;
  try {
    current = await boundRelease(layout, state.current, true);
  } catch (error) {
    if (state.adoption?.phase !== "holding") throw error;
    return blockLegacy(layout, config, state, String(error.message).slice(0, 300));
  }
  if (adoptionInProgress(state)) return bootstrapLegacy(layout, config, state, current);
  const data = config.data;
  const livePort = config.productionPort;
  const database = plainPath(join(data, "host.sqlite"));
  const ownDatabase = databaseOwnerPath(data);

  if (!state.pending) {
    await start(current, data, livePort, false, layout);
    if (recovery) return state;
    let queued;
    for (const item of readdirSync(layout.requests)) {
      const id = item.slice(0, -5);
      if (!item.endsWith(".json") || !revisionPattern.test(id) || id === current.id) continue;
      if (read(objectPath(layout.results, id))) continue;
      const request = read(objectPath(layout.requests, id));
      const grant = read(objectPath(layout.approvals, id));
      if (!request || request.installation !== config.id || request.id !== id) continue;
      if (
        !grant ||
        grant.installation !== config.id ||
        grant.id !== id ||
        grant.manifestDigest !== request.manifestDigest
      ) {
        queued ??= id;
        continue;
      }
      state.pending = {
        id,
        manifestDigest: grant.manifestDigest,
        phase: "validating",
        validation: "pending",
        nonce: randomUUID(),
        prior: state.current,
      };
      save();
      break;
    }
    if (!state.pending) {
      if (queued) {
        return { ...state, pending: { id: queued, phase: "requested", validation: "pending" } };
      }
      return state;
    }
  }

  const pending = state.pending;
  const isolated = plainPath(join(layout.checks, `${revision(pending.id)}-${pending.nonce}`));
  const snapshot = plainPath(join(layout.backups, `${pending.nonce}.sqlite`));
  const finish = (status, detail) => {
    const validation = pending.validation === "pending" ? "failed" : pending.validation;
    writeJson(objectPath(layout.results, pending.id), {
      installation: config.id,
      revision: pending.id,
      status,
      detail,
      at: new Date().toISOString(),
      validation,
    });
    state.lastResult = { revision: pending.id, status, validation };
    state.pending = null;
    save();
    return state;
  };

  if (pending.phase === "committed") {
    const owner = await start(current, data, livePort, true, layout);
    await unlockCommitted(data, livePort, current, owner);
    return finish("activated");
  }
  try {
    if (pending.phase === "validating") {
      const candidate = await boundRelease(layout, pending);
      try {
        mkdirSync(isolated, { recursive: true });
        const owner = await start(candidate, isolated, config.validationPort, true);
        await requireHold(isolated, config.validationPort, candidate, owner);
      } finally {
        await stop(candidate, isolated, config.validationPort);
      }
      pending.validation = "passed";
      const old = await ready(data, livePort, current);
      pending.phase = "draining";
      pending.old = old;
      save();
    }
    if (pending.phase === "draining") {
      let offline;
      try {
        offline = await quarantineOfflineMarker(data, livePort);
      } catch (error) {
        if (error instanceof OwnershipBusy) return state;
        throw error;
      }
      if (!offline) {
        const old = marker(data, livePort, current.id);
        if (
          !old ||
          old.instance !== pending.old.instance ||
          old.pid !== pending.old.pid ||
          !alive(old.pid)
        ) {
          if (!(await listening(livePort))) return state;
          throw new Error("The draining host changed");
        }
        durableWrite(join(data, "drain"), old.instance);
        return state;
      }
      pending.phase = "backing-up";
      save();
    }
    if (pending.phase === "backing-up") {
      pending.backupDigest = await locked(ownDatabase, () => makeBackup(database, snapshot));
      pending.phase = "activating";
      save();
    }
    if (pending.phase === "activating") {
      const candidate = await boundRelease(layout, pending);
      const owner = await start(candidate, data, livePort, true, layout);
      await requireHold(data, livePort, candidate, owner);
      state.previous = pending.prior;
      state.current = { id: candidate.id, manifestDigest: candidate.manifestDigest };
      pending.phase = "committed";
      save();
      await unlockCommitted(data, livePort, candidate, owner);
      return finish("activated");
    }
  } catch (error) {
    if (pending.phase === "committed") throw error;
    const failedPhase = pending.phase;
    pending.phase = "rolling-back";
    pending.failedPhase = failedPhase;
    pending.failure = String(error.message).slice(0, 300);
    save();
  }

  if (pending.phase === "restored") return restartPrior();
  if (pending.phase !== "rolling-back") throw new Error("Unknown update phase");
  if (pending.failedPhase === "validating") {
    if (existsSync(join(isolated, "host.json"))) {
      await stop(current, isolated, config.validationPort, pending.id);
    }
  }
  if (pending.failedPhase === "activating") {
    await stop(current, data, livePort, pending.id);
    await locked(ownDatabase, () => restore(database, snapshot, pending.backupDigest));
    pending.phase = "restored";
    save();
  }
  return restartPrior();

  async function restartPrior() {
    // A failed validation left the old host alone. If it had begun draining,
    // preserve that exact process while it finishes instead of racing its shutdown.
    if (pending.failedPhase === "draining" && (await listening(livePort))) {
      const owner = marker(data, livePort, current.id);
      if (
        !owner ||
        owner.instance !== pending.old.instance ||
        owner.pid !== pending.old.pid ||
        !alive(owner.pid)
      ) {
        throw new Error("The draining host changed during recovery");
      }
      durableWrite(join(data, "drain"), owner.instance);
      return state;
    }
    await start(current, data, livePort, false, layout);
    return finish("rolled-back", pending.failure);
  }
}

function submit(layout, config, action, artifact) {
  const directory = action === "authorize" ? layout.approvals : layout.requests;
  const path = objectPath(directory, artifact.id);
  const record = {
    installation: config.id,
    id: artifact.id,
    manifestDigest: artifact.manifestDigest,
  };
  const existing = read(path);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(record)) {
      throw new Error("This revision already has a different update identity");
    }
  } else {
    try {
      writeJson(path, record, true);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (JSON.stringify(read(path)) !== JSON.stringify(record)) throw error;
    }
  }
  return { ...record, status: action === "authorize" ? "authorized" : "requested" };
}

async function prepareLegacy(root, selectedSource, sourcePort) {
  const layout = dirs(plainPath(root));
  const config = configuration(layout);
  checkInstalled(layout);
  return locked(join(layout.control, "worker.sqlite"), () =>
    prepareLegacyCopy(layout, config, plainPath(selectedSource), port(sourcePort)),
  );
}

async function main([action, root, ...args]) {
  const layout = dirs(plainPath(root));
  if (action === "initialize" && args.length === 4) {
    return initialize(layout, plainPath(args[0]), port(args[1]), port(args[2]), revision(args[3]));
  }
  const config = configuration(layout);
  checkInstalled(layout);
  if (action === "status" && args.length === 0) return read(layout.status);
  if ((action === "request" || action === "authorize") && args.length === 1) {
    if (action === "authorize" && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      throw new Error("Authorize the exact Fieldwork release in an interactive owner terminal");
    }
    const artifact = await release(layout.root, revision(args[0]));
    return submit(layout, config, action, artifact);
  }
  if (action === "adopt-legacy" && args.length === 3) {
    if (args[2] !== legacyRevision) {
      throw new Error(
        "Confirm the explicitly stopped e96361b legacy host by selecting its exact revision",
      );
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("Select the stopped legacy host in an interactive owner terminal");
    }
    return prepareLegacy(layout.root, args[0], args[1]);
  }
  if (action === "abort-legacy" && args.length === 1) {
    if (args[0] !== legacyRevision || !process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("Select the exact legacy revision in an interactive owner terminal");
    }
    return locked(join(layout.control, "worker.sqlite"), async () => {
      const state = requireJournal(layout);
      if (!state.adoption) throw new Error("This installation has no legacy import");
      if (["committed", "completed"].includes(state.adoption.phase)) {
        throw new Error("Legacy startup is forbidden after the managed import commits");
      }
      await blockLegacy(layout, config, state, "The owner aborted the legacy import");
      return read(layout.status);
    });
  }
  if ((action === "run" || action === "recover") && args.length === 0) {
    return locked(join(layout.control, "worker.sqlite"), async () => {
      if (action === "recover") {
        for (;;) {
          const state = await step(layout, config, true);
          publicStatus(layout, state);
          if (!state.pending) return read(layout.status);
          await sleep(2_000);
        }
      }
      let lastError;
      for (;;) {
        try {
          publicStatus(layout, await step(layout, config));
          lastError = undefined;
        } catch (error) {
          if (lastError !== error.message) {
            console.error("Fieldwork recovery needs attention:", error.message);
            lastError = error.message;
          }
          try {
            publicStatus(layout, requireJournal(layout), "recovery-needed");
          } catch {
            // A failed status write must not stop the worker from retrying recovery.
          }
        }
        await sleep(2_000);
      }
    });
  }
  throw new Error(
    "Use initialize, adopt-legacy, abort-legacy, status, authorize, request, run, or recover",
  );
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(sourceFile)
) {
  main(process.argv.slice(2))
    .then((output) => console.log(JSON.stringify(output, null, 2)))
    .catch((error) => {
      console.error("Fieldwork supervisor:", error.message);
      process.exitCode = 1;
    });
}
