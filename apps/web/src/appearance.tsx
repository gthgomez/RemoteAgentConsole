import type { RuntimeSummary } from "@remote-agent-console/client-sdk";
import { type CSSProperties, useEffect, useState } from "react";
import {
  type ActivityMotionSettings,
  activityMotion,
  defaultActivityMotion,
} from "./motion-profile";

type Scheme = "light" | "dark";
type ThemeMode = "cli" | "default" | "custom" | "unified";
export type ActivityDetail = "compact" | "balanced" | "detailed";
export type AppearanceSettings = {
  mode: ThemeMode;
  harnessAppearance: boolean;
  scheme: Scheme | "system";
  accents: Record<Scheme, string>;
  motion: ActivityMotionSettings;
  detail: ActivityDetail;
  timestamps: boolean;
  toolDurations: boolean;
};

type Palette = {
  background: string;
  surface: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  codeBackground: string;
  syntaxKeyword: string;
  syntaxString: string;
  syntaxComment: string;
  diffAdded: string;
  diffRemoved: string;
};

const base: Record<Scheme, Palette> = {
  light: {
    background: "#f5f7f9",
    surface: "#ffffff",
    border: "#d3dbe3",
    text: "#18212c",
    muted: "#505e6d",
    accent: "#245db3",
    codeBackground: "#edf1f5",
    syntaxKeyword: "#6940a0",
    syntaxString: "#216741",
    syntaxComment: "#536274",
    diffAdded: "#236442",
    diffRemoved: "#993337",
  },
  dark: {
    background: "#111418",
    surface: "#191e24",
    border: "#303640",
    text: "#eff2f6",
    muted: "#a6b0bd",
    accent: "#a9c3ff",
    codeBackground: "#151c25",
    syntaxKeyword: "#d4b3ff",
    syntaxString: "#9ce3ad",
    syntaxComment: "#aab8ca",
    diffAdded: "#9ce3ad",
    diffRemoved: "#ffa7a7",
  },
};

const platform = {
  light: {
    background: "#f4f8ff",
    surface: "#ffffff",
    elevated: "#e7f0fc",
    border: "#a4b9d1",
    text: "#102344",
    secondary: "#354f70",
    muted: "#4c6582",
    accent: "#0754b8",
    ok: "#086a4b",
    warning: "#885500",
    danger: "#b3233a",
  },
  dark: {
    background: "#07132c",
    surface: "#0e2041",
    elevated: "#162d51",
    border: "#304c73",
    text: "#f4f8ff",
    secondary: "#b5c7e0",
    muted: "#93accc",
    accent: "#65d9ff",
    ok: "#68dcab",
    warning: "#f8c56d",
    danger: "#ff9a9f",
  },
} as const;

const runtimes: Record<
  string,
  { name: string; mark: string; light: Partial<Palette>; dark: Partial<Palette> }
> = {
  codex: {
    name: "Codex",
    mark: "◌",
    light: { background: "#f6f7fa", surface: "#ffffff", border: "#d7daf0", accent: "#4734bb" },
    dark: { background: "#121327", surface: "#1a1c36", border: "#37385d", accent: "#bba5f9" },
  },
  "command-code": {
    name: "Command Code",
    mark: ">_",
    light: {
      background: "#f7f3fd",
      surface: "#fdfaff",
      border: "#ded3f0",
      accent: "#6033a4",
      codeBackground: "#f0e9fa",
      syntaxKeyword: "#632ba3",
    },
    dark: {
      background: "#171229",
      surface: "#211a36",
      border: "#44335b",
      accent: "#c7b8f5",
      codeBackground: "#201834",
      syntaxKeyword: "#c7b8f5",
    },
  },
  opencode: {
    name: "OpenCode",
    mark: "◧",
    light: {
      background: "#f4f4f5",
      surface: "#fcfcfc",
      border: "#d8d8db",
      accent: "#414147",
      codeBackground: "#ececef",
      syntaxKeyword: "#4c4e64",
    },
    dark: {
      background: "#171719",
      surface: "#222225",
      border: "#3d3d43",
      accent: "#e4e4e8",
      codeBackground: "#1c1c1f",
      syntaxKeyword: "#c4c4d1",
    },
  },
  antigravity: {
    name: "Antigravity",
    mark: "✦",
    light: {
      background: "#f2f6ff",
      surface: "#fbfdff",
      border: "#d1dcef",
      accent: "#355994",
      codeBackground: "#e8eef9",
      syntaxKeyword: "#38569b",
    },
    dark: {
      background: "#0a0b12",
      surface: "#101a32",
      border: "#2b3d65",
      accent: "#a8c7fa",
      codeBackground: "#0d1837",
      syntaxKeyword: "#b7c9fa",
    },
  },
};

