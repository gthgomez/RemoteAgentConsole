import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import * as supervisor from "../distribution/fieldwork-supervisor.mjs";

const run = promisify(execFile);
const supervisorPath = fileURLToPath(
  new URL("../distribution/fieldwork-supervisor.mjs", import.meta.url),
);
const installerPath = fileURLToPath(
  new URL("../distribution/install-maintenance-supervisor.ps1", import.meta.url),
);
const baseRevision = "1".repeat(40);
const candidateRevision = "2".repeat(40);

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function fixture(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "fieldwork-artifact-test-"));
  t.after(() => {
    const owned = realpathSync(root);
    assert.equal(dirname(owned), parent);
    assert.ok(owned.startsWith(join(parent, "fieldwork-artifact-test-")));
    rmSync(owned, { recursive: true, maxRetries: 3, retryDelay: 100 });
  });
  return root;
}

test("owner enrollment preflight walks ordinary Windows ancestors and rejects junctions", {
  skip: process.platform !== "win32",
}, async (t) => {
  const workspace = fixture(t);
  const root = join(workspace, "installation");
  const control = join(root, "supervisor");
  const installed = join(control, "fieldwork-supervisor.mjs");
  const reviewed = join(workspace, "reviewed", "fieldwork-supervisor.mjs");
  const startup = join(root, "Start-FieldworkManaged.ps1");
  const journal = join(control, "journal.json");
  write(reviewed, "// Reviewed fixture");
  write(installed, "// Existing fixture");
  write(startup, "throw 'The preflight must not start the supervisor'");
  write(journal, JSON.stringify({ pending: null }));
  const bootstrap = join(workspace, "preflight.ps1");
  write(
    bootstrap,
    [
      "param($Installer, $InstallRoot, $Source, $Sha, [switch]$Enroll)",
      "$ErrorActionPreference = 'Stop'",
      "function Get-ScheduledTask {",
      "  param($TaskName)",
      "  $startup = Join-Path $InstallRoot 'Start-FieldworkManaged.ps1'",
      "  [pscustomobject]@{ State = 'Running'; Actions = @(",
      "    [pscustomobject]@{ WorkingDirectory = $InstallRoot; Arguments = ('-File \"' + $startup + '\"') }",
      "  ) }",
      "}",
      "function Stop-ScheduledTask { throw 'Unexpected task mutation' }",
      "function Start-ScheduledTask { throw 'Unexpected task mutation' }",
      "& $Installer -InstallRoot $InstallRoot -Source $Source -ExpectedSha256 $Sha -MaintenanceOrigin 'https://fixture.test.ts.net:8444' -MaintenancePort 49320 -Preflight:(!$Enroll)",
    ].join("\n"),
  );
  const invoke = (source, ...args) =>
    run("pwsh.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      bootstrap,
      installerPath,
      root,
      source,
      createHash("sha256").update(readFileSync(reviewed)).digest("hex"),
      ...args,
    ]);
  assert.match((await invoke(reviewed)).stdout, /ready to enroll/);
  await assert.rejects(invoke(reviewed, "-Enroll"), {
    stderr: /interactive Windows owner terminal/,
  });
  const junction = join(workspace, "linked-review");
  symlinkSync(dirname(reviewed), junction, "junction");
  await assert.rejects(invoke(join(junction, "fieldwork-supervisor.mjs")), {
    stderr: /ordinary Windows filesystem paths/,
  });
  assert.equal(readFileSync(installed, "utf8"), "// Existing fixture");
  assert.equal(readFileSync(journal, "utf8"), '{"pending":null}');
});

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

