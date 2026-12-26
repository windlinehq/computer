import { expect, test } from "bun:test";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import type { ConfigRecord, PluginContext } from "@windline/sdk";
import { createConfiguration, passwordFor, resolveConfig, validateConfig } from "../src/config.js";
import { Desktops } from "../src/desktops.js";
import { tools } from "../src/provider.js";
import type { Source } from "../src/types.js";
import { vault } from "./vault.js";

const manifest = await Bun.file(join(import.meta.dir, "../windline.json")).json();
const validateSchema = new Ajv2020({ strict: false, ownProperties: true }).compile(manifest.config);

const initial: ConfigRecord = {
  providers: {
    remote: { type: "rdp", host: "private.test", username: "PRIVATE_USER", passwordEnv: "PRIVATE_ENV" },
    local: { type: "local" },
  },
};

function fixture(values: ConfigRecord = initial, scopes: PluginContext["scopes"] = {
  providers: () => [],
  call: async () => { throw new Error("No secret provider"); },
} as unknown as PluginContext["scopes"]) {
  let currentValues = values;
  let invalidations = 0;
  const listeners = new Set<(next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>>();
  const config = {
    get: () => currentValues,
    onChange(listener: (next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    invalidate() { invalidations++; },
  } as unknown as PluginContext["config"];
  const events: unknown[] = [];
  const context = {
    name: "windline-computer",
    config,
    scopes,
    dataDir: "/unused",
    permissions: { check: () => ({ allowed: false }) },
    tokens: { verifyDelegation: () => ({ userId: "owner" }) },
    async emit(...args: unknown[]) {
      events.push(args);
      return { cancelled: false, cancels: [], errors: [] };
    },
    log() {},
  } as unknown as PluginContext;
  return {
    context,
    events,
    invalidations: () => invalidations,
    async replace(next: ConfigRecord) {
      const previous = currentValues;
      currentValues = next;
      await Promise.all([...listeners].map(listener => listener(next, previous)));
    },
  };
}

function desktopsFixture() {
  let connections = 0;
  const seen: Source[] = [];
  const desktops = new Desktops(async source => {
    seen.push(source);
    connections++;
    return {
      async look() { return { png: new Uint8Array([0]), width: 1, height: 1 }; },
      async input() {},
      async close() { connections--; },
    };
  });
  return { desktops, seen, connections: () => connections };
}

test("the manifest exposes safe config fields and has no settings scope", () => {
  expect(manifest.provides).toEqual(["tools@1"]);
  expect(manifest.provides).not.toContain("settings@1");
  expect(manifest.permissions).toContain("config.plugins.windline-computer.read");
  expect(manifest.permissions).toContain("config.plugins.windline-computer.write");
  expect(manifest.permissions).toContain("config.plugins.windline-computer.action.*");
  expect(manifest.permissions.some((permission: string) => permission.startsWith("settings."))).toBe(false);

  const properties = manifest.config.properties;
  const editable = Object.entries(properties)
    .filter(([, schema]) => (schema as { [key: string]: { editable?: boolean } })["x-windline"]?.editable === true)
    .map(([name]) => name);
  expect(editable).toEqual(["defaultProvider", "disabledProviders", "rdpResolutions", "screenshotQuality", "timeoutMs", "idleTimeoutMs"]);
  expect(properties.providers["x-windline"]).toEqual({ setup: true });
  expect(properties.sources["x-windline"]).toEqual({ setup: true });
  expect(validateSchema({
    providers: {
      local: { type: "local" },
      lab: { type: "rdp", host: "127.0.0.1", username: "operator", passwordSecret: "secret:desktop:vault" },
    },
    defaultProvider: "local",
    disabledProviders: [],
    rdpResolutions: { lab: { width: 1600, height: 900 } },
    screenshotQuality: 75,
    timeoutMs: 10_000,
  })).toBe(true);
  expect(validateSchema({
    providers: { local: { type: "local" } },
    rdpResolutions: { local: { width: 1600, height: 900 } },
  })).toBe(true); // Cross-field validation is handled by ConfigExtension.validate.
  expect(() => validateConfig({
    providers: { local: { type: "local" } },
    rdpResolutions: { local: { width: 1600, height: 900 } },
  })).toThrow("Invalid computer configuration.");
  expect(validateSchema({ providers: { local: { type: "local" } }, password: "inline" })).toBe(false);
});

test("runtime defaults and RDP overrides come from the committed config snapshot", () => {
  expect(resolveConfig({}).defaultSource).toBe("local");
  expect(resolveConfig({ providers: { lab: { type: "vnc", host: "127.0.0.1" } } }).defaultSource).toBe("lab");
  expect(resolveConfig({ defaultSource: "local-desktop" }).defaultSource).toBe("local");
  expect(resolveConfig({
    providers: { windows: { type: "rdp", host: "127.0.0.1", username: "operator", width: 1280, height: 800 } },
    rdpResolutions: { windows: { width: 1920, height: 1080 } },
    screenshotQuality: 74,
    timeoutMs: 10_000,
    idleTimeoutMs: 90_000,
  })).toMatchObject({
    sources: { windows: { width: 1920, height: 1080 } },
    screenshotQuality: 74,
    timeoutMs: 10_000,
    idleTimeoutMs: 90_000,
  });
  expect(resolveConfig({ ...initial, disabledProviders: ["local"] }).sources).not.toHaveProperty("local");
  expect(() => validateConfig({ ...initial, defaultProvider: "missing" })).toThrow();
  expect(() => validateConfig({ ...initial, disabledProviders: ["missing"] })).toThrow();
});

test("committed config edits update runtime defaults and resolution overrides", async () => {
  const f = fixture(initial);
  const backend = desktopsFixture();
  const configuration = createConfiguration(f.context, backend.desktops);
  const next: ConfigRecord = {
    ...initial,
    defaultProvider: "remote",
    screenshotQuality: 72,
    timeoutMs: 12_000,
    idleTimeoutMs: 120_000,
    rdpResolutions: { remote: { width: 1680, height: 1050 } },
  };
  await f.replace(next);
  expect(configuration.current()).toMatchObject({
    defaultSource: "remote",
    screenshotQuality: 72,
    timeoutMs: 12_000,
    idleTimeoutMs: 120_000,
    sources: { remote: { width: 1680, height: 1050 } },
  });
  configuration.dispose();
  await backend.desktops.close();
});

test("dynamic config details list provider choices and actions without exposing operator config", async () => {
  const f = fixture();
  const backend = desktopsFixture();
  const configuration = createConfiguration(f.context, backend.desktops);
  const description = await configuration.describe({ values: initial, userId: "user" });
  const safe = JSON.stringify(description);
  expect(description.options?.providers).toEqual([
    { value: "local", label: "local (Local desktop)" },
    { value: "remote", label: "remote (RDP)" },
  ]);
  expect(description.actions?.map(action => action.id)).toContain("test-remote");
  expect(description.actions?.map(action => action.id)).toContain("save-password-remote");
  expect(description.actions?.map(action => action.id)).toContain("clear-password-remote");
  const disabled = await configuration.describe({
    values: { ...initial, disabledProviders: ["remote"] }, userId: "user",
  });
  expect(disabled.options?.enabledProviders?.map(option => option.value)).toEqual(["local"]);
  expect(disabled.options?.providers?.map(option => option.value)).toEqual(["local", "remote"]);
  const passwordAction = description.actions?.find(action => action.id === "save-password-remote");
  expect(passwordAction?.input).toMatchObject({ properties: { password: { writeOnly: true } } });
  expect(safe).not.toContain("private.test");
  expect(safe).not.toContain("PRIVATE_USER");
  expect(safe).not.toContain("PRIVATE_ENV");
  configuration.dispose();
  await backend.desktops.close();
});

test("config actions test the saved source and live changes disconnect disabled sessions", async () => {
  const f = fixture({ providers: { local: { type: "local" }, remote: { type: "vnc", host: "127.0.0.1" } } });
  const backend = desktopsFixture();
  const configuration = createConfiguration(f.context, backend.desktops);
  const provider = tools(f.context, configuration.current, backend.desktops);
  const caller = { caller: "plugin:test" };

  const checked = await configuration.describe({ values: initial, userId: "user" });
  expect(checked.actions?.map(action => action.id)).toContain("test-remote");
  await configuration.action({ id: "test-remote", input: {}, values: initial, userId: "user" });
  expect((await configuration.describe({ values: initial, userId: "user" })).displays).toContainEqual(
    expect.objectContaining({ title: "Last connection test: remote", tone: "success" }),
  );
  expect(f.invalidations()).toBe(1);

  const started = await provider.scope.invokeTool(caller, { name: "start", input: {}, callId: "start" });
  expect(started.isError).toBeFalsy();
  expect(backend.connections()).toBe(1);
  await f.replace({ providers: { local: { type: "local" }, remote: { type: "vnc", host: "127.0.0.1" } }, disabledProviders: ["local"] });
  expect(backend.connections()).toBe(0);
  expect(configuration.current().sources).not.toHaveProperty("local");
  expect((await provider.scope.invokeTool(caller, { name: "start", input: {}, callId: "blocked" })).errorCode)
    .toBe("TOOL_INVALID_INPUT");
  expect(f.events).toHaveLength(1);
  expect(JSON.stringify(f.events)).not.toContain("127.0.0.1");

  await provider.close();
  configuration.dispose();
});

test("managed passwords stay in secret storage and stop matching after a destination change", async () => {
  const originalEnv = process.env.PRIVATE_ENV;
  process.env.PRIVATE_ENV = "environment-fallback";
  try {
    const secretStore = vault();
    const f = fixture(initial, secretStore.scopes);
    const backend = desktopsFixture();
    const configuration = createConfiguration(f.context, backend.desktops);
    const initialDetails = await configuration.describe({ values: initial, userId: "user" });
    expect(initialDetails.actions?.map(action => action.id)).toContain("save-password-remote");
    expect(initialDetails.displays).toContainEqual(expect.objectContaining({ text: "No managed password is saved." }));

    const password = " password fixture ";
    await configuration.action({
      id: "save-password-remote", input: { password }, values: initial, userId: "user",
    });
    const details = await configuration.describe({ values: initial, userId: "user" });
    expect(details.actions?.map(action => action.id)).toContain("clear-password-remote");
    const serialized = JSON.stringify(details);
    expect(serialized).not.toContain(password);
    expect(serialized).not.toContain("private.test");
    expect(serialized).not.toContain("PRIVATE_USER");
    expect(serialized).not.toContain("PRIVATE_ENV");
    expect(await passwordFor(f.context, configuration.current().sources.remote, "remote")).toBe(password);
    expect(secretStore.values.size).toBe(1);

    const changed: ConfigRecord = {
      providers: { remote: { type: "rdp", host: "other.test", username: "PRIVATE_USER", passwordEnv: "PRIVATE_ENV" }, local: { type: "local" } },
    };
    await f.replace(changed);
    expect(await passwordFor(f.context, configuration.current().sources.remote, "remote")).toBe("environment-fallback");
    expect((await configuration.describe({ values: changed, userId: "user" })).displays).toContainEqual(
      expect.objectContaining({ text: "A saved password is bound to a different connection.", tone: "warning" }),
    );

    await configuration.action({ id: "clear-password-remote", input: {}, values: changed, userId: "user" });
    expect(secretStore.values.size).toBe(0);
    expect(await passwordFor(f.context, configuration.current().sources.remote, "remote")).toBe("environment-fallback");
    configuration.dispose();
    await backend.desktops.close();
  } finally {
    if (originalEnv === undefined) delete process.env.PRIVATE_ENV;
    else process.env.PRIVATE_ENV = originalEnv;
  }
});

test("explicit secret references continue to resolve by id and provider", async () => {
  const secretStore = vault();
  const context = fixture({}, secretStore.scopes).context;
  const saved = await context.scopes.call("secret@1", "vault", "put", {
    name: "desktop",
    value: " secret value ",
    ifNotExists: true,
  }) as { id: string };
  expect(await passwordFor(context, {
    type: "vnc", host: "127.0.0.1", passwordSecret: `secret:${saved.id}:vault`,
  }, "lab")).toBe(" secret value ");
  await expect(passwordFor(context, {
    type: "vnc", host: "127.0.0.1", passwordSecret: "missing:vault",
  }, "lab")).rejects.toThrow();
});

test("environment credentials still work when secret metadata listing is unavailable", async () => {
  const originalEnv = process.env.PRIVATE_ENV;
  process.env.PRIVATE_ENV = "environment-only";
  const scopes = {
    providers: () => ["vault"],
    async call(_scope: string, _provider: string, method: string) {
      if (method === "get") throw Object.assign(new Error("Not found"), { code: "SECRET_NOT_FOUND" });
      throw new Error("Permission denied");
    },
  } as unknown as PluginContext["scopes"];
  try {
    const context = fixture(initial, scopes).context;
    expect(await passwordFor(context, {
      type: "rdp", host: "private.test", username: "PRIVATE_USER", passwordEnv: "PRIVATE_ENV",
    }, "remote")).toBe("environment-only");
  } finally {
    if (originalEnv === undefined) delete process.env.PRIVATE_ENV;
    else process.env.PRIVATE_ENV = originalEnv;
  }
});

test("test action refuses providers that are not active", async () => {
  const f = fixture({ providers: { remote: { type: "vnc", host: "127.0.0.1" } }, disabledProviders: ["remote"] });
  const backend = desktopsFixture();
  const configuration = createConfiguration(f.context, backend.desktops);
  await expect(configuration.action({ id: "test-remote", input: {}, values: initial, userId: "user" }))
    .rejects.toThrow("Enable the provider before testing it.");
  await expect(configuration.action({ id: "test-unknown", input: {}, values: initial, userId: "user" }))
    .rejects.toThrow("Unknown computer configuration action.");
  configuration.dispose();
  await backend.desktops.close();
});