const keys: Record<keyof Palette, string> = {
  background: "--background",
  surface: "--surface",
  border: "--border",
  text: "--text",
  muted: "--muted",
  accent: "--accent",
  codeBackground: "--code-background",
  syntaxKeyword: "--syntax-keyword",
  syntaxString: "--syntax-string",
  syntaxComment: "--syntax-comment",
  diffAdded: "--diff-added",
  diffRemoved: "--diff-removed",
};

const settingsKey = "rac-appearance";
const defaults: AppearanceSettings = {
  mode: "cli",
  harnessAppearance: true,
  scheme: "system",
  accents: { light: base.light.accent, dark: base.dark.accent },
  motion: defaultActivityMotion,
  detail: "balanced",
  timestamps: true,
  toolDurations: true,
};

function isColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

export function readAppearance(): AppearanceSettings {
  try {
    const value = JSON.parse(localStorage.getItem(settingsKey) ?? "null");
    if (!value) return defaults;
    return {
      harnessAppearance: value.harnessAppearance !== false,
      mode:
        value.mode === "default" || value.mode === "custom" || value.mode === "unified"
          ? value.mode
          : "cli",
      detail:
        value.detail === "compact" || value.detail === "detailed" ? value.detail : defaults.detail,
      timestamps: typeof value.timestamps === "boolean" ? value.timestamps : defaults.timestamps,
      toolDurations:
        typeof value.toolDurations === "boolean" ? value.toolDurations : defaults.toolDurations,
      scheme: value.scheme === "light" || value.scheme === "dark" ? value.scheme : "system",
      accents: {
        light: isColor(value.accents?.light) ? value.accents.light : defaults.accents.light,
        dark: isColor(value.accents?.dark) ? value.accents.dark : defaults.accents.dark,
      },
      motion: {
        mode:
          value.motion?.mode === "unified" || value.motion?.mode === "reduced"
            ? value.motion.mode
            : "runtime",
        elapsed:
          typeof value.motion?.elapsed === "boolean"
            ? value.motion.elapsed
            : defaults.motion.elapsed,
        animatedTools:
          typeof value.motion?.animatedTools === "boolean"
            ? value.motion.animatedTools
            : defaults.motion.animatedTools,
      },
    };
  } catch {
    return defaults;
  }
}

function saveAppearance(value: AppearanceSettings) {
  try {
    localStorage.setItem(settingsKey, JSON.stringify({ version: 1, ...value }));
  } catch {
    // The settings still apply for this visit when storage is unavailable.
  }
}

