import { privateDisplay } from "./display.js";
import type { Desktop, FixedSource, Source } from "./types.js";
import { openX11 } from "./x11.js";

export type Connect = (source: FixedSource, signal: AbortSignal, provider: string) => Promise<Desktop>;

export interface DesktopInstance {
  id: string;
  attach(signal: AbortSignal): Promise<Desktop>;
  destroy?(): Promise<void>;
}

type Create = (id: string, signal: AbortSignal) => Promise<DesktopInstance>;
export type DesktopProvider =
  | { fixed: DesktopInstance; create?: never }
  | { fixed?: never; create: Create };

export function canCreate(source: Source): source is Exclude<Source, FixedSource> {
  return source.type === "virtual-desktop";
}

// Provider names scope IDs. Each attachment owns its driver connection.
export function desktopProvider(name: string, source: Source, connect: Connect): DesktopProvider {
  if (!canCreate(source)) {
    return { fixed: { id: name, attach: signal => connect(source, signal, name) } };
  }
  return {
    async create(id, signal) {
      const display = await privateDisplay(source.width ?? 1280, source.height ?? 800, signal);
      return {
        id,
        attach: signal => openX11({ type: "local", display: display.display }, signal, display.xauthority),
        destroy: display.close,
      };
    },
  };
}

export function connectionHint(source: Source): string {
  switch (source.type) {
    case "virtual-desktop": return "Check Xvfb, scrot and xdotool.";
    case "vnc": return "Check the VNC endpoint, authentication mode and credentials.";
    case "rdp": return "Check FreeRDP, Xvfb, the server certificate and credentials.";
    case "local":
      if (source.display || source.input === "xdotool") return "Check the X display, X authority, scrot and xdotool.";
      if (process.platform === "darwin") return "Check Python 3, PyObjC Quartz, Screen Recording and Accessibility permissions.";
      return "Check desktop access, scrot (X11) or grim (Wayland) and the ydotoold socket.";
  }
}

// Aliases for the host share one input queue, including :0 and :0.0.
export function inputTarget(source: Source, provider: string, id: string): string {
  if (source.type === "local") {
    const display = source.display ?? process.env.DISPLAY;
    return `local:${display?.replace(/\.0$/, "") ?? "host"}`;
  }
  if (source.type === "vnc") return `vnc:${source.host}:${source.port ?? 5900}`;
  return `${provider}/${id}`;
}
