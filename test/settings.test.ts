import { vault } from "./vault.js";
import { expect, test } from "bun:test";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import type { PluginContext } from "@windline/sdk";
import { tools } from "../src/provider.js";
import type { Source } from "../src/types.js";
import { Desktops } from "../src/desktops.js";
import { openSettings, passwordFor } from "../src/settings.js";

const manifest = await Bun.file(join(import.meta.dir, "../windline.json")).json();
const validate = new Ajv2020({ strict: false, ownProperties: true }).compile(manifest.config);

test("the manifest permits named sources and rejects inline passwords and ambiguous credentials", () => {
  const host = "127.0.0.1";
  const vnc = { type: "vnc", host, username: "test", passwordEnv: "VNC_PASS" };
  const rdp = { type: "rdp", host, username: "test", passwordSecret: "secret:desktop:vault" };
  expect(validate({ sources: { x: { type: "local", display: ":1" }, vnc, rdp } })).toBe(true);
  expect(validate({ sources: {
    x: { type: "local-desktop" }, vnc: { ...vnc, type: "vnc-desktop" },
    windows: { ...rdp, type: "rdp-desktop" }, scratch: { type: "virtual-desktop" },
  } })).toBe(true);
  const providers = { local: { type: "local", input: "ydotool" } };
  expect(validate({ providers, defaultProvider: "local" })).toBe(true);
  expect(validate({ providers, sources: providers })).toBe(false);
  expect(validate({ defaultSource: "local", defaultProvider: "local" })).toBe(false);
  for (const invalid of [
    { ...providers.local, display: ":1" }, { type: "local", input: "shell" },
    { type: "virtual-desktop", width: 0 }, { type: "virtual-desktop", host },
    { ...vnc, password: "test" }, { ...vnc, passwordSecret: "secret:x" }, { ...rdp, port: 65536 },
    { type: "local", display: "remote:0" }, { type: "rdp", host }, { type: "vnc", host, username: "test" },
  ]) expect(validate({ sources: { invalid } })).toBe(false);
});

function fixture(dataDir: string) {
  return {
    name: "windline-computer", dataDir,
    config: { sources: {
      remote: { type: "rdp", host: "private.test", username: "PRIVATE_USER", passwordEnv: "PRIVATE_ENV" },
      local: { type: "local" },
    } },
    permissions: { check: () => ({ allowed: true, userId: "owner" }) },
    tokens: { verifyDelegation: () => ({ userId: "owner" }) },
    async emit() { return { cancelled: false, cancels: [], errors: [] }; },
  } as unknown as PluginContext;
}

test("settings select a configured source and persist only overrides", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, ".settings-"));
  const context = fixture(dir.path);
  const desktops = new Desktops(async () => { throw new Error("Unexpected connection"); });
  const settings = await openSettings(context, desktops);
  expect(settings.current().defaultSource).toBe("local");
  const caller = { caller: "plugin:test" };
  const proof = { delegation: "proof" };
  const opened = await settings.scope.open(caller, proof);
  if (!opened.ok) throw new Error("Could not open settings.");
  expect(JSON.stringify(opened.snapshot)).not.toContain("PRIVATE_ENV");
  const { sessionId, revision } = opened.snapshot;
  const staged = await settings.scope.change(caller, {
    ...proof, sessionId, revision, inputId: "defaultSource", mode: "live", op: "set", value: "remote",
  });
  if (!staged.ok) throw new Error("Could not stage settings.");
  const saved = await settings.scope.save(caller, { ...proof, sessionId, revision: staged.snapshot.revision });
  expect(saved.ok).toBe(true);
  expect(settings.current().defaultSource).toBe("remote");
  settings.dispose();
  expect(JSON.parse(await readFile(join(dir.path, "settings.json"), "utf8"))).toEqual({ defaultSource: "remote" });
  const restored = await openSettings(context, desktops);
  expect(restored.current().defaultSource).toBe("remote");
  restored.dispose();
});

