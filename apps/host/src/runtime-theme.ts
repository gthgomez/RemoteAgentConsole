import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  openCodeSpinnerSchema,
  type RuntimeAppearance,
  type RuntimePalette,
} from "@remote-agent-console/contracts";

type RecordValue = Record<string, unknown>;
const safeName = /^[a-z\d][a-z\d._-]{0,64}$/i;
const maxBytes = 256 * 1024;
// OpenCode v2.4.4's terminal Night Owl palette. The upstream asset provides
// the same colors for both modes.
const nightOwl: RuntimePalette = {
  background: "#011627",
  surface: "#0b253a",
  border: "#5f7e97",
  text: "#d6deeb",
  muted: "#5f7e97",
  accent: "#c792ea",
  codeBackground: "#0b253a",
  syntaxKeyword: "#c792ea",
  syntaxString: "#ecc48d",
  syntaxComment: "#637777",
  diffAdded: "#c5e478",
  diffRemoved: "#ef5350",
};

function record(value: unknown): RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}

async function readLocal(path: string) {
  if (!isAbsolute(path)) return "";
  try {
    const file = await open(path, "r");
    try {
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await file.read(buffer);
      return bytesRead <= maxBytes ? buffer.toString("utf8", 0, bytesRead) : "";
    } finally {
      await file.close();
    }
  } catch {
    return "";
  }
}

async function readJson(path: string) {
  return jsonRecord(await readLocal(path));
}

function jsonRecord(text: string) {
  try {
    return record(JSON.parse(text));
  } catch {
    return {};
  }
}

function color(value: unknown) {
  if (typeof value !== "string") return;
  if (/^#[a-f0-9]{6}$/i.test(value)) return value;
  if (/^#[a-f0-9]{3}$/i.test(value)) {
    return `#${[...value.slice(1)].map((digit) => digit.repeat(2)).join("")}`;
  }
  return undefined;
}

function mode(value: unknown) {
  return value === "light" || value === "dark" ? value : undefined;
}

const openCodeKeys = {
  background: "background.base",
  surface: "background.raised.base",
  border: "border.base",
  text: "text.base",
  muted: "text.muted",
  accent: "text.action.primary.base",
  codeBackground: "background.raised.base",
  syntaxKeyword: "syntax.keyword",
  syntaxString: "syntax.string",
  syntaxComment: "syntax.comment",
  diffAdded: "diff.text.added",
  diffRemoved: "diff.text.removed",
} as const;

function at(value: unknown, path: string[]) {
  return path.reduce<unknown>((current, key) => {
    const fields = record(current);
    return Object.hasOwn(fields, key) ? fields[key] : undefined;
  }, value);
}

function openCodePalette(
  theme: RecordValue,
  selected: "light" | "dark",
): RuntimePalette | undefined {
  const variant = record(theme[selected]);
  if (!Object.keys(variant).length) return;
  function resolve(path: string, visited: readonly string[] = []): string | undefined {
    if (visited.includes(path) || visited.length >= 8 || !/^[a-z0-9.]+$/i.test(path)) return;
    const parts = path.split(".");
    const value = at(variant, parts) ?? at(theme.base, parts);
    const direct = color(value);
    if (direct) return direct;
    if (typeof value === "string" && value.startsWith("$"))
      return resolve(value.slice(1), [...visited, path]);
    if (parts[0] === "hue" && parts.length === 3) {
      const alias = at(variant, parts.slice(0, 2)) ?? at(theme.base, parts.slice(0, 2));
      if (typeof alias === "string" && /^\$hue\.[a-z]+$/i.test(alias)) {
        return resolve(`${alias.slice(1)}.${parts[2]}`, [...visited, path]);
      }
    }
    return undefined;
  }
  const entries = Object.entries(openCodeKeys).flatMap(([key, path]) => {
    const value = resolve(path);
    return value ? [[key, value]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export async function readRuntimeAppearance(
  id: string,
  env: NodeJS.ProcessEnv,
): Promise<RuntimeAppearance | undefined> {
  const home = homedir();
  if (id === "command-code") {
    const { theme, reducedMotion } = await readJson(join(home, ".commandcode", "config.json"));
    const preferred = mode(theme);
    return preferred || reducedMotion === true
      ? { ...(preferred && { preferred }), ...(reducedMotion === true && { reducedMotion }) }
      : undefined;
  }
  if (id === "opencode") {
    const directory = join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
    const config = await readJson(join(directory, "cli.json"));
    const inline = jsonRecord(env.OPENCODE_CLI_CONFIG_CONTENT ?? "");
    const appearance = { ...record(config.theme), ...record(inline.theme) };
    const mini = { ...record(config.mini), ...record(inline.mini) };
    const spinner = openCodeSpinnerSchema.safeParse(mini.work_spinner);
    const reducedMotion = (inline.animations ?? config.animations) === false;
    const preferred = mode(appearance.mode);
    const theme =
      typeof appearance.name === "string" && safeName.test(appearance.name)
        ? await readJson(join(directory, "themes", `${appearance.name}.json`))
        : {};
    const builtIn =
      appearance.name === "nightowl" && Object.keys(theme).length === 0 ? nightOwl : undefined;
    const light = openCodePalette(theme, "light") ?? builtIn;
    const dark = openCodePalette(theme, "dark") ?? builtIn;
    return light || dark || preferred || spinner.success || reducedMotion
      ? {
          ...(preferred ? { preferred } : {}),
          ...((light ?? dark) ? { light: light ?? dark } : {}),
          ...((dark ?? light) ? { dark: dark ?? light } : {}),
          ...(spinner.success && { workSpinner: spinner.data }),
          ...(reducedMotion && { reducedMotion }),
        }
      : undefined;
  }
  if (id === "codex") {
    const directory = env.CODEX_HOME || join(home, ".codex");
    const config = await readLocal(join(directory, "config.toml"));
    const section = /^\s*\[tui\][^\n]*\n([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m.exec(config)?.[1];
    const reducedMotion = /^\s*animations\s*=\s*false\s*(?:#.*)?$/m.test(section ?? "");
    const name = /^\s*theme\s*=\s*["']([a-z0-9._-]+)["']/im.exec(section ?? "")?.[1];
    const source =
      name && safeName.test(name)
        ? await readLocal(join(directory, "themes", `${name}.tmTheme`))
        : "";
    const syntax: RuntimePalette = {};
    const scopes =
      /<key>scope<\/key>\s*<string>([^<]+)<\/string>\s*<key>settings<\/key>\s*<dict>([\s\S]*?)<\/dict>/g;
    for (const match of source.matchAll(scopes)) {
      const scope = match[1] ?? "";
      const foreground = color(
        /<key>foreground<\/key>\s*<string>([^<]+)<\/string>/.exec(match[2] ?? "")?.[1],
      );
      if (!foreground) continue;
      if (/\bkeyword\b/.test(scope)) syntax.syntaxKeyword ??= foreground;
      if (/\bstring\b/.test(scope)) syntax.syntaxString ??= foreground;
      if (/\bcomment\b/.test(scope)) syntax.syntaxComment ??= foreground;
    }
    const hasSyntax = Object.keys(syntax).length > 0;
    return hasSyntax || reducedMotion
      ? {
          ...(hasSyntax && { light: syntax, dark: syntax }),
          ...(reducedMotion && { reducedMotion }),
        }
      : undefined;
  }
  return undefined;
}
