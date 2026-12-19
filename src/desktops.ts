import { setTimeout as wait } from "node:timers/promises";
import type { ToolResult } from "@windline/sdk";
import type { Input } from "./catalog.js";
import type { Config, Desktop, Source } from "./types.js";

export type Connect = (source: Source, signal: AbortSignal) => Promise<Desktop>;
type Session = {
  source: string;
  desktop?: Desktop;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
};

function message(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

export function failure(errorCode: NonNullable<ToolResult["errorCode"]>, text: string, cancelled = false): ToolResult {
  return { ...message(text), isError: true, errorCode, ...(cancelled && { cancelled }) };
}

export class Desktops {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly connect: Connect) {}

  private disconnect(owner: string, session: Session) {
    clearTimeout(session.timer);
    session.busy = true;
    return session.closing ??= Promise.resolve()
      .then(() => session.desktop?.close())
      .finally(() => this.sessions.delete(owner));
  }

  async close() {
    await Promise.allSettled(Array.from(this.sessions, ([owner, session]) => this.disconnect(owner, session)));
  }

  async execute(owner: string, name: string, input: Input, config: Config, signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    let session = this.sessions.get(owner);
    const error = (text: string) => failure("TOOL_EXECUTION_ERROR", text);
    if (session?.busy) return error("A computer operation is already in progress. Wait for it to finish.");
    if (name === "start") {
      const source = input.source ?? config.defaultSource;
      if (session && session.source !== source) return error("Stop the current computer before switching sources.");
      if (!session) {
        if ([...this.sessions.values()].some(s => s.source === source)) return error("That source is busy in another session.");
        session = { source, busy: true };
        this.sessions.set(owner, session);
      }
    }
    if (!session) return name === "stop" ? message("Already disconnected.") : error("Call start first.");
    session.busy = true;
    clearTimeout(session.timer);
    if (name === "stop") {
      await this.disconnect(owner, session);
      return message("Disconnected.");
    }

    let completed = 0;
    try {
      const source = config.sources[session.source];
      const desktop = session.desktop ??= await this.connect(source, signal);
      signal.throwIfAborted();
      if (name === "start") return message(`Using ${session.source}. Call look for the current screen.`);
      if (name === "look") {
        const { png, width, height } = await desktop.look(signal);
        signal.throwIfAborted();
        const quality = config.screenshotQuality;
        const jpeg = quality < 100;
        const data = jpeg ? await new Bun.Image(png).jpeg({ quality }).toBase64() : Buffer.from(png).toString("base64");
        signal.throwIfAborted();
        return { content: [
          { type: "text", text: `${session.source}: ${width} x ${height} pixels. Top left (0,0), bottom right (${width - 1},${height - 1}).` },
          { type: "image", data, mimeType: jpeg ? "image/jpeg" : "image/png" },
        ] };
      }
      for (const event of input.events!) {
        signal.throwIfAborted();
        if (event.type === "wait") await wait(event.ms, undefined, { signal });
        else await desktop.input(event, signal);
        completed++;
      }
      return message(`Completed ${completed} events.`);
    } catch {
      // A failed write can leave a remote protocol mid-message. Never replay
      // the batch or reuse a connection after an uncertain outcome.
      await this.disconnect(owner, session).catch(() => {});
      signal.throwIfAborted();
      if (name === "start") {
        const type = config.sources[session.source].type;
        const hint = type === "local" ? "Check the X display, X authority, scrot and xdotool."
          : type === "rdp" ? "Check FreeRDP, Xvfb, the server certificate and credentials."
          : "Check the VNC endpoint, authentication mode and credentials.";
        return error(`Could not start ${session.source}. ${hint}`);
      }
      const detail = name === "interact" ? ` Event ${completed + 1} failed and earlier events may have taken effect.` : "";
      return error(`Computer disconnected.${detail} Call start and look before continuing.`);
    } finally {
      if (this.sessions.get(owner) === session) {
        session.busy = false;
        session.timer = setTimeout(() => {
          void this.disconnect(owner, session).catch(() => {});
        }, config.idleTimeoutMs);
        session.timer.unref();
      }
    }
  }
}