test("secret references select an explicit provider and preserve password whitespace", async () => {
  const calls: unknown[] = [];
  const ctx = { scopes: {
    providers: () => ["first", "second"],
    call: async (...args: unknown[]) => { calls.push(args); return { value: " test " }; },
  } } as unknown as PluginContext;
  const source = { type: "vnc", host: "127.0.0.1", passwordSecret: "secret:desktop:second" } as const;
  expect(await passwordFor(ctx, source)).toBe(" test ");
  expect(calls).toEqual([["secret@1", "second", "get", { id: "desktop" }]]);
  await expect(passwordFor(ctx, { ...source, passwordSecret: "desktop" })).rejects.toThrow();
});

test("RDP size is staged, saved and tested without exposing or redirecting credentials", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, ".settings-"));
  const context = fixture(dir.path);
  const log: (Source | string)[] = [];
  const desktops = new Desktops(async source => {
    log.push(source);
    if (source.type === "local") throw new Error("PRIVATE_ENV");
    return {
      async look() { log.push("look"); throw new Error(); },
      async input() { log.push("input"); },
      async close() { log.push("close"); },
    };
  });
  const settings = await openSettings(context, desktops);
  const caller = { caller: "plugin:test" };
  const opened = await settings.scope.open(caller, { delegation: "proof" });
  if (!opened.ok) throw new Error(opened.code);
  let { snapshot } = opened;
  const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, delegation: "proof" });
  expect(JSON.stringify(snapshot)).not.toMatch(/private.test|PRIVATE_USER|PRIVATE_ENV/);
  const size = { width: 1600, height: 900 };
  const resize = (value: Record<string, number | string>) => settings.scope.change(caller, {
    ...proof(), inputId: "resolution.remote", mode: "configured", op: "set", value,
  });
  for (const value of [{ ...size, host: "other.test" }, { ...size, passwordEnv: "other" }, { ...size, width: 4097 }, { width: 640 }]) {
    expect(await resize(value)).toMatchObject({ ok: false, code: "INVALID" });
  }
  const changed = await resize(size);
  if (!changed.ok) throw new Error(changed.code);
  snapshot = changed.snapshot;
  expect(settings.current().sources.remote).not.toHaveProperty("width");
  const saved = await settings.scope.save(caller, proof());
  if (!saved.ok) throw new Error(saved.code);
  snapshot = saved.snapshot;
  expect(settings.current().sources.remote).toMatchObject(size);
  expect(await settings.scope.action(caller, { ...proof(), actionId: "test-remote" })).toMatchObject({ ok: false });
  expect(log).toEqual([]);
  const tested = await settings.scope.action(caller, { ...proof(), actionId: "test-remote", confirmed: true });
  if (!tested.ok) throw new Error(tested.code);
  snapshot = tested.snapshot;
  expect(JSON.stringify(snapshot)).toContain("FreeRDP opened a window");
  expect(log).toEqual([{ ...size, type: "rdp", host: "private.test", username: "PRIVATE_USER", passwordEnv: "PRIVATE_ENV" }, "close"]);
  const failed = await settings.scope.action(caller, { ...proof(), actionId: "test-local", confirmed: true });
  expect(JSON.stringify(failed)).toContain("Could not start local");
  expect(JSON.stringify(failed)).not.toContain("PRIVATE_ENV");
  settings.dispose();
  expect(JSON.parse(await readFile(join(dir.path, "settings.json"), "utf8"))).toEqual({ "resolution.remote": size });
  const restored = await openSettings(context, desktops);
  expect(restored.current().sources.remote).toMatchObject(size);
  restored.dispose();
  await desktops.close();
});

