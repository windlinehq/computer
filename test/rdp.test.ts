import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtempDisposable, stat, writeFile } from "node:fs/promises";
import { join, delimiter } from "node:path";
import { openRdp } from "../src/rdp.js";
import type { RdpSource } from "../src/types.js";

const source: RdpSource = {
  type: "rdp",
  host: "127.0.0.1",
  port: 3390,
  username: "windline-test",
  domain: "TESTDOMAIN",
  width: 800,
  height: 600,
};

test("validates dimensions, port, and credentials before starting local processes", async () => {
  const controller = new AbortController();
  await expect(openRdp({ ...source, width: 639 }, "pw", controller.signal)).rejects.toThrow(RangeError);
  await expect(openRdp({ ...source, height: 479 }, "pw", controller.signal)).rejects.toThrow(RangeError);
  await expect(openRdp({ ...source, port: 65_536 }, "pw", controller.signal)).rejects.toThrow(RangeError);
  await expect(openRdp({ ...source, host: "127.0.0.1\n/p:bad" }, "pw", controller.signal)).rejects.toThrow(TypeError);
  await expect(openRdp(source, "bad\n/p:injected", controller.signal)).rejects.toThrow(TypeError);
});

const available = ["Xvfb", "scrot", "xdotool", "xmessage"].every(name => !!Bun.which(name));

async function fixture(ready: boolean) {
  const dir = await mkdtempDisposable(join(import.meta.dir, ".rdp-"));
  const executable = join(dir.path, "xfreerdp3");
  // Replace only the client. Use the installed X server and window search.
  await writeFile(executable, `#!/bin/sh
set -eu
cd "$(dirname "$0")"
printf '%s\\n' "$@" >args
cat >input
printf '%s\\n' "$$" "$DISPLAY" "$XAUTHORITY" "$HOME" >info
${ready ? "exec xmessage -title desktop -geometry 800x600+0+0 'isolated RDP fixture'" : "exec sleep 10"}
`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = dir.path + delimiter + oldPath;
  const file = (name: string) => Bun.file(join(dir.path, name));
  return {
    executable,
    file,
    async [Symbol.asyncDispose]() {
      process.env.PATH = oldPath;
      await dir.remove();
    },
  };
}

test.skipIf(!available)("FreeRDP receives credentials over stdin and opens a private desktop", async () => {
  await using f = await fixture(true);
  expect(Bun.which("xfreerdp3", { PATH: process.env.PATH })).toBe(f.executable);
  const signal = AbortSignal.timeout(4000);
  const desktop = await openRdp(source, "test password", signal);
  try {
    const [pid, display, auth, home] = (await f.file("info").text()).trim().split("\n");
    expect((await f.file("args").text()).trim()).toBe("/args-from:stdin");
    const input = (await f.file("input").text()).split("\n");
    for (const arg of ["/p:test password", "/v:127.0.0.1", "/port:3390", "/d:TESTDOMAIN", "/size:800x600", "/f", "/cert:deny", "-clipboard"])
      expect(input).toContain(arg);
    expect(display).toMatch(/^:\d+$/);
    expect((await stat(auth)).mode & 0o777).toBe(0o600);
    const frame = await desktop.look(signal);
    expect([frame.width, frame.height]).toEqual([800, 600]);
    await desktop.input({ type: "move", x: 799, y: 599 }, signal);
    await expect(desktop.input({ type: "move", x: 800, y: 599 }, signal)).rejects.toThrow(RangeError);
    await desktop.close();
    expect(existsSync(home)).toBe(false);
    expect(() => process.kill(Number(pid), 0)).toThrow();
    await expect(desktop.look(signal)).rejects.toThrow();
  } finally {
    await desktop.close();
  }
}, 8000);

test.skipIf(!available)("aborting before a window appears reaps the client and removes its authority file", async () => {
  await using f = await fixture(false);
  expect(Bun.which("xfreerdp3", { PATH: process.env.PATH })).toBe(f.executable);
  const controller = new AbortController();
  const opening = openRdp(source, "test password", controller.signal);
  const deadline = Date.now() + 3000;
  while (!(await f.file("info").exists()) && Date.now() < deadline) await Bun.sleep(10);
  controller.abort();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  const [pid, , auth] = (await f.file("info").text()).trim().split("\n");
  expect(existsSync(auth)).toBe(false);
  expect(() => process.kill(Number(pid), 0)).toThrow();
});
