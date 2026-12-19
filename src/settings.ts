import { createSettingsProvider, type PluginContext, type SettingsIssue, type SettingsPatch } from "@windline/sdk";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config, Source } from "./types.js";

type Overrides = Partial<Omit<Config, "sources">>;
const limits = { timeoutMs: 300_000, idleTimeoutMs: 86_400_000 };

export async function openSettings(context: PluginContext) {
  // Core validates the source map against windline.json. Keep destinations and
  // credential selectors together under the operator's control.
  const config = context.config as Partial<Config>;
  const sources = config.sources ?? { local: { type: "local" } };
  const names = Object.keys(sources).sort();
  const startup: Config = {
    sources,
    defaultSource: config.defaultSource ?? (names.includes("local") ? "local" : names[0]),
    screenshotQuality: config.screenshotQuality ?? 100,
    timeoutMs: config.timeoutMs ?? 60_000,
    idleTimeoutMs: config.idleTimeoutMs ?? 600_000,
  };
  if (!names.includes(startup.defaultSource)) throw new Error("Unknown computer defaultSource.");

  function validate(patch: SettingsPatch): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    for (const [inputId, value] of Object.entries(patch)) {
      if (inputId === "defaultSource") {
        if (value !== undefined && (typeof value !== "string" || !names.includes(value)))
          issues.push({ inputId, message: "Choose a configured source." });
      } else if (inputId === "screenshotQuality") {
        if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100))
          issues.push({ inputId, message: "Enter a quality from 1 to 100." });
      } else if (inputId === "timeoutMs" || inputId === "idleTimeoutMs") {
        if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 1000 || value > limits[inputId]))
          issues.push({ inputId, message: `Enter a duration from 1000 to ${limits[inputId]} milliseconds.` });
      } else issues.push({ inputId, message: "Unknown setting." });
    }
    return issues;
  }

  const file = join(context.dataDir, "settings.json");
  let values: Overrides = {};
  try {
    values = JSON.parse(await readFile(file, "utf8"));
    if (!values || typeof values !== "object" || Array.isArray(values) || validate(values).length)
      throw new Error("Invalid saved computer settings. Check settings.json against the configured sources.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const live = { kind: "input", mode: "live" } as const;
  const override = (key: keyof Overrides) => values[key] === undefined ? {} : { value: values[key] };
  const settings = createSettingsProvider(context, {
    title: "Windline Computer",
    items: () => [
      {
        ...live, id: "defaultSource", label: "Default source", type: "select",
        description: "Used by start when no source is specified. Existing connections stay on their original source.",
        options: names.map(value => ({ value, label: `${value} (${sources[value].type})` })),
        default: startup.defaultSource, ...override("defaultSource"),
      },
      {
        ...live, id: "screenshotQuality", label: "Screenshot quality", type: "number",
        description: "100 keeps lossless PNG. Lower values send JPEG at the same dimensions.",
        min: 1, max: 100, step: 1, default: startup.screenshotQuality, ...override("screenshotQuality"),
      },
      ...(["timeoutMs", "idleTimeoutMs"] as const).map(id => ({
        ...live, id, type: "duration" as const, label: id === "timeoutMs" ? "Tool timeout" : "Disconnect after inactivity",
        default: startup[id], minMs: 1000, maxMs: limits[id], ...override(id),
      })),
    ],
    validate,
    async commit(patch) {
      const next = { ...values, ...patch };
      for (const key of Object.keys(next) as (keyof Overrides)[]) if (next[key] === undefined) delete next[key];
      const temp = file + "." + crypto.randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
      values = next;
      await context.emit("tools@1", "ToolsChanged", {
        provider: context.name, reason: "updated", added: [], removed: [],
      }, undefined, { editableFields: [] }).catch(() => {});
    },
  });
  return { ...settings, current: (): Config => ({ ...startup, ...values }) };
}

export async function passwordFor(context: PluginContext, source: Source): Promise<string | undefined> {
  if (source.type === "local") return;
  let password: unknown;
  if (source.passwordSecret) {
    const providers = context.scopes.providers("secret@1");
    const ref = /^secret:([^:]+)(?::([^:]+))?$/.exec(source.passwordSecret);
    const provider = ref?.[2] ?? (providers.length === 1 ? providers[0] : undefined);
    if (!provider || !providers.includes(provider)) throw new Error("Secret provider unavailable.");
    const result = await context.scopes.call("secret@1", provider, "get", { id: ref?.[1] ?? source.passwordSecret });
    password = (result as { value?: unknown }).value;
  } else if (source.passwordEnv) password = process.env[source.passwordEnv];
  else return;
  if (typeof password !== "string" || !password || /[\r\n\0]/.test(password)) throw new Error("Invalid password.");
  return password;
}
