import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveHostLaunch } from "../src/host-launch-config.js";

it("admits an explicit managed launch only for the bound data, port and staged release", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "fieldwork-launch-config-"));
  try {
    const fixture = await realpath(scratch);
    const root = join(fixture, "install");
    const data = join(fixture, "data");
    const revision = "a".repeat(40);
    const release = join(root, "releases", revision);
    await mkdir(release, { recursive: true });
    await mkdir(data);
    await writeFile(join(release, "release.json"), JSON.stringify({ revision }));
    await writeFile(
      join(data, "fieldwork-installation.json"),
      JSON.stringify({
        schemaVersion: 1,
        root,
        data,
        productionPort: 49318,
        validationPort: 49319,
      }),
    );
    const settings = {
      RAC_CONTROL_DIRECTORY: data,
      RAC_HOST_PORT: "49318",
      RAC_FIELDWORK_REVISION: revision,
      RAC_FIELDWORK_INSTALL_ROOT: root,
      RAC_FIELDWORK_UPDATE_STATUS_FILE: join(root, "supervisor", "status.json"),
    };
    expect(() => resolveHostLaunch([], settings, release)).toThrow(
      "Inherited Fieldwork launch settings",
    );
    expect(() =>
      resolveHostLaunch([], { RAC_HOST_DATABASE_PATH: join(data, "host.sqlite") }, release),
    ).toThrow("Managed Fieldwork data requires an explicit Fieldwork launch");
    expect(() =>
      resolveHostLaunch(["--fieldwork-launch"], { ...settings, RAC_HOST_PORT: "49319" }, release),
    ).toThrow("bound installation, port and release");
    expect(() => resolveHostLaunch(["--fieldwork-launch"], settings, root)).toThrow(
      "bound installation, port and release",
    );
    expect(() =>
      resolveHostLaunch(
        ["--fieldwork-launch"],
        { ...settings, RAC_HOST_DATABASE_PATH: join(fixture, "ambient-test.sqlite") },
        release,
      ),
    ).toThrow("cannot override its database path");
    expect(resolveHostLaunch(["--fieldwork-launch"], settings, release)).toMatchObject({
      databasePath: join(data, "host.sqlite"),
      controlDirectory: data,
      port: 49318,
      revision,
    });

    const control = { RAC_CONTROL_DIRECTORY: data, RAC_HOST_PORT: "49318" };
    await writeFile(join(data, "host.json"), JSON.stringify({ port: 49318, revision }));
    const pair = ["--fieldwork-launch", "--pair"];
    const stop = ["--fieldwork-launch", "--validate-launch", "--validate-running"];
    expect(() => resolveHostLaunch(pair, control, root)).toThrow(
      "bound installation, port and release",
    );
    expect(() => resolveHostLaunch(stop, control, root)).toThrow(
      "bound installation, port and release",
    );
    expect(() =>
      resolveHostLaunch(stop, { ...control, RAC_FIELDWORK_REVISION: "b".repeat(40) }, release),
    ).toThrow("requires the running port and release");
    expect(resolveHostLaunch(pair, control, release)).toMatchObject({
      pair: true,
      databasePath: join(data, "host.sqlite"),
    });
    expect(
      resolveHostLaunch(stop, { ...control, RAC_FIELDWORK_REVISION: revision }, release),
    ).toMatchObject({
      validateRunning: true,
      databasePath: join(data, "host.sqlite"),
    });

    const heldRevision = "b".repeat(40);
    await writeFile(
      join(data, "host.json"),
      JSON.stringify({ port: 49318, revision: heldRevision }),
    );
    const rollback = [...stop, "--validate-stop"];
    const verifiedArtifact = { ...control, RAC_FIELDWORK_REVISION: revision };
    await mkdir(join(root, "supervisor"));
    const journal = join(root, "supervisor", "journal.json");
    const rollbackState = {
      current: { id: revision },
      pending: { id: heldRevision, phase: "rolling-back", failedPhase: "activating" },
    };
    await writeFile(journal, JSON.stringify({ ...rollbackState, pending: null }));
    expect(() => resolveHostLaunch(rollback, verifiedArtifact, release)).toThrow(
      "requires the running port and release",
    );
    await writeFile(journal, JSON.stringify(rollbackState));
    expect(resolveHostLaunch(rollback, verifiedArtifact, release)).toMatchObject({
      validateRunning: true,
      revision,
    });
    expect(() => resolveHostLaunch(rollback, verifiedArtifact, root)).toThrow(
      "bound installation, port and release",
    );
  } finally {
    await rm(scratch, { recursive: true });
  }
});
