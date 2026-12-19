import { expect, test } from "bun:test";
import type { PluginContext, ToolResult } from "@windline/sdk";
import { copyFile, cp, mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PNG } from "pngjs";
import { privateDisplay } from "../src/display.js";

const root = resolve(import.meta.dir, "..");
const corePath = resolve(root, "../core/src/index.ts");
const available = await Bun.file(corePath).exists() &&
  ["Xvfb", "xdotool", "scrot", "xsetroot", "xev", "x0vncserver", "vncpasswd"].every(name => Bun.which(name));

test.skipIf(!available)("Core drives a private display through X11 and password-authenticated TigerVNC", async () => {
  const { startCore } = await import(corePath);
  await using temp = await mkdtempDisposable(join(import.meta.dir, ".core-"));
  const home = temp.path;
  const plugin = join(home, "plugins", "windline-computer");
  const fixture = join(home, "plugins", "test-client");
  await mkdir(plugin, { recursive: true });
  await mkdir(fixture);
  await copyFile(join(root, "windline.json"), join(plugin, "windline.json"));
  await cp(join(root, "src"), join(plugin, "src"), { recursive: true });
  await symlink(join(root, "node_modules"), join(plugin, "node_modules"));
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "test-client", entry: "index.js", require: ["tools@1"], provides: ["secret@1"],
  }));
  const path = join(fixture, "index.js");
  await writeFile(path, "export default {};");
  let context!: PluginContext;
  const password = crypto.randomUUID().slice(0, 8);
  const blocked = Promise.withResolvers<{ value: string }>();
  Object.assign((await import(path)).default, {
    init(ctx: PluginContext) { context = ctx; },
    scopes: { "secret@1": {
      get(_: unknown, { id }: { id: string }) {
        if (id === "blocked") return blocked.promise;
        if (id !== "fixture") throw new Error("Unknown test credential.");
        return { value: password };
      },
    } },
  });

  const x = await privateDisplay(320, 240, new AbortController().signal);
  const { display, env: isolated } = x;
  const previousAuthority = process.env.XAUTHORITY;
  process.env.XAUTHORITY = x.xauthority;
  try {
    const color = Bun.spawnSync(["xsetroot", "-solid", "#123456"], { env: isolated });
    expect(color.exitCode).toBe(0);
    const pw = Bun.spawnSync(["vncpasswd", "-f"], { env: isolated, stdin: Buffer.from(password + "\n") });
    expect(pw.exitCode).toBe(0);
    const file = join(home, "vnc-passwd");
    await writeFile(file, pw.stdout, { mode: 0o600 });
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    const vnc = Bun.spawn(["x0vncserver", "-display", display, "-interface", "127.0.0.1", "-rfbport", String(port),
      "-SecurityTypes", "VncAuth", "-PasswordFile", file], { env: isolated, stderr: "pipe", stdout: "ignore" });
    const observer = Bun.spawn(["xev", "-root", "-event", "keyboard", "-event", "button"],
      { env: isolated, stdout: "pipe", stderr: "ignore" });
    const observed = new Response(observer.stdout).text();
    try {
      await writeFile(join(home, "config.toml"), `
[windline-computer]
timeoutMs = 3000
defaultProvider = "testx"
[windline-computer.providers.testx]
type = "local-desktop"
display = "${display}"
[windline-computer.providers.testvnc]
type = "vnc-desktop"
host = "127.0.0.1"
port = ${port}
passwordSecret = "secret:fixture:test-client"
[windline-computer.providers.blocked]
type = "vnc"
host = "127.0.0.1"
port = ${port}
passwordSecret = "secret:blocked:test-client"
`);
      const core = await startCore({ home, log() {} });
      try {
        expect(core.rejected).toEqual([]);
        const invoke = async (name: string, input = {}) => {
          const result = await context.scopes.call("tools@1", "windline-computer", "invokeTool", {
            name, input, callId: crypto.randomUUID(),
          }) as ToolResult;
          if (result.isError) throw new Error(JSON.stringify(result));
          return result;
        };
        const timedOut = await context.scopes.call("tools@1", "windline-computer", "invokeTool", {
          name: "start", input: { source: "blocked" }, callId: "blocked", timeoutMs: 20,
        });
        blocked.resolve({ value: password });
        expect(timedOut).toMatchObject({ errorCode: "TOOL_TIMEOUT", cancelled: true });
        for (const [source, target] of [["testx", 20], ["testvnc", 111]] as const) {
          if (vnc.exitCode !== null) throw new Error("TigerVNC failed to start.");
          await invoke("start", { provider: source });
          for (let i = 0; i < 2; i++) {
            const result = await invoke("look");
            const image = result.content.find(part => part.type === "image");
            if (!image || image.mimeType !== "image/png") throw new Error("Missing screenshot.");
            const { data, width, height } = PNG.sync.read(Buffer.from(image.data, "base64"));
            expect([width, height]).toEqual([320, 240]);
            expect([...data.subarray(0, 4)]).toEqual([0x12, 0x34, 0x56, 255]);
          }
          await invoke("interact", { events: [
            { type: "move", x: target, y: 42 }, { type: "click" }, { type: "wait", ms: 80 },
            { type: "type", text: "fixture" }, { type: "key", keys: ["Control_L", "a"] },
          ] });
          await invoke("look");
          const pos = Bun.spawnSync(["xdotool", "getmouselocation", "--shell"], { env: isolated });
          expect(pos.stdout.toString()).toContain(`X=${target}\nY=42\n`);
          await invoke("stop");
          const history = await context.scopes.call("tools@1", "windline-computer", "listToolRuns");
          const saved = JSON.stringify(history);
          expect(saved).not.toContain(password);
          expect(saved).not.toContain("fixture");
          expect(saved).not.toContain("image/png");
        }

        const configToken = core.getRootCliToken();
        const description = await context.config.describe(configToken, "windline-computer");
        expect(description.schema.properties).toHaveProperty("disabledProviders");
        expect(description.schema.properties).not.toHaveProperty("providers");
        expect(description.actions?.map(action => action.id)).toContain("test-testvnc");
        const publicConfig = JSON.stringify(description);
        expect(publicConfig).not.toContain("127.0.0.1");
        expect(publicConfig).not.toContain("secret:fixture:test-client");
        expect(publicConfig).not.toContain(password);
        const patched = await context.config.patch(
          configToken, "windline-computer", description.revision, { screenshotQuality: 55 },
        );
        expect(patched.values.screenshotQuality).toBe(55);
      } finally {
        await core.stop();
        expect(core.unloadErrors).toEqual([]);
      }
    } finally {
      observer.kill();
      await observer.exited;
      vnc.kill();
      await vnc.exited;
    }
    const log = await observed;
    expect(log.match(/ButtonPress event/g)).toHaveLength(2);
    expect(log.match(/KeyPress event/g)).toHaveLength(18);
    expect(log.match(/keysym 0xffe3, Control_L/g)).toHaveLength(4);
  } finally {
    if (previousAuthority === undefined) delete process.env.XAUTHORITY;
    else process.env.XAUTHORITY = previousAuthority;
    await x.close();
  }
}, 15000);
