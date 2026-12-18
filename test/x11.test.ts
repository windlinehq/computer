import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openX11 } from "../src/x11.js";
import { privateDisplay } from "../src/display.js";
import type { Desktop } from "../src/types.js";

const requiredBinaries = ["Xvfb", "scrot", "xdotool"];
const missingBinaries = requiredBinaries.filter((binary) => Bun.which(binary) === null);

describe.skipIf(missingBinaries.length > 0)("X11 desktop backend", () => {
  let xvfb: Awaited<ReturnType<typeof privateDisplay>>;
  let desktop: Desktop;

  beforeAll(async () => {
    const signal = new AbortController().signal;
    xvfb = await privateDisplay(320, 240, signal);
    desktop = await openX11({ type: "local", display: xvfb.display }, signal, xvfb.xauthority);
  });

  afterAll(async () => {
    await desktop?.close();
    await xvfb?.close();
  });

  test("captures a PNG from the private display", async () => {
    const frame = await desktop.look(new AbortController().signal);
    expect(frame.width).toBe(320);
    expect(frame.height).toBe(240);
    expect(Array.from(frame.png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  });

  test("sends key names, text, clicks and scrolls", async () => {
    const signal = new AbortController().signal;
    await desktop.input({ type: "key", keys: ["Control_L", "Tab"] }, signal);
    await desktop.input({ type: "key", keys: ["Return", "Escape", "BackSpace"] }, signal);
    await desktop.input({ type: "type", text: "isolated x11 test" }, signal);
    await desktop.input({ type: "click", button: "left", count: 2 }, signal);
    await desktop.input({ type: "scroll", direction: "down", count: 2 }, signal);
  });

  test("validates coordinates against the X11 display", async () => {
    const signal = new AbortController().signal;
    await desktop.input({ type: "move", x: 319, y: 239 }, signal);
    await desktop.input({ type: "move", x: 319, y: 239 }, signal);
    await expect(desktop.input({ type: "move", x: 320, y: 0 }, signal)).rejects.toThrow(RangeError);
    await expect(desktop.input({ type: "move", x: -1, y: 0 }, signal)).rejects.toThrow(RangeError);
    await expect(desktop.input({ type: "move", x: 1.5, y: 0 }, signal)).rejects.toThrow(TypeError);
  });

  test("honors an already aborted operation signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(desktop.look(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  test("stops an active typing command when its signal is aborted", async () => {
    const controller = new AbortController();
    const operation = desktop.input(
      { type: "type", text: "x".repeat(100_000) },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 10);
    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
    await expect(desktop.look(new AbortController().signal)).resolves.toMatchObject({
      width: 320,
      height: 240,
    });
  });
});
