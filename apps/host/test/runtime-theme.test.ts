import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readRuntimeAppearance } from "../src/runtime-theme.js";

const roots: string[] = [];
async function temporaryRoot() {
  const directory = await mkdtemp(join(tmpdir(), "fieldwork-theme-"));
  roots.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true });
});

it("returns only validated OpenCode appearance tokens and survives cyclic references", async () => {
  const root = await temporaryRoot();
  const config = join(root, "opencode");
  await mkdir(join(config, "themes"), { recursive: true });
  await writeFile(
    join(config, "cli.json"),
    JSON.stringify({
      theme: { name: "custom", mode: "light" },
      unrelated: "do not publish",
    }),
  );
  await writeFile(
    join(config, "themes", "custom.json"),
    JSON.stringify({
      base: {
        background: { base: "#abc", raised: { base: "$background.base" } },
        text: { base: "#202830", muted: "url(https://example.com/)" },
        syntax: { keyword: "$syntax.comment", comment: "$syntax.keyword" },
        note: "do not publish",
      },
      light: { border: { base: "#202222" } },
    }),
  );
  expect(await readRuntimeAppearance("opencode", { XDG_CONFIG_HOME: root })).toEqual({
    preferred: "light",
    light: {
      background: "#aabbcc",
      surface: "#aabbcc",
      codeBackground: "#aabbcc",
      text: "#202830",
      border: "#202222",
    },
    dark: {
      background: "#aabbcc",
      surface: "#aabbcc",
      codeBackground: "#aabbcc",
      text: "#202830",
      border: "#202222",
    },
  });
  await writeFile(join(config, "cli.json"), "{");
  expect(await readRuntimeAppearance("opencode", { XDG_CONFIG_HOME: root })).toBeUndefined();
});

it("uses only syntax scopes from a Codex TextMate theme", async () => {
  const root = await temporaryRoot();
  await mkdir(join(root, "themes"));
  await writeFile(join(root, "config.toml"), '[tui]\ntheme = "test"\n[other]\n');
  await writeFile(
    join(root, "themes", "test.tmTheme"),
    "<plist><dict><key>settings</key><array><dict><key>scope</key><string>keyword.control</string>" +
      "<key>settings</key><dict><key>foreground</key><string>#523ABC</string></dict></dict></array></dict></plist>",
  );
  expect(await readRuntimeAppearance("codex", { CODEX_HOME: root })).toEqual({
    light: { syntaxKeyword: "#523ABC" },
    dark: { syntaxKeyword: "#523ABC" },
  });
});

it("reads declared CLI motion settings and rejects unknown OpenCode spinner values", async () => {
  const root = await temporaryRoot();
  const directory = join(root, "opencode");
  await mkdir(directory);
  await writeFile(
    join(directory, "cli.json"),
    JSON.stringify({ animations: false, mini: { work_spinner: "block-shuttle", private: "omit" } }),
  );
  expect(await readRuntimeAppearance("opencode", { XDG_CONFIG_HOME: root })).toEqual({
    reducedMotion: true,
    workSpinner: "block-shuttle",
  });
  expect(
    await readRuntimeAppearance("opencode", {
      XDG_CONFIG_HOME: root,
      OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({
        animations: true,
        mini: { work_spinner: "invalid-spinner", private: "omit" },
      }),
    }),
  ).toBeUndefined();

  await writeFile(join(root, "config.toml"), "[tui]\nanimations = false # override\n");
  expect(await readRuntimeAppearance("codex", { CODEX_HOME: root })).toEqual({
    reducedMotion: true,
  });
});
