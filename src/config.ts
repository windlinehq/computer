import {
  type ConfigAction,
  type ConfigDetails,
  type ConfigInvocation,
  type ConfigQuery,
  type ConfigRecord,
  type PluginContext,
} from "@windline/sdk";
import { toolNames } from "./catalog.js";
import type { Desktops } from "./desktops.js";
import {
  credentialBinding,
  credentialName,
  findCredentialMetadata,
  readNamedCredential,
  readCredential,
  removeCredential,
  removeNamedCredential,
  saveCredential,
} from "./secrets.js";
import type { Config, Source } from "./types.js";

const defaults = { screenshotQuality: 100, timeoutMs: 60_000, idleTimeoutMs: 600_000 } as const;

type RecordValue = Record<string, unknown>;
type ConfigValues = ConfigRecord & {
  providers?: Record<string, unknown>;
  sources?: Record<string, unknown>;
  defaultProvider?: string;
  defaultSource?: string;
  disabledProviders?: string[];
  rdpResolutions?: Record<string, { width: number; height: number }>;
  screenshotQuality?: number;
  timeoutMs?: number;
  idleTimeoutMs?: number;
};

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue : undefined;
}

function configuredSources(values: ConfigRecord): { sources: Record<string, Source>; implicitLocal: boolean } {
  const config = values as ConfigValues;
  const raw = record(config.providers) ?? record(config.sources);
  if (!raw) return { sources: { local: { type: "local" } }, implicitLocal: true };

  const sources: Record<string, Source> = {};
  for (const [name, value] of Object.entries(raw)) {
    const source = record(value);
    if (!source || typeof source.type !== "string") throw new Error("Invalid computer configuration.");
    const type = source.type.replace(/-desktop$/, "");
    if (!["local", "vnc", "rdp", "virtual"].includes(type)) throw new Error("Invalid computer configuration.");
    sources[name] = { ...source, type: type === "virtual" ? "virtual-desktop" : type } as Source;
  }
  return { sources, implicitLocal: false };
}

export function validateConfig(values: ConfigRecord): void {
  try {
    const config = values as ConfigValues;
    const { sources } = configuredSources(values);
    const providerNames = new Set(Object.keys(sources));
    const defaultName = config.defaultProvider ?? config.defaultSource;
    if (defaultName !== undefined && (typeof defaultName !== "string" ||
        !(providerNames.has(defaultName) || (defaultName === "local-desktop" && !record(config.providers) && !record(config.sources))))) {
      throw new Error();
    }
    if (config.disabledProviders !== undefined &&
        (!Array.isArray(config.disabledProviders) || config.disabledProviders.some(name =>
          typeof name !== "string" || !providerNames.has(name)))) throw new Error();
    if (config.rdpResolutions !== undefined) {
      const resolutions = record(config.rdpResolutions);
      if (!resolutions) throw new Error();
      for (const name of Object.keys(resolutions)) {
        if (sources[name]?.type !== "rdp") throw new Error();
      }
    }
  } catch {
    throw new Error("Invalid computer configuration. Check provider names and RDP resolutions.");
  }
}

export function resolveConfig(values: ConfigRecord): Config {
  const config = values as ConfigValues;
  const { sources: configured, implicitLocal } = configuredSources(values);
  const disabled = new Set(Array.isArray(config.disabledProviders) ? config.disabledProviders : []);
  const resolutions = record(config.rdpResolutions) ?? {};
  const sources: Config["sources"] = {};
  for (const [name, rawSource] of Object.entries(configured)) {
    if (disabled.has(name)) continue;
    const source = rawSource;
    const size = record(resolutions[name]);
    sources[name] = source.type === "rdp" && size && typeof size.width === "number" && typeof size.height === "number"
      ? { ...source, width: size.width, height: size.height }
      : source;
  }
  const names = Object.keys(configured).sort();
  const requestedDefault = config.defaultProvider ?? config.defaultSource;
  const defaultName = implicitLocal && requestedDefault === "local-desktop" ? "local" : requestedDefault ??
    (names.includes("local") ? "local" : names[0]);
  if (!defaultName || !Object.hasOwn(configured, defaultName)) throw new Error("Unknown computer default provider.");
  return {
    sources,
    implicitLocal,
    defaultSource: defaultName,
    screenshotQuality: config.screenshotQuality ?? defaults.screenshotQuality,
    timeoutMs: config.timeoutMs ?? defaults.timeoutMs,
    idleTimeoutMs: config.idleTimeoutMs ?? defaults.idleTimeoutMs,
  };
}