async function createRelease(root, revision, full) {
  const directory = join(root, "releases", revision);
  const launcher = "scripts/fieldwork.ps1";
  const archive = ".fieldwork-source.tar";
  const hostEntry = "apps/host/src/server.ts";
  const webIndex = "apps/web/dist/index.html";
  const webAsset = "apps/web/dist/assets/index.js";
  write(join(directory, launcher), "throw 'This test must never launch a host.'");
  write(join(directory, hostEntry), "// Entrypoint fixture.");
  write(join(directory, webIndex), '<script src="/assets/index.js"></script>');
  write(join(directory, webAsset), "// PWA fixture.");
  const source = join(directory, "apps/host/src/loaded-module.ts");
  const dependency = join(directory, "node_modules/.pnpm/example/node_modules/example/index.cjs");
  write(source, "// Fieldwork module.");
  write(dependency, "// Dependency module.");
  symlinkSync(
    dirname(dependency),
    join(directory, "node_modules", "example"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await run("tar.exe", ["-cf", archive, launcher, hostEntry, "apps/host/src/loaded-module.ts"], {
    cwd: directory,
  });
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
      revision,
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
      ...(full && { artifactTree: await supervisor.releaseArtifactTree(directory) }),
    }),
  );
  return { directory, source, dependency };
}

test("the supervisor refuses a modified transitive artifact while preserving legacy installation", {
  skip: process.platform !== "win32",
}, async (t) => {
  const workspace = fixture(t);
  const root = join(workspace, "installation");
  await createRelease(root, baseRevision, false);
  const candidate = await createRelease(root, candidateRevision, true);
  const productionPort = await freePort();
  let validationPort;
  do {
    validationPort = await freePort();
  } while (validationPort === productionPort);

  await run(process.execPath, [
    supervisorPath,
    "initialize",
    root,
    join(workspace, "state"),
    String(productionPort),
    String(validationPort),
    baseRevision,
  ]);
  const installedSupervisor = join(root, "supervisor", "fieldwork-supervisor.mjs");
  const request = () =>
    run(process.execPath, [installedSupervisor, "request", root, candidateRevision]);
  assert.equal(JSON.parse((await request()).stdout).status, "requested");

  for (const path of [candidate.source, candidate.dependency]) {
    const original = readFileSync(path);
    write(path, "throw new Error('Tampered fixture')");
    await assert.rejects(request(), { stderr: /artifact tree differs/ });
    write(path, original);
  }

  const extra = join(candidate.directory, "apps/host/src/extra.cjs");
  write(extra, "// An unlisted resolution target.");
  await assert.rejects(request(), { stderr: /artifact tree differs/ });
  rmSync(extra);

  const alias = join(candidate.directory, "node_modules", "example");
  const nested = join(candidate.directory, "node_modules", "nested-example");
  symlinkSync(alias, nested, "junction");
  await assert.rejects(request(), { stderr: /junctions? or symbolic links?/ });
  rmSync(nested);

  const external = join(workspace, "outside");
  mkdirSync(external);
  write(join(external, "index.cjs"), "// Outside resolved artifact");
  rmSync(alias);
  symlinkSync(external, alias, "junction");
  await assert.rejects(request(), { stderr: /junction or symbolic link/ });
  assert.ok(existsSync(join(external, "index.cjs")));
});

test("the supervisor strips inherited Node loaders before launching a packaged host", {
  skip: process.platform !== "win32",
}, async (t) => {
  const root = fixture(t);
  const supervisorFixture = join(root, "fixture-supervisor.mjs");
  write(supervisorFixture, `${readFileSync(supervisorPath, "utf8")}\nexport { invoke };\n`);
  const { invoke } = await import(pathToFileURL(supervisorFixture).href);
  const launcher = join(root, "fixture.ps1");
  const completion = join(root, "launcher-seen.txt");
  const names = ["NODE_OPTIONS", "NODE_PATH", "TSX_TSCONFIG_PATH"];
  write(
    launcher,
    [
      "param($Action, $DataDirectory, $Port)",
      "if ($env:NODE_OPTIONS -or $env:NODE_PATH -or $env:TSX_TSCONFIG_PATH) { throw 'Inherited Node loader settings' }",
      "[IO.File]::WriteAllText((Join-Path $DataDirectory 'launcher-seen.txt'), $Action)",
    ].join("\n"),
  );
  const previous = names.map((name) => process.env[name]);
  try {
    for (const name of names) process.env[name] = "fixture loader contamination";
    await invoke(
      {
        directory: root,
        launcher,
        launcherDigest: createHash("sha256").update(readFileSync(launcher)).digest("hex"),
        id: candidateRevision,
      },
      "Start",
      root,
      await freePort(),
      false,
    );
  } finally {
    for (const [index, name] of names.entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
  }
  assert.equal(readFileSync(completion, "utf8"), "Start");
});
