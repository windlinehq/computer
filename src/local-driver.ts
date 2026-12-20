import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Desktop, Frame, InputEvent } from "./types.js";

// Only include diagnostics safe for service logs, never arguments or stderr.
export class DriverError extends Error {}

const MAX_SCREENSHOT_BYTES = 64 * 1024 * 1024;
function readPngDimensions(png: Uint8Array): { width: number; height: number } {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (png.length < 24 || signature.some((byte, index) => png[index] !== byte)) {
    throw new DriverError("Capture did not return a valid PNG image");
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) throw new DriverError("Capture returned an empty PNG image");
  return { width, height };
}

export type Run = (command: string, args: string[], signal: AbortSignal, text?: string) => Promise<Uint8Array>;
export type Capture = Desktop["look"];
export type Send = Desktop["input"];

export function commands(env: Record<string, string>): Run {
  return async (command, args, op, text) => {
    op.throwIfAborted();
    const proc = Bun.spawn([command, ...args], {
      env, stdin: text === undefined ? "ignore" : new Blob([text]), stdout: "pipe", stderr: command === "scrot" ? "pipe" : "ignore",
    });
    const abort = () => proc.kill("SIGKILL");
    op.addEventListener("abort", abort, { once: true });
    try {
      const [code, output, stderr] = await Promise.all([
        proc.exited, new Response(proc.stdout).bytes(), proc.stderr ? new Response(proc.stderr).text() : "",
      ]);
      op.throwIfAborted();
      if (code !== 0) {
        const detail = /disk quota exceeded/i.test(stderr) ? " EDQUOT"
          : /no space left on device/i.test(stderr) ? " ENOSPC" : "";
        throw new DriverError(`${command} exit=${code} signal=${proc.signalCode ?? "none"}${detail}`);
      }
      return output;
    } finally {
      op.removeEventListener("abort", abort);
    }
  };
}

export function pngCapture(run: Run, command: string, args: string[]): Capture {
  return async op => {
    op.throwIfAborted();
    // scrot reopens /dev/stdout, which fails with Bun's socket-backed pipes.
    await using directory = await mkdtempDisposable(join(tmpdir(), "windline-capture-"));
    const path = join(directory.path, "screenshot.png");
    await run(command, [...args, path], op);
    const file = Bun.file(path);
    if (file.size > MAX_SCREENSHOT_BYTES) throw new DriverError("Screenshot exceeds the size limit.");
    const png = await file.bytes();
    op.throwIfAborted();
    return { png, ...readPngDimensions(png) };
  };
}

export function pngCaptureStdout(run: Run, command: string, args: string[]): Capture {
  return async op => {
    op.throwIfAborted();
    const png = await run(command, args, op);
    op.throwIfAborted();
    if (png.byteLength > MAX_SCREENSHOT_BYTES) throw new DriverError("Screenshot exceeds the size limit.");
    return { png, ...readPngDimensions(png) };
  };
}

export type Size = Pick<Frame, "width" | "height">;
export function checkMove(event: Extract<InputEvent, { type: "move" }>, { width, height }: Size) {
  if (!Number.isSafeInteger(event.x) || !Number.isSafeInteger(event.y)) throw new TypeError("Expected integer coordinates.");
  if (event.x < 0 || event.y < 0 || event.x >= width || event.y >= height)
    throw new RangeError(`Mouse coordinates must be within ${width}x${height}.`);
}

export function localDesktop(look: Capture, input: Send): Desktop {
  const lifetime = new AbortController();
  const operations = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    operations.add(operation);
    return operation.finally(() => operations.delete(operation));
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
