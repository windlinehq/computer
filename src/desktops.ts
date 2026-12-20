import { setTimeout as wait } from "node:timers/promises";
import type { ToolResult } from "@windline/sdk";
import type { Input } from "./catalog.js";
import type { Config, Desktop } from "./types.js";
import { connectionHint, desktopProvider, inputTarget, type Connect, type DesktopInstance } from "./desktop-providers.js";
import { InputQueue } from "./input-queue.js";
import { DriverError } from "./local-driver.js";

function diagnostic(error: unknown) {
  if (error instanceof DriverError) return error.message;
  if (!(error instanceof Error)) return "unknown";
  // Backend messages can contain server responses, paths or input. Keep only a code and plugin frame.
  const code = "code" in error && typeof error.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
    ? error.code : "Error";
  const frame = error.stack?.match(/\b(?:x11|vnc|rdp|desktops|display|local|local-driver|macos|ydotool)\.ts:\d+:\d+/)?.[0];
  return frame ? `${code} at=${frame}` : code;
}

type Session = {
  id: number;
  source: string;
  desktopId: string;
  desktop?: Desktop;
  busy: boolean;
  lifetime: AbortController;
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
  private readonly inputs = new InputQueue();
  private readonly sessions = new Map<string, Session>();
  private readonly instances = new Map<string, { provider: string; instance: DesktopInstance }>();
  private readonly probes = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();

  private nextId = 0;

  constructor(private readonly connect: Connect, private readonly log: (message: string) => void = () => {}) {}

  private count(provider: string, id: string) {
    return [...this.sessions.values()].filter(s => s.source === provider && s.desktopId === id && s.desktop && !s.closing).length;
  }

  private list(config: Config, filter?: string) {
    const providers = Object.entries(config.sources).filter(([name]) => !filter || name === filter);
    return message(JSON.stringify(providers.map(([name, source]) => {
      const provider = desktopProvider(name, source, this.connect);
      const instances = provider.fixed ? [provider.fixed] : [...this.instances.values()]
        .filter(entry => entry.provider === name).map(entry => entry.instance);
      return {
        provider: name, default: name === config.defaultSource, canCreate: !!provider.create,
        desktops: instances.map(({ id, destroy }) => ({ id, sessions: this.count(name, id), canDestroy: !!destroy })),
      };
    })));
  }

  private async destroy(id: string) {
    const entry = this.instances.get(id);
    this.instances.delete(id);
    await entry?.instance.destroy?.();
  }

  private disconnect(owner: string, session: Session) {
    clearTimeout(session.timer);
    session.busy = true;
    return session.closing ??= Promise.resolve()
      .then(() => session.desktop?.close())
      .finally(() => this.sessions.delete(owner));
  }

  async disconnectDisabled(config: Config) {
    const closing: Promise<void>[] = [];
    for (const [owner, session] of this.sessions) {
      if (Object.hasOwn(config.sources, session.source)) continue;
      session.lifetime.abort();
      // A busy session closes in execute after its backend releases the call.
      if (!session.busy) closing.push(this.disconnect(owner, session));
    }
    for (const [id, entry] of this.instances) {
      if (!Object.hasOwn(config.sources, entry.provider)) closing.push(this.destroy(id));
    }
    await Promise.allSettled(closing);
  }

  async testConnection(source: string, config: Config) {
    if ([...this.sessions.values()].some(s => s.source === source)) {
      return { ok: false, text: "That source is busy in another session." };
    }
    const owner = "probe-" + crypto.randomUUID();
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const signal = AbortSignal.any([timeout, this.shutdown.signal]);
    const test = this.execute(owner, "start", { source }, config, signal, true).finally(async () => {
      const session = this.sessions.get(owner);
      if (session) await this.disconnect(owner, session);
    });
    this.probes.add(test);
    try {
      const result = await test;
      const detail = result.content[0];
      if (result.isError) return { ok: false, text: detail.type === "text" ? detail.text : "Connection failed." };
      const text = config.sources[source].type === "rdp"
        ? "FreeRDP opened a window and closed it. Windows sign-in may still be pending."
        : "Connected and disconnected successfully.";
      return { ok: true, text };
    } catch {
      return { ok: false, text: timeout.aborted ? "Connection timed out." : "Connection test failed." };
    } finally {
      this.probes.delete(test);
    }
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.probes);
    await Promise.allSettled(Array.from(this.sessions, ([owner, session]) => this.disconnect(owner, session)));
    await Promise.allSettled([...this.instances.keys()].map(id => this.destroy(id)));
  }

  async execute(owner: string, name: string, input: Input, config: Config, signal: AbortSignal, probe = false): Promise<ToolResult> {
    signal.throwIfAborted();
    let session = this.sessions.get(owner);
    const error = (text: string) => failure("TOOL_EXECUTION_ERROR", text);
    if (session?.busy) return error("A computer operation is already in progress. Wait for it to finish.");
    if (name === "list") return this.list(config, input.provider);
    if (name === "destroy") {
      const id = input.id!;
      const entry = this.instances.get(id);
      if (!entry?.instance.destroy || entry.provider !== input.provider) return error("Unknown or fixed desktop.");
      if ([...this.sessions.values()].some(s => s.source === input.provider && s.desktopId === id))
        return error("Stop all sessions on this desktop before destroying it.");
      await this.destroy(id);
      return message(`Destroyed desktop ${id}.`);
    }
    let instance: DesktopInstance | undefined;
    let create: ReturnType<typeof desktopProvider>["create"];
    if (name === "start") {
      const requested = input.provider ?? input.source;
      const source = config.implicitLocal && requested === "local-desktop" ? "local" : requested ?? config.defaultSource;
      if (!Object.hasOwn(config.sources, source)) return error("Choose an enabled provider.");
      const provider = desktopProvider(source, config.sources[source], this.connect);
      if (session && (session.source !== source || (input.id && input.id !== session.desktopId) ||
          (input.fresh && provider.create))) return error("Stop the current desktop before switching.");
      if (!session) {
        if (provider.fixed) {
          if (input.id && input.id !== provider.fixed.id) return error("Unknown desktop ID.");
          instance = provider.fixed;
        } else if (input.id) {
          const entry = this.instances.get(input.id);
          if (!entry || entry.provider !== source) return error("Unknown desktop ID for this provider.");
          instance = entry.instance;
        } else {
          if (!input.fresh && !probe) return error("Provide an existing desktop id or use fresh:true.");
          create = provider.create;
        }
        const desktopId = instance?.id ?? crypto.randomUUID();
        session = { id: ++this.nextId, source, desktopId, busy: true, lifetime: new AbortController() };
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

    signal = AbortSignal.any([signal, session.lifetime.signal]);
    const started = performance.now();
    const tag = `connection=${session.id} backend=${config.sources[session.source]?.type} tool=${name}`;
    let stage = "connect";
    let completed = 0;
    try {
      const reused = !!session.desktop;
      if (create) instance = await create(session.desktopId, signal);
      const desktop = session.desktop ??= await instance!.attach(signal);
      signal.throwIfAborted();
      if (name === "start") {
        this.log(`${tag} ${reused ? "reused" : "connected"}`);
        const sourceName = session.source;
        if (create && instance) {
          if (probe) {
            await this.disconnect(owner, session);
            await instance.destroy?.();
            return message("Connection test completed.");
          }
          this.instances.set(instance.id, { provider: sourceName, instance });
        }
        const count = this.count(sourceName, session.desktopId);
        const note = count === 1 ? "1 session is connected" : `${count} sessions are connected`;
        const label = sourceName === session.desktopId ? sourceName : `${sourceName} desktop ${session.desktopId}`;
        return message(`Using ${label}. ${note}. Call look for the current screen.`);
      }
      if (name === "look") {
        const quality = config.screenshotQuality;
        const jpeg = quality < 100;
        stage = "capture";
        if (desktop.lookEncoded) {
          const { data, mimeType, width, height } = await desktop.lookEncoded(quality, signal);
          signal.throwIfAborted();
          return { content: [
            { type: "text", text: `${session.source}: ${width} x ${height} pixels. Top left (0,0), bottom right (${width - 1},${height - 1}).` },
            { type: "image", data, mimeType },
          ] };
        }
        const { png, width, height } = await desktop.look(signal);
        signal.throwIfAborted();
        stage = `encode format=${jpeg ? "jpeg" : "png"} quality=${quality} size=${width}x${height} pngBytes=${png.byteLength}`;
        const data = jpeg
          ? await new Bun.Image(png).jpeg({ quality }).toBase64()
          : Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64");
        signal.throwIfAborted();
        return { content: [
          { type: "text", text: `${session.source}: ${width} x ${height} pixels. Top left (0,0), bottom right (${width - 1},${height - 1}).` },
          { type: "image", data, mimeType: jpeg ? "image/jpeg" : "image/png" },
        ] };
      }
      for (const event of input.events!) {
        if (event.type === "wait") continue;
        const invalid = desktop.validateInput?.(event);
        if (invalid) return failure("TOOL_INVALID_INPUT", invalid);
      }
      stage = "queue";
      const key = inputTarget(config.sources[session.source], session.source, session.desktopId);
      const release = await this.inputs.acquire(key, signal);
      try {
        for (const event of input.events!) {
          signal.throwIfAborted();
          stage = `input event=${completed + 1} type=${event.type}`;
          if (event.type === "wait") await wait(event.ms, undefined, { signal });
          else await desktop.input(event, signal);
          signal.throwIfAborted();
          completed++;
        }
      } finally {
        release();
      }
      return message(`Completed ${completed} events.`);
    } catch (cause) {
      const reason = !signal.aborted ? diagnostic(cause) : signal.reason === "timeout" ? "timeout" : "aborted";
      this.log(`${tag} disconnect stage=${stage} elapsedMs=${Math.round(performance.now() - started)} reason=${reason}`);
      // A failed write can leave a remote protocol mid-message. Never replay
      // the batch or reuse a connection after an uncertain outcome.
      await this.disconnect(owner, session).catch(() => {});
      if (create) await instance?.destroy?.().catch(() => {});
      signal.throwIfAborted();
      if (name === "start") {
        const hint = connectionHint(config.sources[session.source]);
        return error(`Could not start ${session.source}. ${hint}`);
      }
      const detail = name === "interact" ? ` Event ${completed + 1} failed and earlier events may have taken effect.` : "";
      return error(`Computer disconnected.${detail} Call start and look before continuing.`);
    } finally {
      if (this.sessions.get(owner) === session) {
        session.busy = false;
        session.timer = setTimeout(() => {
          this.log(`connection=${session.id} disconnect reason=idle`);
          void this.disconnect(owner, session).catch(() => {});
        }, config.idleTimeoutMs);
        session.timer.unref();
      }
    }
  }
}
