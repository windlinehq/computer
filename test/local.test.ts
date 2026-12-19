import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localPlatform } from "../src/local.js";
import { commands, type Run } from "../src/local-driver.js";
import { chord, ydotoolInput } from "../src/ydotool.js";

const local = { type: "local" } as const;
const geometry = async () => ({ width: 320, height: 200 });

test("local routing honors explicit X displays and detects Wayland ahead of Xwayland", () => {
  expect(localPlatform(local, "linux", { DISPLAY: ":0" })).toBe("x11");
  expect(localPlatform(local, "linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" })).toBe("wayland");
  expect(localPlatform(local, "darwin", {})).toBe("macos");
  expect(localPlatform({ ...local, display: ":17" }, "linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe("x11");
  expect(() => localPlatform({ ...local, display: ":17", input: "ydotool" })).toThrow();
});

test("ydotool validates moves, key names and text before sending events", async () => {
  const calls: [string[], string | undefined][] = [];
  const run: Run = async (_, args, __, text) => { calls.push([args, text]); return new Uint8Array(); };
  const send = ydotoolInput(run, geometry);
  const op = AbortSignal.timeout(1000);
  await expect(send({ type: "move", x: 320, y: 0 }, op)).rejects.toThrow(RangeError);
  await expect(send({ type: "key", keys: ["Control_L", "constructor"] }, op)).rejects.toThrow();
  await expect(send({ type: "type", text: "🖥️" }, op)).rejects.toThrow();
  expect(calls).toHaveLength(0);
  await send({ type: "type", text: "--help\\n" }, op);
  expect(calls).toEqual([[["type", "-d", "2", "-H", "2", "-f", "-"], "--help\\n"]]);
  expect(chord(["Control_L", "Shift_L", "a"]).sequence).toEqual(["29:1", "42:1", "30:1", "30:0", "42:0", "29:0"]);
});

test("an interrupted chord attempts releases on a separate signal", async () => {
  const calls: string[][] = [];
  const controller = new AbortController();
  const send = ydotoolInput(async (_, args, signal) => {
    calls.push(args);
    controller.abort();
    signal.throwIfAborted();
    return new Uint8Array();
  }, geometry);
  await expect(send({ type: "key", keys: ["Alt_L", "Tab"] }, controller.signal)).rejects.toThrow();
  expect(calls[1]).toEqual(["key", "15:0", "56:0"]);
});

// Collect real Linux input_event datagrams without connecting to the host daemon.
test.skipIf(process.platform !== "linux" || !Bun.which("ydotool") || !Bun.which("python3"))(
  "ydotool sends the expected evdev events to a private socket", async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), "windline-ydotool-"));
    const socket = join(dir.path, "sock");
    const sink = Bun.spawn(["python3", "-u", "-c", `
import socket, struct, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
s.bind(sys.argv[1])
s.settimeout(3)
print('ready')
while True:
    kind, code, value = struct.unpack('HHi', s.recv(128)[-8:])
    if kind:
        print(kind, code, value)
    if (kind, code, value) == (1, 30, 0): break
`, socket], { stdout: "pipe", stderr: "ignore" });
    try {
      const lines = new Response(sink.stdout).text();
      const signal = AbortSignal.timeout(3000);
      while (!existsSync(socket) && sink.exitCode === null) {
        signal.throwIfAborted();
        await Bun.sleep(5);
      }
      const run = commands({ YDOTOOL_SOCKET: socket, PATH: process.env.PATH! });
      const send = ydotoolInput(run, geometry);
      await run("ydotool", ["key", "--help"], signal);
      await send({ type: "move", x: 15, y: 30 }, signal);
      await send({ type: "click", button: "right", count: 2 }, signal);
      await send({ type: "scroll", direction: "left", count: 3 }, signal);
      await send({ type: "key", keys: ["Control_L", "Return"] }, signal);
      await send({ type: "type", text: "a" }, signal);
      expect(await sink.exited).toBe(0);
      const output = await lines;
      expect(output).toContain("2 0 15\n2 1 30\n");
      expect(output).toContain("1 273 1\n1 273 0\n".repeat(2));
      expect(output).toContain("2 6 -3\n");
      expect(output).toContain("1 29 1\n1 28 1\n1 28 0\n1 29 0\n1 30 1\n1 30 0");
    } finally {
      if (sink.exitCode === null) sink.kill();
      await sink.exited;
    }
  });
