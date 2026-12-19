import { createHash } from "node:crypto";
import { destination, isLink, removeSecret, stageSecret, type SecretLink } from "./secrets.js";
import { createSettingsProvider, validateSettingValue, type PluginContext, type SettingInput, type SettingsItem, type SettingsPatch } from "@windline/sdk";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { toolNames } from "./catalog.js";
import type { Desktops } from "./desktops.js";
import type { Config, Source } from "./types.js";

type Overrides = Partial<Omit<Config, "sources">> & {
  [key: `credential.${string}`]: (SecretLink & { binding: string }) | undefined;
  [key: `enabled.${string}`]: boolean | undefined;
  [key: `resolution.${string}`]: { width: number; height: number } | undefined;
};
const limits = { timeoutMs: 300_000, idleTimeoutMs: 86_400_000 };

export async function openSettings(context: PluginContext, desktops: Desktops) {
  // Core validates the source map against windline.json. Keep destinations and
  // credential selectors together under the operator's control.
  const config = context.config as Partial<Config> & { providers?: Config["sources"]; defaultProvider?: string };
  const implicitLocal = !config.sources && !config.providers;
  const defaultName = config.defaultProvider ?? config.defaultSource;
  const configured = config.providers ?? config.sources ?? { local: { type: "local" } };
  const sources: Config["sources"] = {};
  for (const [name, source] of Object.entries(configured)) {
    // Normalize the manifest's provider names to the existing connection types.
    sources[name] = source.type === "virtual-desktop" ? source :
      { ...source, type: source.type.replace(/-desktop$/, "") } as Source;
  }
  const names = Object.keys(sources).sort();
  const startup: Config = {
    sources,
    defaultSource: implicitLocal && defaultName === "local-desktop" ? "local" :
      defaultName ?? (names.includes("local") ? "local" : names[0]),
    screenshotQuality: config.screenshotQuality ?? 100,
    timeoutMs: config.timeoutMs ?? 60_000,
    idleTimeoutMs: config.idleTimeoutMs ?? 600_000,
  };
  if (!names.includes(startup.defaultSource)) throw new Error("Unknown computer defaultSource.");

  const live = { kind: "input", mode: "live" } as const;
  const inputs: SettingInput[] = [
    {
      ...live, id: "defaultSource", label: "Default provider", type: "select",
      description: "When the default is disabled, start requires an explicit provider.",
      options: names.map(value => ({ value, label: `${value} (${sources[value].type})` })),
      default: startup.defaultSource,
    },
    {
      ...live, id: "screenshotQuality", label: "Screenshot quality", type: "number",
      description: "100 keeps lossless PNG. Lower values send JPEG at the same dimensions.",
      min: 1, max: 100, step: 1, default: startup.screenshotQuality,
    },
    ...(["timeoutMs", "idleTimeoutMs"] as const).map(id => ({
      ...live, id, type: "duration" as const, label: id === "timeoutMs" ? "Tool timeout" : "Disconnect after inactivity",
      default: startup[id], minMs: 1000, maxMs: limits[id],
    })),
  ];
  // A saved password must never follow a provider name to a new destination.
  const bindings = new Map<string, string>();
  const sourceInputs = new Map<string, SettingInput[]>();
  for (const name of names) {
    const source = sources[name];
    const controls: SettingInput[] = [{
      ...live, id: `enabled.${name}`, label: "Enable provider", type: "boolean", default: true,
      description: "Turning this off disconnects sessions and destroys virtual desktops on this provider.",
    }];
    if ((source.type === "rdp" || source.type === "vnc") && !source.passwordSecret) {
      bindings.set(name, createHash("sha256").update(JSON.stringify([
        source.type, source.host, source.port, source.username, source.type === "rdp" && source.domain,
      ])).digest("hex"));
      controls.push({
        ...live, id: `password.${name}`, label: "Password", type: "secret", isSet: false,
        description: "Save in Windline secrets for future connections. Clear to restore the configured source.",
      });
    }
    if (source.type === "rdp") {
      controls.push({
        kind: "input", mode: "configured", id: `resolution.${name}`, type: "object", label: "RDP resolution",
        description: "Save to apply on the next connection. Stop and start an existing session to resize it.",
        fields: [
          { id: "width", label: "Width", type: "number", min: 640, max: 4096, step: 1, unit: "px", required: true },
          { id: "height", label: "Height", type: "number", min: 480, max: 2160, step: 1, unit: "px", required: true },
        ],
        default: { width: source.width ?? 1280, height: source.height ?? 800 },
      });
    }
    sourceInputs.set(name, controls);
  }

  const fields = new Map([...inputs, ...Array.from(sourceInputs.values()).flat()].map(input => [input.id, input]));
  function validate(patch: SettingsPatch) {
    return Object.entries(patch).flatMap(([inputId, value]) => {
      if (inputId.startsWith("credential.")) {
        return isLink(value) && typeof (value as { binding?: unknown }).binding === "string"
          ? [] : [{ inputId, message: "Invalid saved credential reference." }];
      }
      const spec = fields.get(inputId);
      if (spec?.type === "secret") {
        return value === undefined || (typeof value === "string" && value && !/[\r\n\0]/.test(value))
          ? [] : [{ inputId, message: "Enter a single-line password." }];
      }
      return !spec || (value !== undefined && validateSettingValue(spec, value))
        ? [{ inputId, message: "Invalid computer setting." }] : [];
    });
  }

  const file = join(context.dataDir, "settings.json");
  let values: Overrides = {};
  try {
    values = JSON.parse(await readFile(file, "utf8"));
    if (!values || typeof values !== "object" || Array.isArray(values))
      throw new Error("Invalid saved computer settings.");
    if (implicitLocal && values["enabled.local-desktop"] !== undefined)
      values["enabled.local"] = values["enabled.local-desktop"];
    // A source can be removed or change type between restarts.
    for (const id of Object.keys(values) as (keyof Overrides)[]) {
      if (!fields.has(id) && /^(enabled|resolution)\./.test(id)) delete values[id];
    }
    if (implicitLocal && values.defaultSource === "local-desktop") values.defaultSource = "local";
    if (Object.keys(values).some(id => id.startsWith("password.")) || validate(values).length) throw new Error("Invalid saved computer settings. Check settings.json against the configured sources.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  function effective(): Config {
    const enabled: Config["sources"] = {};
    for (const name of names) {
      if (values[`enabled.${name}`] === false) continue;
      let source = sources[name];
      const ref = values[`credential.${name}`];
      if (ref && ref.binding === bindings.get(name) && (source.type === "rdp" || source.type === "vnc")) {
        source = { ...source, passwordEnv: undefined, passwordSecret: `secret:${ref.id}:${ref.provider}` };
      }
      const size = values[`resolution.${name}`];
      enabled[name] = source.type === "rdp" && size ? { ...source, width: size.width, height: size.height } : source;
    }
    return {
      sources: enabled,
      implicitLocal,
      defaultSource: values.defaultSource ?? startup.defaultSource,
      screenshotQuality: values.screenshotQuality ?? startup.screenshotQuality,
      timeoutMs: values.timeoutMs ?? startup.timeoutMs,
      idleTimeoutMs: values.idleTimeoutMs ?? startup.idleTimeoutMs,
    };
  }

  let configNow = effective();
  const checks = new Map<string, { ok: boolean; text: string }>();
  function withValue(input: SettingInput): SettingInput {
    if (input.id === "defaultSource" && input.type === "select") {
      input = { ...input, options: input.options.map(option => Object.hasOwn(configNow.sources, option.value)
        ? option : { ...option, disabled: true, disabledReason: "Enable this source first." }) };
    }
    const value = values[input.id as keyof Overrides];
    return value === undefined || input.type === "secret" ? input : { ...input, value };
  }
  function sourceGroup(name: string): SettingsItem {
    const source = sources[name];
    const result = checks.get(name);
    const ref = values[`credential.${name}`];
    const items: SettingsItem[] = sourceInputs.get(name)!
      .filter(input => input.type !== "secret" || ref || context.scopes?.providers("secret@1").length)
      .map(input => input.type === "secret" ? { ...input, isSet: !!ref && ref.binding === bindings.get(name) } : withValue(input));
    items.push({
      kind: "action", id: `test-${name}`, label: "Test connection",
      description: "Use the saved settings to connect briefly without capturing the screen or sending input.",
      confirmation: { title: `Connect to ${name}?`, description: "A remote login may interrupt a desktop session outside Windline." },
      ...(!Object.hasOwn(configNow.sources, name) ? { disabled: true, disabledReason: "Enable the source before testing it." } : {}),
    });
    if (result) items.push({
      kind: "display", id: `status.${name}`, type: "status", label: "Last connection test",
      tone: result.ok ? "success" : "warning", text: result.text,
    });
    return {
      kind: "group", id: `source.${name}`, label: `${name} (${source.type === "local" ? "Local desktop" : source.type.toUpperCase()})`,
      items,
    };
  }

  const settings = createSettingsProvider(context, {
    title: "Windline Computer",
    items: () => [...inputs.map(withValue), ...names.map(sourceGroup)],
    validate,
    async action(id) {
      const name = names.find(name => id === `test-${name}`);
      if (!name || !Object.hasOwn(configNow.sources, name)) throw new Error("Unknown or disabled computer source.");
      checks.set(name, await desktops.testConnection(name, configNow));
    },
    async commit(patch) {
      const next = { ...values };
      let old: SecretLink | undefined;
      let staged: SecretLink | undefined;
      for (const [id, value] of Object.entries(patch)) {
        if (!id.startsWith("password.")) {
          Object.assign(next, { [id]: value });
          continue;
        }
        const name = id.slice("password.".length);
        const binding = bindings.get(name);
        if (!binding || Object.keys(patch).length !== 1) throw new Error("Invalid password change.");
        old = values[`credential.${name}`];
        const provider = destination(context, old, true)!;
        if (typeof value === "string") {
          staged = await stageSecret(context, provider, "desktop-" + name, value);
          next[`credential.${name}`] = { ...staged, binding };
        } else delete next[`credential.${name}`];
      }
      for (const key of Object.keys(next) as (keyof Overrides)[]) if (next[key] === undefined) delete next[key];
      const temp = file + "." + crypto.randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } catch (error) {
        if (staged) await removeSecret(context, staged).catch(() => {});
        throw error;
      } finally {
        await unlink(temp).catch(() => {});
      }
      values = next;
      if (old) await removeSecret(context, old).catch(() => context.log("Previous desktop credential needs manual cleanup."));
      const previous = configNow;
      configNow = effective();
      for (const name of names) {
        if (Object.hasOwn(patch, `password.${name}`) || Object.hasOwn(patch, `resolution.${name}`) || Object.hasOwn(patch, `enabled.${name}`)) checks.delete(name);
      }
      await desktops.disconnectDisabled(configNow);
      const before = new Set(toolNames(previous));
      const after = new Set(toolNames(configNow));
      const added = [...after.keys()].filter(name => !before.has(name));
      const removed = [...before.keys()].filter(name => !after.has(name));
      await context.emit("tools@1", "ToolsChanged", {
        provider: context.name, reason: added.length ? "added" : removed.length ? "removed" : "updated",
        added, removed,
      }, undefined, { editableFields: [] }).catch(() => {});
    },
  });
  return { ...settings, current: () => configNow };
}

export async function passwordFor(context: PluginContext, source: Source): Promise<string | undefined> {
  if (source.type === "local" || source.type === "virtual-desktop") return;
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
