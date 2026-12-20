import { join } from "node:path";
import { commands, DriverError, localDesktop, pngCapture, checkMove, type Size } from "./local-driver.js";
import type { Desktop, InputEvent } from "./types.js";

class QuartzWorker {
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private decoder = new TextDecoder();
  private buffered = "";
  private closed = false;
  private queue = Promise.resolve();

  constructor(private readonly env: Record<string, string>) {}

  private ensureStarted() {
    if (this.closed) throw new DriverError("python3 closed");
    if (this.proc && this.proc.exitCode === null) return this.proc;
    this.proc = Bun.spawn(["python3", "-u", join(import.meta.dir, "quartz.py"), "--loop"], {
      env: this.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    this.reader = this.proc.stdout.getReader();
    this.buffered = "";
    return this.proc;
  }

  private killProc() {
    const proc = this.proc;
    const reader = this.reader;
    this.proc = undefined;
    this.reader = undefined;
    this.buffered = "";
    if (reader) void reader.cancel().catch(() => {});
    if (proc) {
      try {
        proc.stdin.end();
      } catch {
        // Ignore if already closed.
      }
      if (proc.exitCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore if already exited.
        }
      }
    }
  }

  private async readLine(proc: Bun.Subprocess<"pipe", "pipe", "ignore">, op: AbortSignal): Promise<string> {
    const reader = this.reader!;
    while (true) {
      const nl = this.buffered.indexOf("\n");
      if (nl >= 0) {
        const line = this.buffered.slice(0, nl);
        this.buffered = this.buffered.slice(nl + 1);
        return line;
      }
      op.throwIfAborted();
      const onAbort = () => this.killProc();
      op.addEventListener("abort", onAbort, { once: true });
      try {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (error) {
          op.throwIfAborted();
          throw error;
        }
        op.throwIfAborted();
        if (chunk.done) {
          const code = await proc.exited;
          throw new DriverError(`python3 exit=${code} signal=${proc.signalCode ?? "none"}`);
        }
        this.buffered += this.decoder.decode(chunk.value, { stream: true });
      } finally {
        op.removeEventListener("abort", onAbort);
      }
    }
  }

  send(event: InputEvent | { type: "probe" }, op: AbortSignal): Promise<void> {
    const run = async () => {
      op.throwIfAborted();
      const proc = this.ensureStarted();
      const payload = JSON.stringify(event) + "\n";
      try {
        proc.stdin.write(payload);
        await proc.stdin.flush();
      } catch {
        this.killProc();
        op.throwIfAborted();
        throw new DriverError("python3 exit=1 signal=none");
      }
      const line = await this.readLine(proc, op);
      op.throwIfAborted();
      let parsed: { ok?: unknown };
      try {
        parsed = JSON.parse(line) as { ok?: unknown };
      } catch {
        this.killProc();
        throw new DriverError("python3 exit=1 signal=none");
      }
      if (parsed.ok !== true) throw new DriverError("python3 exit=1 signal=none");
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  close() {
    this.closed = true;
    this.killProc();
  }
}

// Keep native APIs and their permissions in a helper process. No event data in argv.
export async function openMac(signal: AbortSignal): Promise<Desktop> {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" };
  const run = commands(env);
  const worker = new QuartzWorker(env);
  try {
    await worker.send({ type: "probe" }, signal);
  } catch (error) {
    worker.close();
    throw error;
  }
  const capture = pngCapture(run, "/usr/sbin/screencapture", ["-x", "-C", "-m", "-t", "png"]);
  let size: Size | undefined;
  async function look(op: AbortSignal) {
    const frame = await capture(op);
    size = { width: frame.width, height: frame.height };
    return frame;
  }
  const desktop = localDesktop(look, async (event, op) => {
    if (event.type === "move") {
      const { width, height } = size ?? await look(op);
      checkMove(event, { width, height });
      // Quartz uses logical points, including on Retina screens.
      event = { type: "move", x: event.x / width, y: event.y / height };
    }
    await worker.send(event, op);
  });
  return {
    ...desktop,
    async close() {
      await desktop.close();
      worker.close();
    },
  };
}
