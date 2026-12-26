import type { ConfigInvocation, ConfigQuery, PluginDefinition, ToolsScopeProvider } from "@windline/sdk";
import { Desktops } from "./desktops.js";
import { tools } from "./provider.js";
import { createConfiguration, passwordFor, validateConfig } from "./config.js";
import { openLocal } from "./local.js";
import { openVnc } from "./vnc.js";
import { openRdp } from "./rdp.js";
import { run } from "./cli.js";

let state: {
  tools: ReturnType<typeof tools>;
  configuration: ReturnType<typeof createConfiguration>;
} | undefined;

// Core binds method descriptors before init. Resolve the live instance on each call.
function bind<T extends object>(keys: readonly (keyof T & string)[], select: (ready: NonNullable<typeof state>) => T) {
  return Object.fromEntries(keys.map(key => [key, (...args: unknown[]) => {
    if (!state) throw new Error("Computer is unavailable.");
    const provider = select(state);
    return Reflect.apply(provider[key] as Function, provider, args);
  }]));
}

export default {
  run,
  config: {
    validate: validateConfig,
    describe(query: ConfigQuery) {
      return state?.configuration.describe(query) ?? {};
    },
    action(invocation: ConfigInvocation) {
      if (!state) throw new Error("Computer is unavailable.");
      return state.configuration.action(invocation);
    },
  },
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(
      ["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"], s => s.tools.scope),
  },
  async init(context) {
    const desktops = new Desktops(async (source, signal, provider) => {
      if (source.type === "local") return openLocal(source, signal);
      // A secret provider may still be waiting when this call is cancelled.
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        const password = await Promise.race([passwordFor(context, source, provider), stopped.promise]);
        signal.throwIfAborted();
        return source.type === "vnc" ? openVnc(source, password, signal) : openRdp(source, password, signal);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }, message => context.log(message));
    const configuration = createConfiguration(context, desktops);
    state = { configuration, tools: tools(context, configuration.current, desktops) };
    context.config.invalidate();
  },
  async unload() {
    const ready = state;
    state = undefined;
    ready?.configuration.dispose();
    await ready?.tools.close();
  },
} satisfies PluginDefinition;