function enabledProviders(values: ConfigRecord) {
  const config = values as ConfigValues;
  return new Set(Array.isArray(config.disabledProviders)
    ? config.disabledProviders.filter((name): name is string => typeof name === "string") : []);
}

function typeLabel(source: Source) {
  return source.type === "local" ? "Local desktop" : source.type.toUpperCase();
}

function availableActions(names: readonly string[], sources: Record<string, Source>): ConfigAction[] {
  const actions: ConfigAction[] = [];
  for (const name of names) {
    actions.push({
      id: `test-${name}`,
      title: `Test ${name} connection`,
      description: "Connect briefly without capturing the screen or sending input.",
      group: name,
      confirmation: "A remote login can interrupt a desktop session outside Windline.",
    });
    const source = sources[name];
    if ((source.type === "rdp" || source.type === "vnc") && !source.passwordSecret) {
      actions.push({
        id: `save-password-${name}`,
        title: "Save or replace password",
        description: "Store a write-only password through secret@1 for future connections.",
        group: name,
        input: {
          type: "object",
          properties: {
            password: { type: "string", minLength: 1, maxLength: 65_536, writeOnly: true },
          },
          required: ["password"],
          additionalProperties: false,
        },
      });
      actions.push({
        id: `clear-password-${name}`,
        title: "Clear saved password",
        description: "Remove the managed password from secret@1.",
        group: name,
      });
    }
  }
  return actions;
}

function actionSource(id: string, prefix: string, names: readonly string[]) {
  return names.find(name => id === `${prefix}${name}`);
}

function isPassword(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value) &&
    Buffer.byteLength(value) <= 65_536;
}

type ConnectionCheck = { ok: boolean; text: string };

