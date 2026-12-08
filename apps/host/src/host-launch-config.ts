import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const bindingName = "fieldwork-installation.json";

function canonical(path: string) {
  return existsSync(path)
    ? realpathSync.native(path)
    : join(
        existsSync(dirname(path)) ? realpathSync.native(dirname(path)) : dirname(path),
        basename(path),
      );
}

function samePath(first: string, second: string) {
  return relative(first, second) === "";
}

function matchesManagedBinding(
  directory: string,
  sourceRoot: string,
  port: number,
  revision: string | undefined,
  launchProvenance: { installRoot: string | undefined; statusPath: string | undefined } | undefined,
) {
  const binding = JSON.parse(readFileSync(join(directory, bindingName), "utf8")) as {
    schemaVersion?: number;
    data?: string;
    root?: string;
    productionPort?: number;
  };
  if (
    binding.schemaVersion !== 1 ||
    !isAbsolute(binding.data ?? "") ||
    !isAbsolute(binding.root ?? "") ||
    !revision ||
    !samePath(binding.data ?? "", directory) ||
    port !== binding.productionPort ||
    (launchProvenance !== undefined &&
      (!samePath(launchProvenance.installRoot ?? "", binding.root ?? "") ||
        !samePath(
          launchProvenance.statusPath ?? "",
          join(binding.root ?? "", "supervisor", "status.json"),
        ))) ||
    !samePath(sourceRoot, join(binding.root ?? "", "releases", revision))
  ) {
    throw new Error(
      "Managed Fieldwork data must be opened by its bound installation, port and release",
    );
  }
  return binding.root as string;
}

export function resolveHostLaunch(args: string[], env: NodeJS.ProcessEnv, sourceRoot: string) {
  const { values } = parseArgs({
    args,
    options: {
      "fieldwork-launch": { type: "boolean" },
      "validate-launch": { type: "boolean" },
      "validate-running": { type: "boolean" },
      "validate-stop": { type: "boolean" },
      pair: { type: "boolean" },
    },
  });
  const explicit = Boolean(values["fieldwork-launch"]);
  const pair = Boolean(values.pair);
  const control = env.RAC_CONTROL_DIRECTORY;
  const validateOnly = Boolean(values["validate-launch"]);
  const validateRunning = Boolean(values["validate-running"]);
  const validateStop = Boolean(values["validate-stop"]);
  const runningControl = pair || validateRunning;
  let revision = env.RAC_FIELDWORK_REVISION;
  const hold = env.RAC_FIELDWORK_ACTIVATION_HOLD;
  const updateStatusPath = env.RAC_FIELDWORK_UPDATE_STATUS_FILE;
  if (
    !explicit &&
    (control !== undefined ||
      revision !== undefined ||
      hold !== undefined ||
      updateStatusPath !== undefined)
  ) {
    throw new Error(
      "Inherited Fieldwork launch settings cannot start a host. Use the Fieldwork launcher or clear the managed environment",
    );
  }
  if (
    (validateOnly && (!explicit || pair)) ||
    (validateRunning && !validateOnly) ||
    (validateStop && !validateRunning)
  )
    throw new Error("Launch validation requires an explicit host launch");
  if (explicit && env.RAC_HOST_DATABASE_PATH !== undefined)
    throw new Error("An explicit Fieldwork launch cannot override its database path");
  if (explicit && !isAbsolute(control ?? ""))
    throw new Error("An explicit Fieldwork launch requires an absolute data directory");
  const directory = explicit && control ? canonical(resolve(control)) : undefined;
  const configuredDatabase = directory
    ? join(directory, "host.sqlite")
    : (env.RAC_HOST_DATABASE_PATH ??
      join(env.LOCALAPPDATA ?? homedir(), ".remote-agent-console", "host.sqlite"));
  const databasePath =
    configuredDatabase === ":memory:" ? configuredDatabase : canonical(resolve(configuredDatabase));
  const databaseDirectory = dirname(databasePath);
  if (directory && !samePath(directory, databaseDirectory))
    throw new Error("The Fieldwork database must belong to the selected data directory");
  const bound = databasePath !== ":memory:" && existsSync(join(databaseDirectory, bindingName));
  if (bound && !explicit)
    throw new Error("Managed Fieldwork data requires an explicit Fieldwork launch");
  const port = Number(env.RAC_HOST_PORT ?? (explicit ? "" : "4318"));
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("RAC_HOST_PORT must be an integer from 1 to 65535");
  let runningRevision: string | undefined;
  if (bound && runningControl) {
    const running = JSON.parse(readFileSync(join(databaseDirectory, "host.json"), "utf8")) as {
      port?: number;
      revision?: string;
    };
    if (running.port !== port || !/^[a-f0-9]{40}$/.test(running.revision ?? ""))
      throw new Error("Fieldwork control requires the running port and release");
    runningRevision = running.revision;
    revision ??= runningRevision;
    if (revision !== runningRevision && !validateStop)
      throw new Error("Fieldwork control requires the running port and release");
  }
  if (revision !== undefined && !/^[a-f0-9]{40}$/.test(revision))
    throw new Error("Invalid Fieldwork revision");
  if (hold !== undefined && (runningControl || hold !== "1" || !revision))
    throw new Error("Activation hold requires a versioned Fieldwork start");
  if (bound) {
    const installRoot = matchesManagedBinding(
      databaseDirectory,
      canonical(sourceRoot),
      port,
      revision,
      runningControl
        ? undefined
        : { installRoot: env.RAC_FIELDWORK_INSTALL_ROOT, statusPath: updateStatusPath },
    );
    if (validateStop && revision !== runningRevision) {
      // Installed supervisors roll back a held candidate using the prior release's launcher.
      const journal = JSON.parse(
        readFileSync(join(installRoot, "supervisor", "journal.json"), "utf8"),
      ) as {
        current?: { id?: string };
        pending?: { id?: string; phase?: string; failedPhase?: string };
      };
      if (
        journal.current?.id !== revision ||
        journal.pending?.id !== runningRevision ||
        journal.pending?.phase !== "rolling-back" ||
        journal.pending.failedPhase !== "activating"
      )
        throw new Error("Fieldwork control requires the running port and release");
    }
  } else if (updateStatusPath !== undefined) {
    throw new Error("Update status belongs to a bound Fieldwork installation");
  }
  if (revision) {
    const manifest = JSON.parse(readFileSync(join(sourceRoot, "release.json"), "utf8")) as {
      revision?: string;
    };
    if (manifest.revision !== revision)
      throw new Error("The Fieldwork launch revision does not match the staged package");
  }

  return {
    pair,
    validateOnly,
    validateRunning,
    databasePath,
    controlDirectory: directory,
    port,
    revision,
    activationHold: hold === "1",
    updateStatusPath,
  };
}
