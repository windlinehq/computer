import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS, TOOLS_EDITABLE_FIELDS } from "@windline/sdk";
import type { PluginDefinition, SettingsScopeProvider, ToolsScopeProvider } from "@windline/sdk";
import { Desktops } from "./desktops.js";
import { tools } from "./provider.js";
import { openSettings, passwordFor } from "./settings.js";
import { openLocal } from "./local.js";
import { openVnc } from "./vnc.js";
import { openRdp } from "./rdp.js";

let state: { tools: ReturnType<typeof tools>; settings: Awaited<ReturnType<typeof openSettings>> } | undefined;

// Core binds method descriptors before init. Resolve the live instance on each call.
function bind<T extends object>(keys: readonly (keyof T & string)[], select: (ready: NonNullable<typeof state>) => T) {
  return Object.fromEntries(keys.map(key => [key, (...args: unknown[]) => {
    if (!state) throw new Error("Computer is unavailable.");
    const provider = select(state);
    return Reflect.apply(provider[key] as Function, provider, args);
  }]));
}

export default {
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(
      ["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"], s => s.tools.scope),
    "settings@1": bind<SettingsScopeProvider>(
      ["open", "refresh", "change", "save", "discard", "action", "close"], s => s.settings.scope),
  },
  editableFields: { ...SETTINGS_EDITABLE_FIELDS, ...TOOLS_EDITABLE_FIELDS },
  eventSchemas: SETTINGS_EVENT_SCHEMAS,
  async init(context) {
    const desktops = new Desktops(async (source, signal) => {
      if (source.type === "local") return openLocal(source, signal);
      // A secret provider may still be waiting when this call is cancelled.
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        const password = await Promise.race([passwordFor(context, source), stopped.promise]);
        signal.throwIfAborted();
        return source.type === "vnc" ? openVnc(source, password, signal) : openRdp(source, password, signal);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }, message => context.log(message));
    const settings = await openSettings(context, desktops);
    state = { settings, tools: tools(context, settings.current, desktops) };
  },
  async unload() {
    const ready = state;
    state = undefined;
    ready?.settings.dispose();
    await ready?.tools.close();
  },
} satisfies PluginDefinition;