export function createConfiguration(context: PluginContext, desktops: Desktops) {
  const initialValues = context.config.get();
  let configNow = resolveConfig(initialValues);
  let allSources = configuredSources(initialValues).sources;
  const checks = new Map<string, ConnectionCheck>();
  const unlisten = context.config.onChange(async values => {
    const previous = configNow;
    configNow = resolveConfig(values);
    allSources = configuredSources(values).sources;
    checks.clear();
    await desktops.disconnectDisabled(configNow);
    const before = new Set(toolNames(previous));
    const after = new Set(toolNames(configNow));
    const added = [...after].filter(name => !before.has(name));
    const removed = [...before].filter(name => !after.has(name));
    await context.emit("tools@1", "ToolsChanged", {
      provider: context.name,
      reason: added.length ? "added" : removed.length ? "removed" : "updated",
      added,
      removed,
    }, undefined, { editableFields: [] }).catch(() => {});
  });

  async function describe(query: ConfigQuery): Promise<ConfigDetails> {
    const names = Object.keys(allSources).sort();
    const disabled = enabledProviders(query.values);
    const options = names.map(name => ({ value: name, label: `${name} (${typeLabel(allSources[name])})` }));
    const enabledOptions = options.filter(option => !disabled.has(String(option.value)));

    const displays: Array<NonNullable<ConfigDetails["displays"]>[number]> = [...checks.entries()].map(([name, check]) => ({
      title: `Last connection test: ${name}`,
      text: check.text,
      group: name,
      tone: check.ok ? "success" as const : "warning" as const,
    }));
    displays.unshift({
      title: "Active default provider",
      text: configNow.defaultSource,
      group: "General",
      tone: Object.hasOwn(configNow.sources, configNow.defaultSource) ? "neutral" : "warning",
    });
    const managedNames = context.cliInvocation ? [] : names.filter(name => {
      const source = allSources[name];
      return (source.type === "rdp" || source.type === "vnc") && !source.passwordSecret;
    });
    const managedDisplays = await Promise.all(managedNames.map(async (name): Promise<NonNullable<ConfigDetails["displays"]>[number]> => {
      const source = allSources[name];
      try {
        const managed = await findCredentialMetadata(context, credentialName(name));
        if (managed) {
          const bound = managed.metadata.labels?.windlineBinding === credentialBinding(source);
          return {
            title: `Saved password: ${name}`,
            text: bound
              ? "A saved password is available for this connection."
              : "A saved password is bound to a different connection.",
            group: name,
            tone: bound ? "success" : "warning",
          };
        }
        return {
          title: `Saved password: ${name}`,
          text: "No managed password is saved.",
          group: name,
          tone: "neutral",
        };
      } catch {
        return {
          title: `Saved password: ${name}`,
          text: "Saved password status is unavailable.",
          group: name,
          tone: "warning",
        };
      }
    }));
    displays.push(...managedDisplays);
    return {
      options: { providers: options, enabledProviders: enabledOptions },
      actions: availableActions(names, allSources),
      displays,
    };
  }

  async function action(invocation: ConfigInvocation): Promise<void> {
    const { id, input } = invocation;
    const names = Object.keys(allSources).sort();
    const testName = actionSource(id, "test-", names);
    if (testName !== undefined) {
      if (!Object.hasOwn(configNow.sources, testName)) throw new Error("Enable the provider before testing it.");
      checks.set(testName, await desktops.testConnection(testName, configNow));
      context.config.invalidate();
      return;
    }

    const saveName = actionSource(id, "save-password-", names);
    const clearName = actionSource(id, "clear-password-", names);
    const name = saveName ?? clearName;
    if (name === undefined) throw new Error("Unknown computer configuration action.");
    const source = allSources[name];
    if ((source.type !== "rdp" && source.type !== "vnc") || source.passwordSecret) {
      throw new Error("A managed password is unavailable for this provider.");
    }
    const secretName = credentialName(name);
    if (saveName !== undefined) {
      const password = record(input)?.password;
      if (!isPassword(password)) throw new Error("Enter a valid single-line password.");
      const previous = await readNamedCredential(context, secretName);
      const provider = previous?.provider ?? destination(context);
      const metadata = await saveCredential(context, provider, secretName, password, credentialBinding(source));
      const verified = await readCredential(context, provider, metadata.id);
      if (verified !== password) throw new Error("Could not verify the saved password.");
      context.config.invalidate();
      return;
    }

    await removeNamedCredential(context, secretName);
    context.config.invalidate();
  }

  return {
    current: () => configNow,
    describe,
    action,
    dispose() { unlisten(); },
  };
}

function destination(context: PluginContext) {
  const providers = context.scopes.providers("secret@1");
  if (providers.includes("windline-localsecret")) return "windline-localsecret";
  if (providers.length === 1) return providers[0];
  throw new Error("No unambiguous secret provider is available.");
}

export async function passwordFor(context: PluginContext, source: Source, sourceName: string): Promise<string | undefined> {
  if (source.type === "local" || source.type === "virtual-desktop") return;
  if (source.passwordSecret) {
    const providers = context.scopes.providers("secret@1");
    const ref = /^secret:([^:]+)(?::([^:]+))?$/.exec(source.passwordSecret);
    const provider = ref?.[2] ?? (providers.length === 1 ? providers[0] : undefined);
    if (!provider || !providers.includes(provider)) throw new Error("Secret provider unavailable.");
    const result = await context.scopes.call("secret@1", provider, "get", { id: ref?.[1] ?? source.passwordSecret }) as { value?: unknown };
    const password = result?.value;
    if (typeof password !== "string" || !password || /[\r\n\0]/.test(password)) throw new Error("Invalid password.");
    return password;
  }

  const managed = await readNamedCredential(context, credentialName(sourceName));
  if (managed?.metadata.labels?.windlineBinding === credentialBinding(source)) {
    const password = managed.value;
    if (typeof password !== "string" || !password || /[\r\n\0]/.test(password)) throw new Error("Invalid password.");
    return password;
  }
  if (source.passwordEnv) {
    const password = process.env[source.passwordEnv];
    if (typeof password !== "string" || !password || /[\r\n\0]/.test(password)) throw new Error("Invalid password.");
    return password;
  }
}
