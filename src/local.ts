import type { Desktop, LocalSource } from "./types.js";
import { commands, DriverError, localDesktop, pngCaptureStdout, type Capture, type Size } from "./local-driver.js";
import { displayEnvironment, openX11, x11Capture, x11Geometry } from "./x11.js";
import { validateYdotool, ydotoolInput } from "./ydotool.js";

export function localPlatform(source: LocalSource, platform = process.platform, env = process.env) {
  // uinput targets the host seat. Never use it for a separately selected X display.
  if (source.display) {
    if (source.input === "ydotool") throw new DriverError("ydotool cannot target a specific X display.");
    return "x11";
  }
  if (source.input === "xdotool") return "x11";
  if (platform === "darwin" && !source.input) return "macos";
  if (platform !== "linux") throw new DriverError("Unsupported local desktop platform.");
  return env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland" ? "wayland" : "x11";
}

export async function openLocal(source: LocalSource, signal: AbortSignal): Promise<Desktop> {
  signal.throwIfAborted();
  const platform = localPlatform(source);
  if (platform === "macos") {
    const { openMac } = await import("./macos.js");
    return openMac(signal);
  }
  if (source.display || source.input === "xdotool") return openX11(source, signal);
  const env: Record<string, string> = platform === "x11" ? displayEnvironment(source) : { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  for (const name of ["XDG_RUNTIME_DIR", "WAYLAND_DISPLAY", "YDOTOOL_SOCKET"]) {
    if (process.env[name]) env[name] = process.env[name]!;
  }
  const run = commands(env);
  try {
    // ydotool 1.x connects to the daemon even for command help, without sending input.
    await run("ydotool", ["key", "--help"], signal);
  } catch (error) {
    signal.throwIfAborted();
    if (platform === "x11" && !source.input) return openX11(source, signal);
    throw error;
  }
  let capture: Capture;
  let geometry: (signal: AbortSignal) => Promise<Size>;
  let size: Size | undefined;
  if (platform === "wayland") {
    if (!Bun.which("grim")) throw new DriverError("Wayland capture requires grim.");
    capture = pngCaptureStdout(run, "grim", ["-c", "-s", "1", "-"]);
    geometry = capture;
  } else {
    if (!Bun.which("scrot")) throw new DriverError("X11 capture requires scrot.");
    capture = x11Capture(run);
    geometry = Bun.which("xdotool") ? x11Geometry(run) : capture;
    if (geometry !== capture) size = await geometry(signal);
  }
  // Capture-only drivers learn the desktop bounds from the most recent frame.
  const look: Capture = async op => {
    const frame = await capture(op);
    size = { width: frame.width, height: frame.height };
    return frame;
  };
  const bounds = geometry === capture
    ? async (op: AbortSignal) => size ?? await look(op)
    : async (op: AbortSignal, x?: number, y?: number) => {
        if (size && x !== undefined && y !== undefined
            && (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0
              || (x < size.width && y < size.height))) {
          return size;
        }
        size = await geometry(op);
        return size;
      };
  return { ...localDesktop(look, ydotoolInput(run, bounds)), validateInput: validateYdotool };
}
