import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type ModelCatalog, modelCatalogSchema } from "@remote-agent-console/contracts";
import type { Launch } from "./runtime-launch.js";

const exec = promisify(execFile);

export function advertisesModels(help: string) {
  return /^[ \t]+models[ \t]+List available models\s*$/m.test(help);
}

export function parseAccountModels(output: string) {
  const choices = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = /^([a-zA-Z0-9._/-]{1,256})\t([^\p{Cc}]{1,256})$/u.exec(line);
    if (!row?.[1] || !row[2]?.trim()) throw new Error("Unrecognized model row");
    let [, id, label] = row;
    if (!id || !label) throw new Error("Missing model identity");
    // The CLI lists an entry per effort. ACP represents effort separately.
    const suffix = /-(low|medium|high|xhigh)$/.exec(id);
    if (suffix && label.toLowerCase().endsWith(` (${suffix[1]})`)) {
      id = id.slice(0, -suffix[0].length);
      label = label.slice(0, -suffix[0].length - 2);
    }
    if (choices.has(id) && choices.get(id) !== label) throw new Error("Ambiguous label");
    choices.set(id, label);
  }
  return modelCatalogSchema.parse({
    source: "agy models",
    observedAt: new Date().toISOString(),
    choices: Array.from(choices, ([value, label]) => ({ value, label })),
  });
}

type CatalogRuntime = "antigravity" | "command-code" | "opencode";
export function parseNativeModels(id: CatalogRuntime, output: string) {
  if (id === "antigravity") return parseAccountModels(output);
  const rows = output.replace(/\r\n/g, "\n").trim().split("\n");
  const ids = new Set<string>();
  if (id === "opencode") {
    for (const line of rows) {
      if (!/^[\w.-]+\/[\w.:~/-]+$/.test(line) || ids.has(line))
        throw new Error("Invalid provider model ID");
      ids.add(line);
    }
  } else {
    const count = /^Available models\s+·\s+(\d+) models?$/.exec(rows.shift() ?? "")?.[1];
    const end = rows.findIndex((line) => line.startsWith("Pass the full id"));
    if (!count || end < 0) throw new Error("Unrecognized model listing");
    for (const line of rows.slice(0, end)) {
      if (!line || /^[A-Z][a-zA-Z0-9 ]*$/.test(line) || line === "xAI") continue;
      const value = /^([a-z0-9][\w.:~/-]*)\s+\S/.exec(line)?.[1];
      if (!value || ids.has(value)) throw new Error("Invalid model ID");
      ids.add(value);
    }
    if (ids.size !== Number(count)) throw new Error("Incomplete model listing");
  }
  return modelCatalogSchema.parse({
    source: id === "command-code" ? "Command Code --list-models" : "OpenCode models",
    observedAt: new Date().toISOString(),
    choices: [...ids].map((value) => ({ value, label: value })),
  });
}
export function createAccountCatalog(
  launch: Launch,
  env: NodeJS.ProcessEnv,
  id: CatalogRuntime = "antigravity",
) {
  const controller = new AbortController();
  let pending: Promise<ModelCatalog | null> | undefined;
  let retryAt = 0;
  let failures = 0;
  return {
    async close() {
      controller.abort();
      await pending;
    },
    read() {
      if (pending) return pending;
      if (controller.signal.aborted || Date.now() < retryAt) return Promise.resolve(null);
      // The CLI does not supply a stable account key. Never retain a successful catalog.
      const run = (...args: string[]) =>
        exec(launch.command, [...launch.args, ...args], {
          env,
          shell: false,
          windowsHide: true,
          timeout: 8000,
          maxBuffer: 512 * 1024,
          signal: controller.signal,
          killSignal: "SIGKILL",
        });
      pending = run("--help")
        .then(({ stdout, stderr }) => {
          const help = `${stdout}\n${stderr}`;
          if (id === "opencode") {
            if (!/^\s+models\s+List all available models\s*$/m.test(help))
              throw Error("Unsupported model listing");
            return run("models", "--help").then((result) => {
              if (!/^\s+--standalone\s+/m.test(result.stdout + result.stderr))
                throw Error("Standalone mode unavailable");
              return run("models", "--standalone");
            });
          }
          if (id === "command-code") {
            if (!/^\s+--list-models\s+List the models available for use\s*$/m.test(help))
              throw Error("Unsupported model listing");
            return run("--list-models");
          }
          if (!advertisesModels(stdout) && !advertisesModels(stderr)) {
            throw new Error("Model listing unsupported");
          }
          return run("models");
        })
        .then(({ stdout }) => {
          const result = parseNativeModels(id, stdout);
          failures = 0;
          return result;
        })
        .catch(() => {
          retryAt = Date.now() + 5000 * 2 ** Math.min(failures++, 5);
          return null;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
  };
}
