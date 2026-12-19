import { expect, test } from "bun:test";
import type { PluginContext, ToolInvocationRequest } from "@windline/sdk";
import { PNG } from "pngjs";
import { Desktops } from "../src/desktops.js";
import { tools } from "../src/provider.js";
import type { Config, InputEvent } from "../src/types.js";

const caller = { caller: "plugin:test" };
const other = { caller: "plugin:other" };

function fixture(png: Uint8Array = new Uint8Array([255, 127])) {
  const config: Config = {
    sources: { local: { type: "local" }, other: { type: "vnc", host: "127.0.0.1" } },
    defaultSource: "local", screenshotQuality: 100, timeoutMs: 5000, idleTimeoutMs: 10000,
  };
  const context = {
    name: "windline-computer",
    permissions: { check: () => ({ allowed: false }) },
    tokens: { verifyDelegation: () => ({ userId: "owner" }) },
  } as unknown as PluginContext;
  const log: (string | InputEvent)[] = [];
  const provider = tools(context, () => config, new Desktops(async source => {
    log.push(source.type);
    return {
      look: async () => ({ png, width: 20, height: 10 }),
      async input(event) {
        if (event.type === "move" && event.x >= 20) throw new Error("private backend details");
        log.push(event);
      },
      async close() { log.push("closed"); },
    };
  }));
  let id = 0;
  const invoke = (name: string, input: unknown = {}, request: Partial<ToolInvocationRequest> = {}) =>
    provider.scope.invokeTool(caller, { name, input, callId: String(++id), ...request });
  return { ...provider, invoke, config, log, [Symbol.asyncDispose]: provider.close };
}

test("catalog, live default and native-size image content", async () => {
  await using f = fixture();
  expect((await f.scope.listTools(caller)).map(t => t.name)).toEqual(["start", "look", "interact", "stop"]);
  expect((await f.scope.listTools(caller, { prefix: "int", tags: ["computer"] }))).toHaveLength(1);
  f.config.defaultSource = "other";
  expect((await f.scope.getTool(caller, "start"))?.inputSchema).toMatchObject({ properties: { source: { default: "other" } } });
  await f.invoke("start");
  const result = await f.invoke("look", {}, { callId: "screen" });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("(19,9)") });
  expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "/38=" });
  expect(JSON.stringify(await f.scope.getToolRun(caller, "screen"))).not.toContain("/38=");
  await f.invoke("stop");
  expect(f.log).toEqual(["vnc", "closed"]);
});

test("validates the whole batch before dispatch and sends events once in order", async () => {
  await using f = fixture();
  const move: InputEvent = { type: "move", x: 3, y: 4 };
  const click: InputEvent = { type: "click" };
  const text: InputEvent = { type: "type", text: "private typed input" };
  const key: InputEvent = { type: "key", keys: ["Control_L", "a"] };
  await f.invoke("start");
  for (const bad of [{ type: "wait", ms: -1 }, { ...click, count: 0 }, { ...key, keys: ["--help"] },
    { ...move, x: 0.5 }, { type: "invalid" }, { ...text, extra: true }]) {
    expect((await f.invoke("interact", { events: [click, bad] })).errorCode).toBe("TOOL_INVALID_INPUT");
  }
  const input = { events: [move, click, { type: "wait", ms: 5 }, key, text] };
  const req = { callId: "batch" };
  expect((await f.invoke("interact", input, req)).isError).toBeUndefined();
  expect((await f.invoke("interact", input, req)).errorCode).toBe("TOOL_INVALID_INPUT");
  expect(f.log).toEqual(["local", move, click, key, text]);
  expect(JSON.stringify(await f.scope.listToolRuns(caller))).not.toContain(text.text);
  expect(await f.scope.getToolRun(other, req.callId)).toBeNull();
});

