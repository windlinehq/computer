import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { privateDisplay } from "../src/display.js";

test.skipIf(!Bun.which("Xvfb") || !Bun.which("xdotool"))("Xvfb accepts only clients with its cookie and removes it on close", async () => {
  const controller = new AbortController();
  const server = await privateDisplay(640, 480, controller.signal);
  try {
    const geometry = (env: Record<string, string>) => Bun.spawnSync(["xdotool", "getdisplaygeometry"], { env });
    expect(geometry({ ...server.env, XAUTHORITY: "/dev/null" }).exitCode).not.toBe(0);
    expect(geometry(server.env).stdout.toString().trim()).toBe("640 480");
  } finally {
    await Promise.all([server.close(), server.close()]);
  }
  expect(existsSync(server.env.HOME)).toBe(false);
  controller.abort();
  await expect(privateDisplay(640, 480, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});