export function useAppearance() {
  const [settings, setSettings] = useState(readAppearance);
  const [systemScheme, setSystemScheme] = useState<Scheme>(() =>
    matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
  );
  useEffect(() => {
    const query = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setSystemScheme(query.matches ? "dark" : "light");
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return {
    settings,
    systemScheme,
    setSettings(value: AppearanceSettings) {
      setSettings(value);
      saveAppearance(value);
    },
  };
}

function luminance(color: string) {
  const channels = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(color.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrast(a: string, b: string) {
  const x = luminance(a) + 0.05;
  const y = luminance(b) + 0.05;
  return Math.max(x, y) / Math.min(x, y);
}

function legibleColor(candidates: string[], backgrounds: string[]) {
  return candidates.find((color) => backgrounds.every((bg) => contrast(color, bg) >= 4.5));
}

export function runtimeMark(id: string) {
  return runtimes[id]?.mark ?? "↗";
}

export function runtimeName(id: string, summary?: RuntimeSummary) {
  return summary?.displayName ?? runtimes[id]?.name ?? id;
}

type PlatformPresentation = {
  "data-theme-scope": "platform";
  "data-scheme": Scheme;
  style: CSSProperties & {
    "--background": string;
    [property: `--${string}`]: string;
  };
};

export function platformPresentation(
  settings: AppearanceSettings,
  systemScheme: Scheme,
): PlatformPresentation {
  const scheme = settings.scheme === "system" ? systemScheme : settings.scheme;
  const colors = platform[scheme];
  const accent =
    settings.mode === "custom"
      ? (legibleColor(
          [settings.accents[scheme]],
          [colors.background, colors.surface, colors.elevated],
        ) ?? colors.accent)
      : colors.accent;
  return {
    "data-theme-scope": "platform",
    "data-scheme": scheme,
    style: {
      ...presentation(settings, scheme).style,
      "--background": colors.background,
      "--surface": colors.surface,
      "--elevated": colors.elevated,
      "--navigation": colors.background,
      "--border": colors.border,
      "--text": colors.text,
      "--secondary-text": colors.secondary,
      "--muted": colors.muted,
      "--accent": accent,
      "--on-accent": contrast("#ffffff", accent) >= 4.5 ? "#ffffff" : "#101418",
      "--action": "#175cd3",
      "--on-action": "#ffffff",
      "--ok": colors.ok,
      "--warning": colors.warning,
      "--danger": colors.danger,
    },
  };
}

export function runtimeAccent(scheme: Scheme, runtime?: RuntimeSummary, id = runtime?.id) {
  const colors = platform[scheme];
  const native = presentation({ ...defaults, scheme }, scheme, runtime, id).style["--accent"];
  const fallback = id && Object.hasOwn(runtimes, id) ? runtimes[id]?.[scheme].accent : undefined;
  return legibleColor(
    [native ?? colors.accent, fallback ?? colors.accent, colors.accent],
    [colors.background, colors.surface],
  );
}

export function presentation(
  settings: AppearanceSettings,
  systemScheme: Scheme,
  runtime?: RuntimeSummary,
  runtimeId = runtime?.id,
) {
  const identity =
    settings.harnessAppearance && settings.mode !== "unified" ? runtimeId : undefined;
  const appearance =
    identity && settings.mode === "cli" && runtime?.installed ? runtime.appearance : undefined;
  const scheme =
    settings.scheme === "system" ? (appearance?.preferred ?? systemScheme) : settings.scheme;
  const fallback = { ...base[scheme], ...(identity ? runtimes[identity]?.[scheme] : undefined) };
  const palette = { ...fallback };
  const supplied = appearance?.[scheme];

  if (supplied) {
    for (const key of Object.keys(keys) as (keyof Palette)[]) {
      const color = supplied[key];
      if (isColor(color)) palette[key] = color;
    }
    const neutral = scheme === "dark" ? ["#ffffff", "#111111"] : ["#111111", "#ffffff"];
    const text = legibleColor(
      [palette.text, fallback.text, ...neutral],
      [palette.background, palette.surface],
    );
    if (!text) palette.surface = palette.background;
    const backgrounds = [palette.background, palette.surface];
    palette.text =
      text ?? legibleColor([palette.text, fallback.text, ...neutral], backgrounds) ?? fallback.text;
    palette.muted = legibleColor([palette.muted, fallback.muted], backgrounds) ?? palette.text;
    palette.accent = legibleColor([palette.accent, fallback.accent], backgrounds) ?? palette.text;
    if (contrast(palette.text, palette.codeBackground) < 4.5) {
      palette.codeBackground = palette.surface;
    }
    for (const key of [
      "syntaxKeyword",
      "syntaxString",
      "syntaxComment",
      "diffAdded",
      "diffRemoved",
    ] as const) {
      palette[key] =
        legibleColor([palette[key], fallback[key]], [palette.codeBackground]) ?? palette.text;
    }
  }

  if (settings.mode === "custom") {
    palette.accent =
      legibleColor([settings.accents[scheme]], [palette.background, palette.surface]) ??
      fallback.accent;
  }
  const style = { colorScheme: scheme } as CSSProperties & Record<string, string>;
  for (const key of Object.keys(keys) as (keyof Palette)[]) style[keys[key]] = palette[key];
  style["--navigation"] =
    scheme === "dark" && palette.background === "#111418"
      ? "#101318"
      : `color-mix(in srgb, ${palette.background}, ${scheme === "dark" ? "black" : "white"} 16%)`;
  const surfaces = [palette.background, palette.surface];
  style["--ok"] = legibleColor(["#24664b", "#a0e5be"], surfaces) ?? palette.text;
  style["--warning"] = legibleColor(["#754b0e", "#ffda96"], surfaces) ?? palette.text;
  style["--danger"] = legibleColor(["#a33935", "#ffb6a8"], surfaces) ?? palette.text;
  style["--on-accent"] = contrast("#ffffff", palette.accent) >= 4.5 ? "#ffffff" : "#101418";
  style["--action"] = palette.accent;
  style["--on-action"] = style["--on-accent"];
  style["--elevated"] = palette.surface;
  style["--secondary-text"] = palette.muted;
  return {
    scheme,
    style,
    identity,
    motion: activityMotion(settings.motion, runtime, identity ?? ""),
  };
}

export function AppearancePanel({
  value,
  onChange,
}: {
  value: AppearanceSettings;
  onChange(value: AppearanceSettings): void;
}) {
  return (
    <div className="qp-display-preferences">
      <label>
        Color scheme
        <select
          value={value.scheme}
          onChange={(event) =>
            onChange({
              ...value,
              scheme: event.currentTarget.value as AppearanceSettings["scheme"],
            })
          }
        >
          <option value="system">Automatic</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
      <label className="qp-motion-preference">
        <input
          type="checkbox"
          checked={value.harnessAppearance}
          onChange={(event) =>
            onChange({ ...value, harnessAppearance: event.currentTarget.checked })
          }
        />
        Harness appearance
      </label>
      <label className="qp-motion-preference">
        <input
          type="checkbox"
          checked={value.motion.mode === "reduced"}
          onChange={(event) =>
            onChange({
              ...value,
              motion: {
                ...value.motion,
                mode: event.currentTarget.checked ? "reduced" : "runtime",
              },
            })
          }
        />
        Reduce motion
      </label>
      <button type="button" className="text-button" onClick={() => onChange(defaults)}>
        Reset appearance
      </button>
    </div>
  );
}
