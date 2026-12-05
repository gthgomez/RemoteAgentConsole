import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
import { fileURLToPath } from "node:url";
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

async function fixtureRelease(root, id) {
  const directory = join(root, "releases", id);
  const launcher = "scripts/fieldwork.ps1";
  const hostEntry = "apps/host/src/server.ts";
  const webIndex = "apps/web/dist/index.html";
  const webAsset = "apps/web/dist/assets/index-test.js";
  const archive = ".fieldwork-source.tar";
  write(join(directory, launcher), "throw 'The receipt fixture must never start a host.'\n");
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