test("disabling a source disconnects it, invalidates direct calls and never silently switches desktops", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, ".settings-"));
  const context = fixture(dir.path);
  let connections = 0;
  const desktops = new Desktops(async () => {
    connections++;
    return {
      async look() { throw new Error(); },
      async input() {},
      async close() { connections--; },
    };
  });
  const settings = await openSettings(context, desktops);
  const provider = tools(context, settings.current, desktops);
  const caller = { caller: "plugin:test" };
  const opened = await settings.scope.open(caller, { delegation: "proof" });
  if (!opened.ok) throw new Error(opened.code);
  let { snapshot } = opened;
  const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, delegation: "proof" });
  const set = async (inputId: string, value: boolean | number) => {
    const result = await settings.scope.change(caller, { ...proof(), inputId, mode: "live", op: "set", value });
    if (!result.ok) throw new Error(result.code);
    snapshot = result.snapshot;
  };
  const start = (input = {}) => provider.scope.invokeTool(caller, { name: "start", input, callId: crypto.randomUUID() });
  await start();
  expect(connections).toBe(1);
  const probe = () => settings.scope.action(caller, { ...proof(), actionId: "test-local", confirmed: true });
  const busy = await probe();
  if (!busy.ok) throw new Error(busy.code);
  snapshot = busy.snapshot;
  expect(JSON.stringify(snapshot)).toContain("busy in another session");
  expect(connections).toBe(1);
  await set("enabled.local", false);
  expect(connections).toBe(0);
  expect(await start({ source: "local" })).toMatchObject({ errorCode: "TOOL_INVALID_INPUT" });
  expect(await start()).toMatchObject({ errorCode: "TOOL_INVALID_INPUT" });
  expect(await probe()).toMatchObject({ ok: false, code: "DISABLED" });
  expect((await provider.scope.getTool(caller, "start"))?.inputSchema).toMatchObject({ properties: { provider: { enum: ["remote"] } } });
  await set("enabled.remote", false);
  expect(await provider.scope.listTools(caller)).toEqual([]);
  await set("enabled.local", true);
  await set("screenshotQuality", 77);
  expect((await start()).isError).toBeFalsy();
  settings.dispose();
  await provider.close();
  const restored = await openSettings(context, desktops);
  expect(restored.current().screenshotQuality).toBe(77);
  expect(Object.keys(restored.current().sources)).toEqual(["local"]);
  restored.dispose();
});

test("implicit local honors legacy local calls and disabled settings", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, ".settings-"));
  const context = { ...fixture(dir.path), config: { defaultSource: "local" } } as PluginContext;
  const desktops = new Desktops(async () => ({
    async look() { throw new Error(); }, async input() {}, async close() {},
  }));
  const settings = await openSettings(context, desktops);
  const provider = tools(context, settings.current, desktops);
  expect(settings.current().defaultSource).toBe("local");
  const result = await provider.scope.invokeTool({ caller: "plugin:test" }, {
    name: "start", input: { source: "local" }, callId: "local",
  });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Using local") });
  await provider.close();
  settings.dispose();
  await Bun.write(join(dir.path, "settings.json"), JSON.stringify({ defaultSource: "local", "enabled.local": false }));
  const restored = await openSettings(context, desktops);
  expect(restored.current().sources).toEqual({});
  restored.dispose();
});

test("password overrides use secrets and cannot follow a renamed host", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, ".settings-"));
  const ctx = fixture(dir.path);
  const store = vault();
  Object.assign(ctx, { scopes: store.scopes });
  const desktops = new Desktops(async () => { throw new Error("Unexpected connection"); });
  const settings = await openSettings(ctx, desktops);
  const caller = { caller: "plugin:test" };
  const proof = { delegation: "proof" };
  const opened = await settings.scope.open(caller, proof);
  if (!opened.ok) throw new Error(opened.code);
  const { sessionId, revision } = opened.snapshot;
  const value = " password-fixture ";
  const result = await settings.scope.change(caller, {
    ...proof, sessionId, revision, inputId: "password.remote", mode: "live", op: "set", value,
  });
  expect(result.ok).toBeTrue();
  expect(JSON.stringify(result)).not.toContain(value);
  expect(await passwordFor(ctx, settings.current().sources.remote)).toBe(value);
  settings.dispose();
  expect(await readFile(join(dir.path, "settings.json"), "utf8")).not.toContain(value);
  const next = await openSettings(ctx, desktops);
  expect(await passwordFor(ctx, next.current().sources.remote)).toBe(value);
  next.dispose();
  Object.assign(ctx, { config: { sources: { remote: { type: "rdp", host: "other", username: "PRIVATE_USER", passwordEnv: "PRIVATE_ENV" } } } });
  const changed = await openSettings(ctx, desktops);
  expect(changed.current().sources.remote).not.toHaveProperty("passwordSecret");
  changed.dispose();
});
