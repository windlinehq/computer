import { expect, test } from "bun:test";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import type { PluginContext } from "@windline/sdk";
import { openSettings, passwordFor } from "../src/settings.js";

const manifest = await Bun.file(join(import.meta.dir, "../windline.json")).json();
const validate = new Ajv2020({ strict: false, ownProperties: true }).compile(manifest.config);

test("the manifest permits named sources and rejects inline passwords and ambiguous credentials", () => {
  const host = "127.0.0.1";
  const vnc = { type: "vnc", host, username: "test", passwordEnv: "VNC_PASS" };
  const rdp = { type: "rdp", host, username: "test", passwordSecret: "secret:desktop:vault" };
  expect(validate({ sources: { x: { type: "local", display: ":1" }, vnc, rdp } })).toBe(true);
  for (const invalid of [
    { ...vnc, password: "test" }, { ...vnc, passwordSecret: "secret:x" }, { ...rdp, port: 65536 },
    { type: "local", display: "remote:0" }, { type: "rdp", host }, { type: "vnc", host, username: "test" },
  ]) expect(validate({ sources: { invalid } })).toBe(false);
});

test("settings select a configured source and persist only overrides", async () => {
  await using dir = await mkdtempDisposable(join(import.meta.dir, ".settings-"));
  const context = {
    name: "windline-computer", dataDir: dir.path,
    config: { sources: { remote: { type: "vnc", host: "127.0.0.1", passwordEnv: "PRIVATE_ENV" }, local: { type: "local" } } },
    permissions: { check: () => ({ allowed: true, userId: "owner" }) },
    tokens: { verifyDelegation: () => ({ userId: "owner" }) },
    async emit() { return { cancelled: false, cancels: [], errors: [] }; },
  } as unknown as PluginContext;
  const settings = await openSettings(context);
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
  const restored = await openSettings(context);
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
