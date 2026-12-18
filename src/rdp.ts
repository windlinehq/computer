import { privateDisplay, terminate } from "./display.js";
import { openX11 } from "./x11.js";
import type { Desktop, RdpSource } from "./types.js";

function validate(source: RdpSource, password: string | undefined) {
  const { host, username, domain, width = 1280, height = 800, port = 3389 } = source;
  if (!host || /[\s/\0]/.test(host)) throw new TypeError("Invalid RDP host.");
  if (!username.trim() || /[\r\n\0]/.test(username) || (domain && /[\r\n\0]/.test(domain)))
    throw new TypeError("Invalid RDP username or domain.");
  if (!password || /[\r\n\0]/.test(password)) throw new TypeError("Invalid RDP password.");
  if (!Number.isInteger(width) || width < 640 || width > 4096) throw new RangeError("Invalid RDP width.");
  if (!Number.isInteger(height) || height < 480 || height > 2160) throw new RangeError("Invalid RDP height.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("Invalid RDP port.");
  return { host, username, domain, width, height, port, password };
}

// A window with a nonempty title on this newly created display belongs to the
// RDP client. The root itself also matches an empty search pattern.
async function waitForWindow(
  display: Awaited<ReturnType<typeof privateDisplay>>, client: Bun.Subprocess, signal: AbortSignal,
) {
  const search = Bun.spawn(["xdotool", "search", "--sync", "--onlyvisible", "--name", ".+"],
    { env: display.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const stop = () => search.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  const timeout = setTimeout(stop, 20_000);
  try {
    signal.throwIfAborted();
    const ready = await Promise.race([
      search.exited.then(code => code === 0), client.exited.then(() => false), display.exited.then(() => false),
    ]);
    signal.throwIfAborted();
    if (!ready || client.exitCode !== null || client.signalCode)
      throw new Error("FreeRDP did not open a desktop window.");
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", stop);
    await terminate(search);
  }
}

export async function openRdp(source: RdpSource, password: string | undefined, signal: AbortSignal): Promise<Desktop> {
  signal.throwIfAborted();
  const config = validate(source, password);
  const freerdp3 = Bun.which("xfreerdp3", { PATH: process.env.PATH });
  const executable = freerdp3 ?? Bun.which("xfreerdp", { PATH: process.env.PATH });
  if (!executable) throw new Error("Install xfreerdp3 or xfreerdp to use RDP sources.");
  const { host, port, username, domain, width, height } = config;
  const args = [
    `/v:${host}`, `/port:${port}`, `/u:${username}`, ...(domain ? [`/d:${domain}`] : []),
    `/size:${width}x${height}`, "/f", "/cert:deny", "-clipboard",
  ];
  // FreeRDP 3 accepts one argument per line. Older clients support a
  // credentials-only pipe. Neither command line contains the password.
  const command = freerdp3 ? [executable, "/args-from:stdin"] : [executable, ...args, "/from-stdin:force"];
  const input = freerdp3 ? [...args, `/p:${config.password}`].join("\n") : config.password;
  const display = await privateDisplay(width, height, signal);
  let client: Bun.Subprocess | undefined;
  let desktop: Desktop | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    try {
      await desktop?.close();
    } finally {
      try { if (client) await terminate(client); }
      finally { await display.close(); }
    }
  })();
  try {
    signal.throwIfAborted();
    client = Bun.spawn(command, {
      env: display.env, stdin: new Blob([input, "\n"]), stdout: "ignore", stderr: "ignore",
    });
    await waitForWindow(display, client, signal);
    desktop = await openX11({ type: "local", display: display.display }, signal, display.xauthority);
    signal.throwIfAborted();
    if (client.exitCode !== null || client.signalCode) throw new Error("FreeRDP exited before connecting.");
    void Promise.race([client.exited, display.exited]).then(close).catch(() => {});
    return { look: desktop.look, input: desktop.input, close };
  } catch (error) {
    await close();
    throw error;
  }
}
