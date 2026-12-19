import { join } from "node:path";
import { commands, localDesktop, pngCapture, checkMove, type Size } from "./local-driver.js";
import type { Desktop, InputEvent } from "./types.js";

// Keep native APIs and their permissions in a helper process. No event data in argv.
export async function openMac(signal: AbortSignal): Promise<Desktop> {
  const run = commands({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" });
  const quartz = (event: InputEvent | { type: "probe" }, op: AbortSignal) =>
    run("python3", [join(import.meta.dir, "quartz.py")], op, JSON.stringify(event));
  await quartz({ type: "probe" }, signal);
  const capture = pngCapture(run, "/usr/sbin/screencapture", ["-x", "-C", "-m", "-t", "png"]);
  let size: Size | undefined;
  async function look(op: AbortSignal) {
    const frame = await capture(op);
    size = { width: frame.width, height: frame.height };
    return frame;
  }
  return localDesktop(look, async (event, op) => {
    if (event.type === "move") {
      const { width, height } = size ?? await look(op);
      checkMove(event, { width, height });
      // Quartz uses logical points, including on Retina screens.
      event = { type: "move", x: event.x / width, y: event.y / height };
    }
    await quartz(event, op);
  });
}
