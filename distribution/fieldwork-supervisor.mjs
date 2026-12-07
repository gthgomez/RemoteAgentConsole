import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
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
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { opendir } from "node:fs/promises";
import { createServer } from "node:http";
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

const maximumArtifactEntries = 60_000;
const maximumArtifactFileBytes = 128 * 1024 * 1024;
const maximumArtifactBytes = 1024 * 1024 * 1024;
const artifactReadConcurrency = 32;
const maximumArtifactChunkBytes = 1024 * 1024;

function artifactPathSegment(name) {
  return (
    name.length <= 255 &&
    !/[\p{Cc}<>:"/\\|?*]/u.test(name) &&
    !/[. ]$/.test(name) &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(
      name,
    )
  );
}

export async function releaseArtifactTree(directory) {
  const root = realpathSync.native(directory);
  const records = new Map();
  const files = [];
  const links = [];
  const key = (path) => path.toLowerCase();
  async function visit(folder, prefix, depth) {
    if (depth > 64) throw new Error("The release artifact tree is too deeply nested");
    for await (const entry of await opendir(folder)) {
      if (!prefix.length && entry.name === "release.json") continue;
      const parts = [...prefix, entry.name];
      const path = parts.join("/");
      const recordKey = key(path);
      if (
        !artifactPathSegment(entry.name) ||
        path.length > 4_096 ||
        records.has(recordKey) ||
        records.size >= maximumArtifactEntries ||
        (!prefix.length && recordKey === "release.json")
      ) {
        throw new Error("The release artifact tree exceeds its limits or has an ambiguous path");
      }
      const diskPath = join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        if (!parts.slice(0, -1).includes("node_modules")) {
          throw new Error("Unexpected release junction or symbolic link");
        }
        records.set(recordKey, [path, "link"]);
        links.push({ recordKey, diskPath });
      } else if (entry.isDirectory()) {
        records.set(recordKey, [path, "directory"]);
        await visit(diskPath, parts, depth + 1);
      } else if (entry.isFile()) {
        records.set(recordKey, [path, "file"]);
        files.push({ recordKey, diskPath });
      } else {
        throw new Error("The release contains an unsupported artifact file type");
      }
    }
  }
  await visit(root, [], 0);

  for (const { recordKey, diskPath } of links) {
    const raw = readlinkSync(diskPath);
    // Windows can return a drive path in the Win32 namespace form.
    const linkPath = /^\\\\\?\\[a-z]:[\\/]/i.test(raw) ? raw.slice(4) : raw;
    const target = resolve(dirname(diskPath), linkPath);
    const recordAt = (path) =>
      within(path, root) && records.get(key(relative(root, path).split(sep).join("/")));
    // The junction's stored path can use an ordinary DOS alias while native
    // realpath reports its long name. Only ordinary paths may be canonicalized.
    const dest = recordAt(target) || recordAt(realpathSync.native(plainPath(target)));
    if (
      !dest ||
      dest[1] === "link" ||
      relative(join(root, dest[0]), realpathSync.native(diskPath)) !== ""
    ) {
      throw new Error(
        "Release junction or symbolic link must target a file or directory in the sealed tree",
      );
    }
    records.get(recordKey).push(dest[0]);
  }

  let total = 0;
  for (let offset = 0; offset < files.length; offset += artifactReadConcurrency) {
    const batch = files.slice(offset, offset + artifactReadConcurrency);
    const results = await Promise.allSettled(
      batch.map(async ({ recordKey, diskPath }) => {
        const info = lstatSync(diskPath);
        total += info.size;
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          info.size > maximumArtifactFileBytes ||
          total > maximumArtifactBytes
        ) {
          throw new Error("The release has an unsafe or over-limit artifact file");
        }
        const digest = createHash("sha256");
        let readBytes = 0;
        for await (const chunk of createReadStream(diskPath, {
          flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
          highWaterMark: Math.max(1, Math.min(info.size, maximumArtifactChunkBytes)),
          end: info.size,
        })) {
          readBytes += chunk.length;
          if (readBytes > info.size)
            throw new Error("An artifact file changed during verification");
          digest.update(chunk);
        }
        if (readBytes !== info.size)
          throw new Error("An artifact file changed during verification");
        records.get(recordKey).push(info.size, digest.digest("hex"));
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  const digest = createHash("sha256");
  digest.update("fieldwork-release-artifact-tree-v1\n");
  for (const path of Array.from(records.keys()).sort()) {
    digest.update(`${JSON.stringify(records.get(path))}\n`);
  }
  return { schemaVersion: 1, sha256: digest.digest("hex"), entries: records.size };
}

async function verifyArtifactTree(directory, expected) {
  if (expected === undefined) return "legacy";
  if (
    expected?.schemaVersion !== 1 ||
    !digestPattern.test(expected.sha256) ||
    !Number.isSafeInteger(expected.entries) ||
    expected.entries < 1 ||
    expected.entries > maximumArtifactEntries
  ) {
    throw new Error("Invalid release artifact tree manifest");
  }
  const actual = await releaseArtifactTree(directory);
  if (actual.sha256 !== expected.sha256 || actual.entries !== expected.entries) {
    throw new Error("The release artifact tree differs from its validation manifest");
  }
  return "complete";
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

function readReleaseManifest(root, id) {
  const directory = plainPath(join(root, "releases", revision(id)));
  const path = plainPath(join(directory, "release.json"));
  const info = existsSync(path) ? lstatSync(path) : null;
  if (info && (!info.isFile() || info.size > 1024 * 1024)) {
    throw new Error("Invalid release validation manifest");
  }
  const content = info ? readFileSync(path) : null;
  const manifest = content && JSON.parse(content);
  if (
    manifest?.schemaVersion !== 1 ||
    manifest.revision !== id ||
    !["install", "verify", "build", "runtimeDependencies"].every(
      (key) => manifest.validation?.[key] === "passed",
    )
  ) {
    throw new Error("The release has no completed validation manifest");
  }
  return {
    directory,
    id,
    manifest,
    manifestDigest: createHash("sha256").update(content).digest("hex"),
  };
}

async function release(root, id) {
  const { directory, manifest, manifestDigest } = readReleaseManifest(root, id);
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
  const integrity = await verifyArtifactTree(directory, manifest.artifactTree);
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
    manifestDigest,
    integrity,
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
    maintenance: plainPath(join(root, "supervisor", "owner-maintenance.json")),
    maintenanceReady: plainPath(join(root, "supervisor", "owner-maintenance-ready.json")),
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
        !/^(?:RAC_|(?:NODE_OPTIONS|NODE_PATH|TSX_TSCONFIG_PATH)$)/i.test(key) ||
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

function requireOrdinarySqliteFiles(database) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = plainPath(database + suffix);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) {
      throw new Error("Supervisor SQLite files must have one ordinary local name");
    }
  }
}

function databaseOwnerPath(data) {
  const database = plainPath(join(data, "host.sqlite"));
  requireOrdinarySqliteFiles(database);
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
  if (artifact.integrity === "complete") {
    await verifyArtifactTree(artifact.directory, artifact.webManifest.artifactTree);
    if ((await hash(join(artifact.directory, "release.json"))) !== artifact.manifestDigest) {
      throw new Error("The release manifest changed before startup");
    }
  } else {
    await verifyWeb(artifact.directory, artifact.webManifest);
  }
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
  requireOrdinarySqliteFiles(path);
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
  requireOrdinarySqliteFiles(dbFile);
  requireOrdinarySqliteFiles(destination);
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
  requireOrdinarySqliteFiles(dbFile);
  requireOrdinarySqliteFiles(source);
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
    (pending.attempt !== undefined && !instancePattern.test(pending.attempt)) ||
    (pending.offlineRecovery !== undefined && pending.offlineRecovery !== true) ||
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
  let currentError;
  try {
    current = await boundRelease(layout, state.current, true);
  } catch (error) {
    if (state.adoption?.phase === "holding") {
      return blockLegacy(layout, config, state, String(error.message).slice(0, 300));
    }
    if (adoptionInProgress(state) || state.pending?.phase === "committed") throw error;
    currentError = error;
  }
  if (adoptionInProgress(state)) return bootstrapLegacy(layout, config, state, current);
  const data = config.data;
  const livePort = config.productionPort;
  const database = plainPath(join(data, "host.sqlite"));
  const ownDatabase = databaseOwnerPath(data);

  if (currentError && state.pending && !state.pending.offlineRecovery) {
    if (!(await quarantineOfflineMarker(data, livePort))) {
      const phase = state.pending.phase;
      const candidateMayOwnPort =
        phase === "activating" ||
        (phase === "rolling-back" && state.pending.failedPhase === "activating");
      const owner = candidateMayOwnPort && marker(data, livePort, state.pending.id);
      // Before commit the existing flow still verifies exact served bytes and
      // the admission hold. Before stopping it, the launcher proves port ownership.
      if (!owner || !alive(owner.pid)) throw currentError;
    }
    state.pending.offlineRecovery = true;
    save();
  }

  if (!state.pending) {
    if (current) {
      try {
        await start(current, data, livePort, false, layout);
      } catch (error) {
        currentError = error;
      }
    }
    if (recovery) {
      if (currentError) throw currentError;
      return state;
    }
    let queued;
    for (const item of readdirSync(layout.requests)) {
      const id = item.slice(0, -5);
      if (!item.endsWith(".json") || !revisionPattern.test(id) || id === state.current.id) continue;
      const outcome = read(objectPath(layout.results, id));
      const request = read(objectPath(layout.requests, id));
      const grant = read(objectPath(layout.approvals, id));
      if (outcome && !queuedRetry(grant, outcome)) continue;
      if (!request || request.installation !== config.id || request.id !== id) continue;
      if (
        !grant ||
        grant.installation !== config.id ||
        grant.id !== id ||
        grant.manifestDigest !== request.manifestDigest ||
        !currentOwnerGrant(layout, config, grant)
      ) {
        queued ??= id;
        continue;
      }
      if (grant.notBefore !== undefined) {
        const earliest = Date.parse(grant.notBefore);
        if (!Number.isFinite(earliest) || earliest > Date.now()) {
          queued ??= id;
          continue;
        }
      }
      if (currentError) {
        if (!(await quarantineOfflineMarker(data, livePort))) throw currentError;
        // The ownership check yields. Re-read the exact grant before claiming it.
        const freshGrant = read(objectPath(layout.approvals, id));
        const freshOutcome = read(objectPath(layout.results, id));
        const freshRequest = read(objectPath(layout.requests, id));
        if (
          maintenanceOperationId(freshRequest, freshGrant, freshOutcome) !==
            maintenanceOperationId(request, grant, outcome) ||
          !currentOwnerGrant(layout, config, freshGrant)
        )
          continue;
      }
      state.pending = {
        id,
        manifestDigest: grant.manifestDigest,
        phase: "validating",
        validation: "pending",
        nonce: randomUUID(),
        prior: state.current,
        ...(grant.attempt && { attempt: grant.attempt }),
        ...(currentError && { offlineRecovery: true }),
      };
      save();
      break;
    }
    if (!state.pending) {
      if (currentError) throw currentError;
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
      ...(pending.attempt && { attempt: pending.attempt }),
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
      if (pending.offlineRecovery) {
        if (!(await quarantineOfflineMarker(data, livePort))) {
          throw new Error("The production port is no longer offline");
        }
        pending.phase = "backing-up";
      } else {
        pending.old = await ready(data, livePort, current);
        pending.phase = "draining";
      }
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
      pending.backupDigest = await locked(ownDatabase, async () => {
        if (pending.offlineRecovery && (await listening(livePort))) {
          throw new Error("A listener appeared before the production backup");
        }
        return makeBackup(database, snapshot);
      });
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
      await stopFailedCandidate(isolated, config.validationPort);
    }
  }
  if (pending.failedPhase === "activating") {
    await stopFailedCandidate(data, livePort);
    await locked(ownDatabase, async () => {
      if (pending.offlineRecovery && (await listening(livePort))) {
        throw new Error("A listener appeared before the production restore");
      }
      await restore(database, snapshot, pending.backupDigest);
    });
    pending.phase = "restored";
    save();
  }
  return restartPrior();

  async function stopFailedCandidate(directory, localPort) {
    if (await quarantineOfflineMarker(directory, localPort)) return;
    const launcher = pending.offlineRecovery ? await boundRelease(layout, pending) : current;
    await stop(launcher, directory, localPort, pending.id);
  }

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
    if (pending.offlineRecovery) {
      try {
        if (!current) throw currentError;
        await start(current, data, livePort, false, layout);
      } catch (error) {
        finish("rolled-back", pending.failure);
        throw error;
      }
    } else {
      await start(current, data, livePort, false, layout);
    }
    return finish("rolled-back", pending.failure);
  }
}

function submit(layout, config, action, artifact, notBefore) {
  const directory = action === "authorize" ? layout.approvals : layout.requests;
  const path = objectPath(directory, artifact.id);
  const record = {
    installation: config.id,
    id: artifact.id,
    manifestDigest: artifact.manifestDigest,
    ...(notBefore && { notBefore }),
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

function maintenanceOrigin(value) {
  const url = new URL(value);
  if (url.origin !== value || url.protocol !== "https:" || !url.hostname.endsWith(".ts.net")) {
    throw new Error("Enter the exact private Tailscale HTTPS origin, without a trailing slash");
  }
  return url;
}

function maintenanceSettings(layout, config) {
  const settings = read(layout.maintenance);
  if (!settings) return null;
  if (
    settings.schemaVersion !== 1 ||
    settings.installation !== config.id ||
    typeof settings.credentialDigest !== "string" ||
    !digestPattern.test(settings.credentialDigest) ||
    !instancePattern.test(settings.generation ?? "") ||
    port(settings.port) !== settings.port ||
    settings.port === config.productionPort ||
    settings.port === config.validationPort
  ) {
    throw new Error("Invalid owner maintenance settings");
  }
  maintenanceOrigin(settings.origin);
  return settings;
}

function enrollMaintenance(layout, config, origin, localPort) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Enroll owner maintenance from an interactive Windows owner terminal");
  }
  maintenanceOrigin(origin);
  const endpoint = port(localPort);
  if ([config.productionPort, config.validationPort].includes(endpoint)) {
    throw new Error("Owner maintenance needs a separate loopback port");
  }
  const credential = randomBytes(32).toString("base64url");
  writeJson(layout.maintenance, {
    schemaVersion: 1,
    installation: config.id,
    origin,
    port: endpoint,
    credentialDigest: createHash("sha256").update(credential).digest("hex"),
    generation: randomUUID(),
  });
  return { origin, localPort: endpoint, credential };
}

function queuedRetry(grant, outcome) {
  return (
    outcome?.status === "rolled-back" &&
    instancePattern.test(grant?.attempt ?? "") &&
    grant.attempt !== outcome.attempt
  );
}

function currentOwnerGrant(layout, config, grant) {
  if (!grant) return false;
  if (grant.ownerGeneration === undefined) return true; // Existing local terminal grant.
  try {
    return maintenanceSettings(layout, config)?.generation === grant.ownerGeneration;
  } catch {
    return false;
  }
}

function maintenanceOperationId(request, grant, result) {
  return createHash("sha256")
    .update(JSON.stringify([request, grant, result]))
    .digest("hex");
}

function maintenanceRequests(layout, config) {
  const pending = requireJournal(layout).pending;
  const rows = readdirSync(layout.requests)
    .filter((name) => /^[a-f0-9]{40}\.json$/.test(name))
    .flatMap((name) => {
      const request = read(join(layout.requests, name));
      if (
        request?.installation !== config.id ||
        request.id !== name.slice(0, -5) ||
        !digestPattern.test(request.manifestDigest)
      )
        return [];
      const grant = read(objectPath(layout.approvals, request.id));
      const result = read(objectPath(layout.results, request.id));
      const scheduled =
        grant?.installation === config.id &&
        grant.manifestDigest === request.manifestDigest &&
        currentOwnerGrant(layout, config, grant);
      return [
        {
          revision: request.id,
          manifestDigest: request.manifestDigest,
          operationId: maintenanceOperationId(request, grant, result),
          state:
            (pending?.id === request.id ? pending.phase : undefined) ??
            (scheduled && queuedRetry(grant, result) ? "authorized" : result?.status) ??
            (scheduled ? "authorized" : "requested"),
          ...(scheduled &&
            (!result || queuedRetry(grant, result)) &&
            grant.notBefore && {
              notBefore: grant.notBefore,
            }),
        },
      ];
    });
  return rows.sort((first, second) => priority(first) - priority(second)).slice(0, 64);

  function priority(entry) {
    if (entry.revision === pending?.id) return 0;
    if (entry.state === "requested" || entry.state === "authorized") return 1;
    return entry.state === "rolled-back" ? 2 : 3;
  }
}

const maintenancePage = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fieldwork maintenance</title>
<style nonce="NONCE">:root{color-scheme:light dark;font:1rem system-ui}body{margin:auto;padding:1.25rem;max-width:38rem}
fieldset,article{margin:1rem 0;padding:1rem;border:1px solid GrayText;border-radius:.65rem}
input,button{font:inherit;min-height:44px;margin:.25rem 0}input{max-width:100%;box-sizing:border-box}
button{padding:.35rem .85rem}code{overflow-wrap:anywhere}label{display:block}main{display:block}</style>
<main><h1>Fieldwork maintenance</h1>
<form id="unlock"><label for="owner">Owner maintenance credential</label>
<input id="owner" type="password" autocomplete="current-password" required>
<button>Unlock and refresh</button></form>
<p role="status" id="status"></p><section id="requests" aria-label="Maintenance requests"></section></main>
<script nonce="NONCE">
const byId=id=>document.getElementById(id);
const status=byId("status"), requests=byId("requests"), owner=byId("owner");
const create=(tag,value)=>{const el=document.createElement(tag);el.textContent=value;return el};
async function call(path,value){
 const response=await fetch(path,{method:value?"POST":"GET",credentials:"omit",cache:"no-store",
 headers:{Authorization:"Bearer "+owner.value,"Content-Type":"application/json"},body:value?JSON.stringify(value):undefined});
 const data=await response.json();
 if(!response.ok) throw new Error(data.error);
 return data;
}
async function refresh(){
 const snapshot=await call("/maintenance/status");
 status.textContent="Installed "+(snapshot.status?.installedRevision??"unknown")+" · "+(snapshot.status?.phase??"unknown");
 requests.replaceChildren();
 for(const row of snapshot.requests){
  const card=create("article","");
  card.append(create("h2",row.state),create("p",row.revision),create("p","Artifact SHA-256"),create("code",row.manifestDigest));
  if(row.notBefore) card.append(create("p","Scheduled for "+new Date(row.notBefore).toLocaleString()));
  if(row.state==="requested"||row.state==="rolled-back"||row.state==="authorized"){
   const retry=row.state==="rolled-back";
   const label=create("label","Optional activation time");
   const time=document.createElement("input");time.type="datetime-local";label.append(time);
   if(row.state!=="authorized") card.append(label);
   const operations=retry?[["retry","Authorize a retry"]]:row.state==="authorized"?[["cancel","Cancel request"]]:[["authorize","Authorize this release"],["cancel","Cancel request"]];
   for(const [action,label] of operations){
    const control=create("button",label);control.type="button";card.append(control);
    control.onclick=async()=>{
      control.disabled=true;
      try {
        const value={revision:row.revision,manifestDigest:row.manifestDigest,operationId:row.operationId};
        if(action!=="cancel"&&time.value) value.notBefore=new Date(time.value).toISOString();
        await call("/maintenance/"+action,value);await refresh();
      } catch(error){status.textContent=error.message;control.disabled=false;}
    };
   }
  }
  requests.append(card);
 }
}
byId("unlock").onsubmit=async event=>{event.preventDefault();try{await refresh()}catch(error){requests.replaceChildren();status.textContent=error.message}};
</script></html>`;

async function maintenanceInput(request) {
  if (request.headers["content-type"] !== "application/json") throw new Error("Expected JSON");
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2048) throw new Error("Maintenance request is too large");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid request");
  revision(value.revision);
  if (
    typeof value.manifestDigest !== "string" ||
    !digestPattern.test(value.manifestDigest) ||
    typeof value.operationId !== "string" ||
    !digestPattern.test(value.operationId)
  )
    throw new Error("Invalid artifact or operation digest");
  if (value.notBefore !== undefined) {
    const date = Date.parse(value.notBefore);
    if (!Number.isFinite(date) || date < Date.now() || date > Date.now() + 7 * 86_400_000)
      throw new Error("Choose an activation time within the next seven days");
    value.notBefore = new Date(date).toISOString();
  }
  return value;
}

function matchingMaintenanceRequest(
  layout,
  config,
  { revision: id, manifestDigest, operationId },
  action,
) {
  const journal = requireJournal(layout);
  const result = read(objectPath(layout.results, id));
  const grant = read(objectPath(layout.approvals, id));
  const liveGrant = currentOwnerGrant(layout, config, grant);
  const liveRetry = liveGrant && queuedRetry(grant, result);
  if (
    journal.pending?.id === id ||
    journal.current.id === id ||
    (action === "retry"
      ? result?.status !== "rolled-back" || result.installation !== config.id || liveRetry
      : Boolean(result) && !(action === "cancel" && liveRetry)) ||
    (action === "authorize" && liveGrant)
  ) {
    throw new Error("This request has reached the supervisor");
  }
  const request = read(objectPath(layout.requests, id));
  if (
    request?.installation !== config.id ||
    request.id !== id ||
    request.manifestDigest !== manifestDigest ||
    maintenanceOperationId(request, grant, result) !== operationId
  ) {
    throw new Error("The stored request no longer matches");
  }
  return { request, result, grant };
}

function authorizeMaintenance(
  layout,
  config,
  artifact,
  { result, grant },
  notBefore,
  ownerGeneration,
) {
  const attempt = randomUUID();
  if (result) {
    const archive = plainPath(join(layout.control, "maintenance-history"));
    mkdirSync(archive, { recursive: true });
    writeJson(join(archive, `${artifact.id}-${attempt}.json`), result, true);
  }
  writeJson(
    objectPath(layout.approvals, artifact.id),
    {
      installation: config.id,
      id: artifact.id,
      manifestDigest: artifact.manifestDigest,
      attempt,
      ownerGeneration,
      ...(notBefore && { notBefore }),
    },
    !grant,
  );
  return { status: "authorized", attempt };
}

async function startMaintenance(layout, config) {
  const initial = maintenanceSettings(layout, config);
  if (!initial) return;
  let changing = false;
  const witness = {
    installation: config.id,
    pid: process.pid,
    port: initial.port,
    supervisorDigest: await hash(sourceFile),
    startedAt: new Date().toISOString(),
  };
  const server = createServer(
    { requestTimeout: 8_000, headersTimeout: 5_000 },
    async (request, response) => {
      const json = (code, value) => {
        response.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(value));
      };
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Referrer-Policy", "no-referrer");
      try {
        const settings = maintenanceSettings(layout, config);
        const origin = settings && maintenanceOrigin(settings.origin);
        if (!origin || origin.host !== request.headers.host || settings.port !== initial.port) {
          return json(421, { error: "This is not the configured maintenance origin." });
        }
        if (request.method === "GET" && request.url === "/") {
          const nonce = randomBytes(18).toString("base64");
          response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
          });
          return response.end(maintenancePage.replaceAll("NONCE", nonce));
        }
        const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
        if (
          !token ||
          !timingSafeEqual(
            createHash("sha256").update(token).digest(),
            Buffer.from(settings.credentialDigest, "hex"),
          )
        ) {
          return json(401, { error: "Enter the owner maintenance credential." });
        }
        if (request.method === "GET" && request.url === "/maintenance/status") {
          return json(200, {
            status: read(layout.status),
            requests: maintenanceRequests(layout, config),
          });
        }
        if (
          request.method !== "POST" ||
          !["/maintenance/authorize", "/maintenance/retry", "/maintenance/cancel"].includes(
            request.url,
          )
        ) {
          return json(404, { error: "Unknown maintenance operation." });
        }
        if (request.headers.origin !== origin.origin) {
          return json(403, { error: "Open maintenance directly at its private HTTPS address." });
        }
        if (changing) return json(409, { error: "A maintenance operation is being checked." });
        changing = true;
        try {
          const input = await maintenanceInput(request);
          const action = request.url.slice("/maintenance/".length);
          const ownerNow = maintenanceSettings(layout, config);
          if (
            ownerNow?.generation !== settings.generation ||
            ownerNow.credentialDigest !== settings.credentialDigest
          ) {
            throw new Error("The owner credential changed");
          }
          const selected = matchingMaintenanceRequest(layout, config, input, action);
          const { request: stored, result } = selected;
          if (request.url === "/maintenance/cancel") {
            writeJson(
              objectPath(layout.results, stored.id),
              {
                installation: config.id,
                revision: stored.id,
                status: "cancelled",
                at: new Date().toISOString(),
                validation: "pending",
              },
              !result,
            );
            return json(200, { status: "cancelled" });
          }
          // Bind the exact manifest here. The supervisor verifies its complete
          // artifact tree before it validates the release or drains production.
          const artifact = readReleaseManifest(layout.root, stored.id);
          if (
            artifact.manifest.artifactTree?.schemaVersion !== 1 ||
            !digestPattern.test(artifact.manifest.artifactTree.sha256) ||
            artifact.manifestDigest !== stored.manifestDigest
          ) {
            throw new Error("Remote authorization requires an unchanged, fully sealed release");
          }
          return json(
            200,
            authorizeMaintenance(
              layout,
              config,
              artifact,
              selected,
              input.notBefore,
              settings.generation,
            ),
          );
        } finally {
          changing = false;
        }
      } catch {
        return json(409, {
          error:
            "The candidate or maintenance authority changed. Refresh the request and verify its artifact.",
        });
      }
    },
  );
  server.maxConnections = 16;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(initial.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", () => server.close());
  try {
    writeJson(layout.maintenanceReady, witness);
  } catch (error) {
    server.close();
    throw error;
  }
  server.unref();
  return server;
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
  if (action === "maintenance-enroll" && args.length === 2) {
    return locked(join(layout.control, "worker.sqlite"), () =>
      enrollMaintenance(layout, config, args[0], args[1]),
    );
  }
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
      let maintenance;
      let maintenanceRetryAt = 0;
      let maintenanceError;
      let lastError;
      for (;;) {
        if (!maintenance?.listening && Date.now() >= maintenanceRetryAt) {
          maintenanceRetryAt = Date.now() + 15_000;
          try {
            maintenance = await startMaintenance(layout, config);
            maintenanceError = undefined;
          } catch (error) {
            const detail = error.code ?? "configuration";
            if (detail !== maintenanceError) {
              console.error("Fieldwork owner maintenance listener unavailable:", detail);
              maintenanceError = detail;
            }
          }
        }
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
    "Use initialize, adopt-legacy, abort-legacy, status, maintenance-enroll, authorize, request, run, or recover",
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
