import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Desktop, InputEvent, LocalSource } from "./types.js";

const MAX_SCREENSHOT_BYTES = 64 * 1024 * 1024;
function displayEnvironment(source: LocalSource, xauthority?: string): Record<string, string> {
  const display = source.display ?? process.env.DISPLAY;
  if (!display || !/^:[0-9]+(?:\.[0-9]+)?$/.test(display)) {
    throw new Error("An X11 display must be configured");
  }
  if (xauthority !== undefined && (xauthority.length === 0 || xauthority.includes("\0"))) {
    throw new Error("The Xauthority path must be a non-empty path");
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

function readPngDimensions(png: Uint8Array): { width: number; height: number } {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (png.length < 24 || signature.some((byte, index) => png[index] !== byte)) {
    throw new Error("scrot did not return a valid PNG image");
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) throw new Error("scrot returned an empty PNG image");
  return { width, height };
}

function parseGeometry(bytes: Uint8Array): { width: number; height: number } {
  const output = new TextDecoder().decode(bytes).trim();
  const match = /^(\d+)\s+(\d+)$/.exec(output);
  if (!match) throw new Error("xdotool returned invalid display dimensions");
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error("xdotool returned invalid display dimensions");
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

export async function openX11(
  source: LocalSource,
  signal: AbortSignal,
  xauthority?: string,
): Promise<Desktop> {
  const env = displayEnvironment(source, xauthority);
  const lifetime = new AbortController();
  const operations = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    operations.add(operation);
    return operation.finally(() => operations.delete(operation));
  }

  async function run(command: "scrot" | "xdotool", args: string[], op: AbortSignal, text?: string) {
    op.throwIfAborted();
    const proc = Bun.spawn([command, ...args], {
      env, stdin: text === undefined ? "ignore" : new Blob([text]), stdout: "pipe", stderr: "ignore",
    });
    const abort = () => proc.kill("SIGKILL");
    op.addEventListener("abort", abort, { once: true });
    try {
      const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).bytes()]);
      op.throwIfAborted();
      if (code !== 0) throw new Error(`${command} failed.`);
      return output;
    } finally {
      op.removeEventListener("abort", abort);
    }
  }

  const geometry = async (op: AbortSignal) => parseGeometry(await run("xdotool", ["getdisplaygeometry"], op));
  await geometry(signal);

  async function look(op: AbortSignal) {
    op.throwIfAborted();
    // scrot reopens /dev/stdout, which fails with Bun's socket-backed pipes.
    await using directory = await mkdtempDisposable(join(tmpdir(), "windline-x11-"));
    const path = join(directory.path, "screenshot.png");
    await run("scrot", ["--silent", "--pointer", path], op);
    const file = Bun.file(path);
    if (file.size > MAX_SCREENSHOT_BYTES) throw new Error("Screenshot exceeds the size limit.");
    const png = await file.bytes();
    op.throwIfAborted();
    return { png, ...readPngDimensions(png) };
  }

  async function input(event: InputEvent, op: AbortSignal) {
    const send = (args: string[], text?: string) => run("xdotool", args, op, text);
    switch (event.type) {
      case "move": {
        if (!Number.isSafeInteger(event.x) || !Number.isSafeInteger(event.y)) throw new TypeError("Expected integer coordinates.");
        const { width, height } = await geometry(op);
        if (event.x < 0 || event.y < 0 || event.x >= width || event.y >= height)
          throw new RangeError(`Mouse coordinates must be within ${width}x${height}.`);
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
  }

  const operation = (signal: AbortSignal) => AbortSignal.any([lifetime.signal, signal]);
  return {
    look: signal => track(look(operation(signal))),
    input: (event, signal) => track(input(event, operation(signal))),
    async close() {
      lifetime.abort();
      await Promise.allSettled(operations);
    },
  };
}