test("connections belong to one session and a source cannot be driven concurrently", async () => {
  await using f = fixture();
  expect((await f.invoke("start", { source: "constructor" })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect((await f.invoke("start", { password: "no" })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect((await f.invoke("start", {}, { delegation: "proof", ownerUserId: "other" })).errorCode).toBe("TOOL_PERMISSION_DENIED");
  await f.invoke("start");
  await f.invoke("start");
  expect((await f.invoke("start", { source: "other" })).isError).toBe(true);
  expect((await f.invoke("look", {}, { sessionId: "unrelated" })).isError).toBe(true);
  expect((await f.invoke("start", {}, { sessionId: "unrelated" })).isError).toBe(true);
  await f.scope.invokeTool(other, { callId: "other", name: "stop", input: {} });
  expect(f.log).toEqual(["local"]);
  await f.invoke("stop");
  await f.invoke("start", {}, { sessionId: "unrelated" });
  expect(f.log).toEqual(["local", "closed", "local"]);
});

test("cancel, timeout and unload interrupt waits and close desktops", async () => {
  const f = fixture();
  const events = [{ type: "wait", ms: 30_000 }, { type: "click" }];
  await f.invoke("start");
  const pending = f.invoke("interact", { events }, { callId: "pending" });
  expect((await f.invoke("interact", { events: [{ type: "click" }] })).isError).toBe(true);
  expect(await f.scope.cancelToolRun(other, "pending")).toBe(false);
  expect(await f.scope.cancelToolRun(caller, "pending")).toBe(true);
  expect(await pending).toMatchObject({ errorCode: "TOOL_ABORTED", cancelled: true });
  await f.invoke("start");
  expect(await f.invoke("interact", { events }, { timeoutMs: 10 })).toMatchObject({ errorCode: "TOOL_TIMEOUT", cancelled: true });
  await f.invoke("start");
  const interrupted = f.invoke("interact", { events });
  await f.close();
  expect((await interrupted).errorCode).toBe("TOOL_PROVIDER_UNLOADED");
  expect(f.log).toEqual(["local", "closed", "local", "closed", "local", "closed"]);
});

test("backend failures stop the batch and redact errors", async () => {
  await using f = fixture();
  await f.invoke("start");
  const result = await f.invoke("interact", { events: [{ type: "move", x: 20, y: 0 }, { type: "click" }] });
  expect(result.errorCode).toBe("TOOL_EXECUTION_ERROR");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(f.log).toEqual(["local", "closed"]);
});

test("idle sessions release their source", async () => {
  await using f = fixture();
  f.config.idleTimeoutMs = 10;
  await f.invoke("start");
  await Bun.sleep(40);
  expect(f.log).toEqual(["local", "closed"]);
  expect((await f.invoke("look")).isError).toBe(true);
});

test("a caller can interrupt a running batch without sending subsequent input", async () => {
  await using f = fixture();
  const controller = new AbortController();
  await f.invoke("start");
  const pending = f.invoke("interact", {
    events: [{ type: "wait", ms: 30000 }, { type: "click" }],
  }, { signal: controller.signal });
  controller.abort();
  expect(await pending).toMatchObject({ errorCode: "TOOL_ABORTED", cancelled: true });
  expect(f.log).toEqual(["local", "closed"]);
  expect((await f.invoke("start", {}, { signal: controller.signal })).errorCode).toBe("TOOL_ABORTED");
  expect(f.log).toEqual(["local", "closed"]);
});

test("quality controls change encoding without changing input coordinates", async () => {
  const png = PNG.sync.write(new PNG({ width: 20, height: 10 }));
  await using f = fixture(png);
  await f.invoke("start");
  f.config.screenshotQuality = 75;
  const result = await f.invoke("look");
  const image = result.content.find(part => part.type === "image");
  if (!image) throw new Error("Expected a JPEG screenshot.");
  expect(image.mimeType).toBe("image/jpeg");
  expect(await new Bun.Image(Buffer.from(image.data, "base64")).metadata())
    .toMatchObject({ width: 20, height: 10, format: "jpeg" });
  f.config.screenshotQuality = 100;
  expect((await f.invoke("look")).content[1]).toEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
});

test("disabling a busy source interrupts its batch and releases its connection", async () => {
  const started = Promise.withResolvers<void>();
  let closed = false;
  const desktops = new Desktops(async () => ({
    async look() { throw new Error(); },
    async input() { started.resolve(); },
    async close() { closed = true; },
  }));
  await using f = fixture();
  const signal = new AbortController().signal;
  await desktops.execute("owner", "start", {}, f.config, signal);
  const batch = desktops.execute("owner", "interact", {
    events: [{ type: "click" }, { type: "wait", ms: 30000 }],
  }, f.config, signal);
  await started.promise;
  await desktops.disconnectDisabled({ ...f.config, sources: {} });
  await expect(batch).rejects.toThrow();
  expect(closed).toBe(true);
  await desktops.close();
});

test("unload cancels and drains a pending connection test", async () => {
  await using f = fixture();
  let aborted = false;
  const desktops = new Desktops(async (_, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    aborted = true;
    throw new Error("private connection details");
  });
  const pending = desktops.testConnection("local", f.config);
  await desktops.close();
  expect(aborted).toBe(true);
  expect(await pending).toEqual({ ok: false, text: "Connection test failed." });
});

test("the same session keeps its desktop across project moves", async () => {
  await using f = fixture();
  const session = { sessionId: "s", ownerUserId: "owner" };
  await f.invoke("start", {}, { ...session, projectId: "a", workspaceDir: "/a" });
  const moved = { ...session, projectId: "b", workspaceDir: "/b" };
  expect((await f.invoke("look", {}, moved)).isError).not.toBe(true);
  expect((await f.invoke("look", {}, { ...moved, sessionId: "other" })).isError).toBe(true);
});
