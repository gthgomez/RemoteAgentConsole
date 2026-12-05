import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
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
    await assert.rejects(call("authorize", candidate), { stderr: /interactive owner terminal/ });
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
      "[IO.File]::WriteAllText((Join-Path $DataDirectory 'observed-hold'), $env:RAC_FIELDWORK_ACTIVATION_HOLD)",
      "throw 'Fixture interruption before a host can listen.'",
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
    const implementation = await import(pathToFileURL(installed).href);
    const adopt = () => implementation.prepareLegacy(root, source, legacyPort);
    await assert.rejects(call("adopt-legacy", source, legacyPort, legacyRevision), {
      stderr: /interactive owner terminal/,
    });
    await assert.rejects(call("adopt-legacy", source, legacyPort, baseline), {
      stderr: /explicitly stopped e96361b/,
    });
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
    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(call("recover"), { stderr: /launcher could not finish Start/ });
      assert.equal(readFileSync(join(data, "observed-hold"), "utf8"), "1");
      assert.equal(JSON.parse(readFileSync(journal, "utf8")).adoption.phase, "holding");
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
