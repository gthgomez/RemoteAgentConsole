import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export type Launch = { command: string; args: string[] };

const windowsInstallations = {
  codex: {
    names: ["codex.exe"],
    npm: [
      [
        "@openai",
        "codex",
        "node_modules",
        "@openai",
        `codex-win32-${process.arch}`,
        "vendor",
        process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
      ],
      [
        "@openai",
        `codex-win32-${process.arch}`,
        "vendor",
        process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
      ],
    ],
  },
  "command-code": {
    names: ["command-code.exe", "cmdc.exe"],
    npm: [["command-code", "dist", "index.mjs"]],
  },
  opencode: {
    names: ["opencode.exe"],
    npm: [["@opencode", "cli", "bin", "opencode.exe"]],
  },
  antigravity: {
    names: ["agy.exe"],
    npm: [] as string[][],
  },
};

export function resolveRuntimeLaunch(
  id: keyof typeof windowsInstallations,
  env: NodeJS.ProcessEnv,
  explicit?: string,
): Launch | undefined {
  if (explicit !== undefined) return executable(explicit);
  if (process.platform !== "win32") return { command: id === "antigravity" ? "agy" : id, args: [] };
  const installation = windowsInstallations[id];
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1];
  const directories = [
    ...(id === "antigravity" && env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "agy", "bin")] : []),
    ...(path?.split(delimiter) ?? []),
    ...(env.APPDATA ? [join(env.APPDATA, "npm")] : []),
  ];
  for (const directory of new Set(directories.map((value) => value.replace(/^"|"$/g, "")))) {
    if (!isAbsolute(directory)) continue;
    for (const name of installation.names) {
      const launch = executable(join(directory, name));
      if (launch) return launch;
    }
    for (const parts of installation.npm) {
      const launch = executable(join(directory, "node_modules", ...parts));
      if (launch) return launch;
    }
  }
  return undefined;
}

function executable(path: string): Launch | undefined {
  if (!isAbsolute(path) || /\.(?:bat|cmd|ps1)$/i.test(path)) return;
  try {
    const canonical = realpathSync(path);
    if (!statSync(canonical).isFile()) return;
    if (/\.(?:mjs|cjs|js)$/i.test(canonical))
      return { command: process.execPath, args: [canonical] };
    if (process.platform === "win32" && !canonical.toLowerCase().endsWith(".exe")) return;
    return { command: canonical, args: [] };
  } catch {
    return;
  }
}

export function queryRuntime(launch: Launch | undefined, args: string[], env: NodeJS.ProcessEnv) {
  if (!launch) return undefined;
  const result = spawnSync(launch.command, [...launch.args, ...args], {
    encoding: "utf8",
    env,
    shell: false,
    windowsHide: true,
    timeout: 12_000,
    maxBuffer: 8192,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return result.status === 0 ? result.stdout.trim() || result.stderr.trim() : undefined;
}
