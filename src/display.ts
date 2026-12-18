import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function terminate(child: Bun.Subprocess) {
  if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), 1000);
  try { await child.exited; }
  finally { clearTimeout(force); }
}

// Xvfb allocates the display atomically. Use one Xauthority record with
// FamilyWild and an empty display number, scoped to this private directory.
export async function privateDisplay(width: number, height: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const home = await mkdtemp(join(tmpdir(), "windline-display-"));
  const xauthority = join(home, "Xauthority");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, XAUTHORITY: xauthority, LANG: "C.UTF-8" };
  let server: Bun.Subprocess | undefined;
  let cleanup: Promise<void> | undefined;
  const close = () => cleanup ??= (async () => {
    try { if (server) await terminate(server); }
    finally { await rm(home, { recursive: true, force: true }); }
  })();
  try {
    const auth = Buffer.concat([
      Buffer.from([0xff, 0xff, 0, 0, 0, 0, 0, 18]), Buffer.from("MIT-MAGIC-COOKIE-1"),
      Buffer.from([0, 16]), randomBytes(16),
    ]);
    await writeFile(xauthority, auth, { mode: 0o600, flag: "wx" });
    signal.throwIfAborted();
    const child = Bun.spawn([
      "Xvfb", "-displayfd", "1", "-auth", xauthority, "-noreset", "-nolisten", "tcp",
      "-screen", "0", `${width}x${height}x24`,
    ], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    server = child;
    const reader = child.stdout.getReader();
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 5000);
    try {
      let line = "";
      while (!line.includes("\n") && line.length < 12) {
        const { value, done } = await reader.read();
        if (done) break;
        line += new TextDecoder().decode(value);
      }
      signal.throwIfAborted();
      if (!/^\d+\n$/.test(line)) throw new Error("Xvfb did not allocate a private display.");
      const display = ":" + line.trim();
      return { display, xauthority, env: { ...env, DISPLAY: display }, exited: child.exited, close };
    } finally {
      reader.releaseLock();
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
  } catch (error) {
    await close();
    throw error;
  }
}
