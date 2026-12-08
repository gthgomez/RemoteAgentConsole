import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const threadIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const probe = fileURLToPath(new URL("./codex-thread-locks.ps1", import.meta.url));

export async function lockedCodexThreads(
  codexHome: string | undefined,
  threadIds: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<ReadonlySet<string>> {
  const programFiles = env.ProgramFiles;
  if (
    process.platform !== "win32" ||
    !programFiles ||
    !isAbsolute(programFiles) ||
    typeof codexHome !== "string" ||
    !isAbsolute(codexHome)
  )
    return new Set();

  const ids = new Set(threadIds.filter((id) => threadIdPattern.test(id)).slice(0, 50));
  if (ids.size === 0) return new Set();
  const powershell = join(programFiles, "PowerShell", "7", "pwsh.exe");
  try {
    const { stdout } = await run(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        probe,
        "-CodexHome",
        codexHome,
        "-ThreadIds",
        [...ids].join(","),
      ],
      { env, timeout: 5_000, maxBuffer: 8_192, windowsHide: true, shell: false },
    );
    const locked: unknown = JSON.parse(stdout);
    if (Array.isArray(locked)) {
      return new Set(locked.filter((id): id is string => typeof id === "string" && ids.has(id)));
    }
  } catch {
    // The resume RPC still reports a conflict if the optional discovery probe is unavailable.
  }
  return new Set();
}
