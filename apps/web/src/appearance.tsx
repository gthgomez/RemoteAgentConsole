import type { RuntimeSummary } from "@remote-agent-console/client-sdk";
import { type CSSProperties, useEffect, useState } from "react";
import {
  type ActivityMotionSettings,
  activityMotion,
  defaultActivityMotion,
  type MotionMode,
} from "./motion-profile";

type Scheme = "light" | "dark";
type ThemeMode = "cli" | "default" | "custom" | "unified";
export type ActivityDetail = "compact" | "balanced" | "detailed";
export type AppearanceSettings = {
  mode: ThemeMode;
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

const runtimes: Record<
  string,
  { name: string; mark: string; light: Partial<Palette>; dark: Partial<Palette> }
> = {
  codex: { name: "Codex", mark: "◌", light: {}, dark: {} },
  "command-code": {
    name: "Command Code",
    mark: ">_",
    light: {
      background: "#f7f6ef",
      surface: "#fffdf6",
      border: "#dcd8bf",
      accent: "#655000",
      codeBackground: "#efebd8",
      syntaxKeyword: "#795200",
    },
    dark: {
      background: "#171a15",
      surface: "#21251d",
      border: "#3c4432",
      accent: "#d7e48b",
      codeBackground: "#1b2017",
      syntaxKeyword: "#e9d792",
    },
  },
  opencode: {
    name: "OpenCode",
    mark: "◧",
    light: {
      background: "#f5f7f6",
      surface: "#fbfffd",
      border: "#cbded6",
      accent: "#176c5f",
      codeBackground: "#e8f2ed",
      syntaxKeyword: "#405ba5",
    },
    dark: {
      background: "#121c1b",
      surface: "#1a2928",
      border: "#354d4b",
      accent: "#8ce0ce",
      codeBackground: "#162322",
      syntaxKeyword: "#a8caff",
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

export function presentation(
  settings: AppearanceSettings,
  systemScheme: Scheme,
  runtime?: RuntimeSummary,
  runtimeId = runtime?.id,
) {
  const appearance = settings.mode === "cli" && runtime?.installed ? runtime.appearance : undefined;
  const scheme =
    settings.scheme === "system" ? (appearance?.preferred ?? systemScheme) : settings.scheme;
  const fallback = { ...base[scheme], ...(runtimeId ? runtimes[runtimeId]?.[scheme] : undefined) };
  const palette = settings.mode === "unified" ? { ...base[scheme] } : { ...fallback };
  if (settings.mode === "unified") {
    const accents: Record<string, string> = { "command-code": "#d6e29b", opencode: "#cfb8fc" };
    palette.accent =
      scheme === "dark" ? (accents[runtimeId ?? ""] ?? base.dark.accent) : fallback.accent;
  }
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
  return { scheme, style, motion: activityMotion(settings.motion, runtime, runtimeId) };
}

export function AppearancePanel({
  value,
  onChange,
  runtimes,
}: {
  value: AppearanceSettings;
  onChange(value: AppearanceSettings): void;
  runtimes: RuntimeSummary[];
}) {
  return (
    <>
      <details>
        <summary>Appearance</summary>
        <div className="settings-panel">
          <label>
            Session theme
            <select
              value={value.mode}
              onChange={(event) => onChange({ ...value, mode: event.target.value as ThemeMode })}
            >
              <option value="cli">Follow CLI</option>
              <option value="default">Runtime default</option>
              <option value="unified">Fieldwork unified</option>
              <option value="custom">Custom</option>
            </select>
          </label>
          <label>
            Color scheme
            <select
              value={value.scheme}
              onChange={(event) =>
                onChange({ ...value, scheme: event.target.value as AppearanceSettings["scheme"] })
              }
            >
              <option value="system">Automatic</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          {value.mode === "cli" && (
            <ul className="theme-sources">
              {runtimes.map((runtime) => (
                <li key={runtime.id}>
                  <strong>{runtime.displayName}</strong>
                  <span>
                    {runtime.installed && (runtime.appearance?.light || runtime.appearance?.dark)
                      ? "CLI colors available"
                      : runtime.installed && runtime.appearance?.preferred
                        ? "CLI color scheme"
                        : "Fieldwork runtime palette"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {value.mode === "custom" && (
            <div className="accent-inputs">
              {(["light", "dark"] as const).map((scheme) => (
                <label key={scheme}>
                  {scheme === "light" ? "Light accent" : "Dark accent"}
                  <input
                    type="color"
                    value={value.accents[scheme]}
                    onChange={(event) =>
                      onChange({
                        ...value,
                        accents: { ...value.accents, [scheme]: event.target.value },
                      })
                    }
                  />
                </label>
              ))}
              <p className="field-help">
                Fieldwork uses the runtime accent if the chosen color is hard to read.
              </p>
            </div>
          )}
        </div>
      </details>
      <details>
        <summary>Agent activity</summary>
        <div className="settings-panel">
          <label>
            Activity motion
            <select
              value={value.motion.mode}
              onChange={(event) =>
                onChange({
                  ...value,
                  motion: { ...value.motion, mode: event.target.value as MotionMode },
                })
              }
            >
              <option value="runtime">Runtime default</option>
              <option value="unified">Fieldwork unified</option>
              <option value="reduced">Reduced motion</option>
            </select>
          </label>
          <label>
            Tool activity detail
            <select
              value={value.detail}
              onChange={(event) =>
                onChange({ ...value, detail: event.currentTarget.value as ActivityDetail })
              }
            >
              <option value="compact">Compact</option>
              <option value="balanced">Balanced</option>
              <option value="detailed">Detailed</option>
            </select>
          </label>
          <div className="activity-preferences">
            <label>
              <input
                type="checkbox"
                checked={value.timestamps}
                onChange={(event) =>
                  onChange({ ...value, timestamps: event.currentTarget.checked })
                }
              />
              Show message timestamps
            </label>
            <label>
              <input
                type="checkbox"
                checked={value.toolDurations}
                onChange={(event) =>
                  onChange({ ...value, toolDurations: event.currentTarget.checked })
                }
              />
              Show tool durations
            </label>
            <label>
              <input
                type="checkbox"
                checked={value.motion.elapsed}
                onChange={(event) =>
                  onChange({ ...value, motion: { ...value.motion, elapsed: event.target.checked } })
                }
              />
              Show elapsed time
            </label>
            <label>
              <input
                type="checkbox"
                checked={value.motion.animatedTools}
                disabled={value.motion.mode === "reduced"}
                onChange={(event) =>
                  onChange({
                    ...value,
                    motion: { ...value.motion, animatedTools: event.target.checked },
                  })
                }
              />
              Animate active tool rows
            </label>
          </div>
        </div>
      </details>
      <details>
        <summary>Accessibility</summary>
        <div className="settings-panel">
          <p>
            Fieldwork follows your system’s reduced motion preference. Choose Reduced motion under
            Agent activity to turn off motion in Fieldwork.
          </p>
          <button type="button" className="secondary" onClick={() => onChange(defaults)}>
            Reset to recommended defaults
          </button>
        </div>
      </details>
    </>
  );
}
