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
  const diagnostics: string[] = [];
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
  }, message => diagnostics.push(message)));
  let id = 0;
  const invoke = (name: string, input: unknown = {}, request: Partial<ToolInvocationRequest> = {}) =>
    provider.scope.invokeTool(caller, { name, input, callId: String(++id), ...request });
  return { ...provider, diagnostics, invoke, config, log, [Symbol.asyncDispose]: provider.close };
}

test("catalog, live default and native-size image content", async () => {
  await using f = fixture();
  expect((await f.scope.listTools(caller)).map(t => t.name)).toEqual(["start", "look", "interact", "stop"]);
  expect((await f.scope.listTools(caller, { prefix: "int", tags: ["computer"] }))).toHaveLength(1);
  f.config.defaultSource = "other";
  expect((await f.scope.getTool(caller, "start"))?.inputSchema).toMatchObject({ properties: { provider: { default: "other" } } });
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

test("sessions share a source with independent connections and an updated count", async () => {
  await using f = fixture();
  expect((await f.invoke("start", { source: "constructor" })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect((await f.invoke("start", { password: "no" })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect((await f.invoke("start", {}, { delegation: "proof", ownerUserId: "other" })).errorCode).toBe("TOOL_PERMISSION_DENIED");
  await f.invoke("start");
  await f.invoke("start");
  expect((await f.invoke("start", { source: "other" })).isError).toBe(true);
  expect((await f.invoke("look", {}, { sessionId: "unrelated" })).isError).toBe(true);
  const second = { sessionId: "unrelated" };
  const count = async (request = {}) => (await f.invoke("start", {}, request)).content[0];
  expect(await count()).toMatchObject({ text: expect.stringContaining("1 session is connected") });
  expect(await count(second)).toMatchObject({ text: expect.stringContaining("2 sessions are connected") });
  expect(await count()).toMatchObject({ text: expect.stringContaining("2 sessions are connected") });
  await f.scope.invokeTool(other, { callId: "other", name: "stop", input: {} });
  expect(f.log).toEqual(["local", "local"]);
  await f.invoke("stop");
  expect((await f.invoke("look", {}, second)).isError).toBeFalsy();
  expect(await count(second)).toMatchObject({ text: expect.stringContaining("1 session is connected") });
  expect(f.log).toEqual(["local", "local", "closed"]);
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
  expect(f.diagnostics.join(" ")).not.toContain("private");
  expect(f.diagnostics[1]).toContain("connection=1 backend=local tool=interact disconnect stage=input event=1 type=move");
  expect(f.log).toEqual(["local", "closed"]);
});

test("capture errors identify the failing stage without logging paths", async () => {
  await using f = fixture();
  const messages: string[] = [];
  const desktops = new Desktops(async () => ({
    async look() { throw Object.assign(new Error("private path"), { code: "EDQUOT" }); },
    async input() {},
    async close() {},
  }), message => messages.push(message));
  const signal = new AbortController().signal;
  await desktops.execute("owner", "start", {}, f.config, signal);
  await desktops.execute("owner", "look", {}, f.config, signal);
  expect(messages[1]).toContain("tool=look disconnect stage=capture");
  expect(messages[1]).toContain("reason=EDQUOT");
  expect(messages[1]).not.toContain("private");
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

test("fixed providers always resolve to one desktop and reject destruction", async () => {
  await using f = fixture();
  f.config.sources.scratch = { type: "virtual-desktop" };
  const provider = "local";
  expect((await f.invoke("start", { provider, id: "missing" })).isError).toBe(true);
  expect((await f.invoke("start", { provider, fresh: true, id: provider })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect((await f.invoke("start", { provider, source: provider })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect((await f.invoke("start", { provider, fresh: true })).isError).toBeFalsy();
  expect((await f.invoke("start", { provider, id: provider })).isError).toBeFalsy();
  await f.invoke("stop");
  expect((await f.invoke("destroy", { provider, id: provider })).isError).toBe(true);
  expect(f.log).toEqual(["local", "closed"]);
});

test.skipIf(!["Xvfb", "xdotool", "scrot"].every(tool => Bun.which(tool)))(
  "virtual desktops survive detachment, share by ID and are destroyed independently", async () => {
    await using f = fixture();
    const provider = "lab";
    f.config.sources.lab = f.config.sources.spare = { type: "virtual-desktop", width: 640, height: 480 };
    const list = async () => {
      const part = (await f.invoke("list", { provider })).content[0];
      if (part.type !== "text") throw new Error("Missing list");
      return JSON.parse(part.text)[0].desktops;
    };
    const second = { sessionId: "second" };
    expect((await f.invoke("start", { provider })).isError).toBe(true);
    expect((await f.invoke("start", { provider, fresh: true })).isError).toBeFalsy();
    const [{ id }] = await list();
    expect((await f.invoke("start", { provider: "spare", id }, second)).isError).toBe(true);
    expect((await f.invoke("start", { provider, id }, second)).isError).toBeFalsy();
    expect(await list()).toEqual([{ id, sessions: 2, canDestroy: true }]);
    await f.invoke("stop");
    expect((await f.invoke("destroy", { provider, id })).isError).toBe(true);
    await f.invoke("stop", {}, second);
    expect((await f.invoke("start", { provider, fresh: true })).isError).toBeFalsy();
    const [, other] = await list();
    expect(other.id).not.toBe(id);
    expect((await f.invoke("start", { provider, id }, second)).isError).toBeFalsy();
    expect((await f.invoke("look", {}, second)).content[0]).toMatchObject({ text: expect.stringContaining("640 x 480") });
    await f.invoke("stop", {}, second);
    expect((await f.invoke("destroy", { provider, id })).isError).toBeFalsy();
    expect(await list()).toEqual([other]);
    expect((await f.invoke("start", { provider, id }, second)).isError).toBe(true);
    expect((await f.invoke("look")).isError).toBeFalsy();
  });

test("input batches serialize per desktop, reads and independent desktops stay available", async () => {
  await using f = fixture();
  const first = { sessionId: "first" }, second = { sessionId: "second" }, third = { sessionId: "third" };
  await f.invoke("start", {}, first);
  await f.invoke("start", {}, second);
  await f.invoke("start", {}, third);
  await f.invoke("start", { provider: "other" });
  const type = (text: string): InputEvent => ({ type: "type", text });
  const batch = f.invoke("interact", { events: [type("begin"), { type: "wait", ms: 150 }, type("end")] }, first);
  const cancelled = f.invoke("interact", { events: [type("cancelled")] }, { ...second, timeoutMs: 15 });
  const next = f.invoke("interact", { events: [type("next")] }, third);
  expect((await cancelled).errorCode).toBe("TOOL_TIMEOUT");
  expect((await f.invoke("interact", { events: [type("independent")] })).isError).toBeFalsy();
  await f.invoke("start", {}, second);
  expect((await f.invoke("look", {}, second)).isError).toBeFalsy();
  expect(f.log).not.toContainEqual(type("end"));
  expect((await batch).isError).toBeFalsy();
  expect((await next).isError).toBeFalsy();
  expect(f.log.filter(e => typeof e !== "string")).toEqual([type("begin"), type("independent"), type("end"), type("next")]);
});

test("the same session keeps its desktop across project moves", async () => {
  await using f = fixture();
  const session = { sessionId: "s", ownerUserId: "owner" };
  await f.invoke("start", {}, { ...session, projectId: "a", workspaceDir: "/a" });
  const moved = { ...session, projectId: "b", workspaceDir: "/b" };
  expect((await f.invoke("look", {}, moved)).isError).not.toBe(true);
  expect((await f.invoke("look", {}, { ...moved, sessionId: "other" })).isError).toBe(true);
});
