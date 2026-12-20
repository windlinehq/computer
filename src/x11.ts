import { join } from "node:path";
import type { Desktop, InputEvent, LocalSource } from "./types.js";
import { commands, checkMove, DriverError, localDesktop, pngCapture, type Capture, type Run, type Send, type Size } from "./local-driver.js";

export function displayEnvironment(source: LocalSource, xauthority?: string): Record<string, string> {
  const display = source.display ?? process.env.DISPLAY;
  if (!display || !/^:[0-9]+(?:\.[0-9]+)?$/.test(display)) {
    throw new DriverError("An X11 display must be configured");
  }
  if (xauthority !== undefined && (xauthority.length === 0 || xauthority.includes("\0"))) {
    throw new DriverError("The Xauthority path must be a non-empty path");
  }

  const env: Record<string, string> = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    DISPLAY: display,
  };
  const authority =
    xauthority ??
    (process.env.XAUTHORITY || (process.env.HOME ? join(process.env.HOME, ".Xauthority") : undefined));
  if (authority) env.XAUTHORITY = authority;
  return env;
}

function parseGeometry(bytes: Uint8Array): { width: number; height: number } {
  const output = new TextDecoder().decode(bytes).trim();
  const match = /^(\d+)\s+(\d+)$/.exec(output);
  if (!match) throw new DriverError("xdotool returned invalid display dimensions");
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new DriverError("xdotool returned invalid display dimensions");
  }
  return { width, height };
}

function keySequence(keys: string[]): string {
  if (keys.length === 0 || keys.length > 16) {
    throw new RangeError("A key event must include between 1 and 16 key names");
  }
  for (const key of keys) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) {
      throw new TypeError(`Unsupported X11 key name: ${key}`);
    }
  }
  return keys.join("+");
}

export function x11Geometry(run: Run) {
  return async (signal: AbortSignal) => parseGeometry(await run("xdotool", ["getdisplaygeometry"], signal));
}

export function x11Capture(run: Run) {
  return pngCapture(run, "scrot", ["--silent", "--pointer"]);
}

function x11Input(
  run: Run,
  geometry: (event: Extract<InputEvent, { type: "move" }>, op: AbortSignal) => Promise<Size>,
): Send {
  return async (event, op) => {
    const send = (args: string[], text?: string) => run("xdotool", args, op, text);
    switch (event.type) {
      case "move": {
        checkMove(event, await geometry(event, op));
        // --sync would wait forever when the pointer is already there.
        await send(["mousemove", String(event.x), String(event.y)]);
        break;
      }
      case "click":
      case "scroll": {
        const button = event.type === "click"
          ? { left: "1", middle: "2", right: "3" }[event.button ?? "left"]
          : { up: "4", down: "5", left: "6", right: "7" }[event.direction];
        await send(["click", "--repeat", String(event.count ?? 1), button]);
        break;
      }
      case "key":
        await send(["key", "--clearmodifiers", keySequence(event.keys)]);
        break;
      case "type":
        await send(["type", "--clearmodifiers", "--delay", "0", "--file", "-"], event.text);
        break;
    }
  };
}

export async function openX11(
  source: LocalSource,
  signal: AbortSignal,
  xauthority?: string,
): Promise<Desktop> {
  const run = commands(displayEnvironment(source, xauthority));
  const queryGeometry = x11Geometry(run);
  let cachedSize = await queryGeometry(signal);
  const capture = x11Capture(run);
  const look: Capture = async (op) => {
    const frame = await capture(op);
    cachedSize = { width: frame.width, height: frame.height };
    return frame;
  };
  const geometry = async (event: Extract<InputEvent, { type: "move" }>, op: AbortSignal): Promise<Size> => {
    if (!Number.isSafeInteger(event.x) || !Number.isSafeInteger(event.y) || event.x < 0 || event.y < 0
        || (event.x < cachedSize.width && event.y < cachedSize.height)) {
      return cachedSize;
    }
    cachedSize = await queryGeometry(op);
    return cachedSize;
  };
  return localDesktop(look, x11Input(run, geometry));
}
