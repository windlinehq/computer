import { createCipheriv } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { PNG } from "pngjs";
import type { Desktop, Frame, InputEvent, VncSource } from "./types.js";

const MAX_PIXELS = 16_777_216;
const MAX_CUT_TEXT = 16 * 1024 * 1024;
const MAX_BUFFERED = MAX_PIXELS * 4 + 1024 * 1024;

function abortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(reason === undefined ? "VNC operation aborted" : String(reason));
}

class ByteReader {
  private chunks: Uint8Array[] = [];
  private length = 0;
  private failure: Error | undefined;
  private readonly waiters = new Set<() => void>();

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      if (this.length + chunk.length > MAX_BUFFERED) {
        this.fail(new Error("VNC server sent too much buffered data"));
        socket.destroy();
        return;
      }
      this.chunks.push(new Uint8Array(chunk));
      this.length += chunk.length;
      this.wake();
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("end", () => this.fail(new Error("VNC server closed the connection")));
    socket.on("close", () => this.fail(new Error("VNC connection closed")));
  }

  async read(size: number, signal: AbortSignal): Promise<Uint8Array> {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid VNC message size");
    while (this.length < size) {
      signal.throwIfAborted();
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.waiters.delete(onData);
          reject(abortError(signal.reason));
        };
        const onData = () => {
          signal.removeEventListener("abort", onAbort);
          this.waiters.delete(onData);
          resolve();
        };
        this.waiters.add(onData);
        signal.addEventListener("abort", onAbort, { once: true });
        if (this.length >= size || this.failure) onData();
      });
    }
    if (this.failure && this.length < size) throw this.failure;

    const result = new Uint8Array(size);
    let written = 0;
    while (written < size) {
      const head = this.chunks[0]!;
      const count = Math.min(head.length, size - written);
      result.set(head.subarray(0, count), written);
      written += count;
      this.length -= count;
      if (count === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(count);
    }
    return result;
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.wake();
  }

  private wake(): void {
    for (const waiter of this.waiters) waiter();
  }
}

function throwIfAborted(signal: AbortSignal): void {
  signal.throwIfAborted();
}

function write(socket: Socket, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    socket.write(bytes, (error) => {
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else if (signal.aborted) reject(abortError(signal.reason));
      else resolve();
    });
  });
}

function u16(value: number): Uint8Array {
  return Uint8Array.of((value >>> 8) & 255, value & 255);
}

function u32(value: number): Uint8Array {
  return Uint8Array.of((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
}

function number16(bytes: Uint8Array, offset = 0): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function number32(bytes: Uint8Array, offset = 0): number {
  return ((bytes[offset]! * 0x1000000) + (bytes[offset + 1]! << 16) + (bytes[offset + 2]! << 8) + bytes[offset + 3]!) >>> 0;
}

function joined(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function safeDimensions(width: number, height: number): void {
  if (width < 1 || height < 1 || width > 16_384 || height > 16_384 || width * height > MAX_PIXELS) {
    throw new Error(`Unsafe VNC framebuffer size ${width}x${height}`);
  }
}

async function readText(reader: ByteReader, signal: AbortSignal): Promise<string> {
  const length = number32(await reader.read(4, signal));
  if (length > 4096) throw new Error("VNC server sent an oversized error message");
  return new TextDecoder().decode(await reader.read(length, signal));
}

async function readSecurityResult(reader: ByteReader, signal: AbortSignal, hasReason: boolean): Promise<void> {
  const result = number32(await reader.read(4, signal));
  if (result === 0) return;
  const reason = hasReason ? await readText(reader, signal) : "";
  throw new Error(`VNC authentication failed${reason ? `: ${reason}` : ""}`);
}

function reverseBits(byte: number): number {
  let out = 0;
  for (let bit = 0; bit < 8; bit++) out |= ((byte >>> bit) & 1) << (7 - bit);
  return out;
}

function vncResponse(password: string, challenge: Uint8Array): Uint8Array {
  const source = new TextEncoder().encode(password).subarray(0, 8);
  const key = new Uint8Array(8);
  for (let i = 0; i < source.length; i++) key[i] = reverseBits(source[i]!);
  const cipher = createCipheriv("des-ecb", Buffer.from(key), null);
  cipher.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([cipher.update(Buffer.from(challenge)), cipher.final()]));
}

function pixelFormat(bytes: Uint8Array): PixelFormat {
  const bits = bytes[0]!;
  const depth = bytes[1]!;
  const bigEndian = bytes[2] !== 0;
  const trueColor = bytes[3] !== 0;
  const redMax = number16(bytes, 4);
  const greenMax = number16(bytes, 6);
  const blueMax = number16(bytes, 8);
  const redShift = bytes[10]!;
  const greenShift = bytes[11]!;
  const blueShift = bytes[12]!;
  if (![8, 16, 32].includes(bits) || depth < 1 || depth > bits || !trueColor || !redMax || !greenMax || !blueMax) {
    throw new Error("VNC server uses an unsupported pixel format");
  }
  for (const [max, shift] of [[redMax, redShift], [greenMax, greenShift], [blueMax, blueShift]]) {
    if (Math.ceil(Math.log2(max + 1)) + shift > bits) throw new Error("VNC server sent an invalid pixel format");
  }
  return { bytesPerPixel: bits / 8, bigEndian, redMax, greenMax, blueMax, redShift, greenShift, blueShift };
}

interface PixelFormat {
  bytesPerPixel: number;
  bigEndian: boolean;
  redMax: number;
  greenMax: number;
  blueMax: number;
  redShift: number;
  greenShift: number;
  blueShift: number;
}

const KEY_NAMES: Record<string, number> = {
  backspace: 0xff08, tab: 0xff09, enter: 0xff0d, return: 0xff0d, escape: 0xff1b, esc: 0xff1b,
  insert: 0xff63, delete: 0xffff, home: 0xff50, end: 0xff57, pageup: 0xff55, page_up: 0xff55, pagedown: 0xff56, page_down: 0xff56,
  left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, space: 0x20,
  shift: 0xffe1, lshift: 0xffe1, shift_l: 0xffe1, rshift: 0xffe2, shift_r: 0xffe2,
  control: 0xffe3, ctrl: 0xffe3, control_l: 0xffe3, control_r: 0xffe4,
  alt: 0xffe9, alt_l: 0xffe9, alt_r: 0xffea, meta: 0xffe7, meta_l: 0xffe7,
  meta_r: 0xffe8, super: 0xffeb, super_l: 0xffeb, super_r: 0xffec, capslock: 0xffe5,
};
for (let i = 1; i <= 12; i++) KEY_NAMES[`f${i}`] = 0xffbd + i;

function keysym(key: string): { symbol: number; shift: boolean } {
  const normalized = key.toLowerCase();
  if (Object.hasOwn(KEY_NAMES, normalized)) return { symbol: KEY_NAMES[normalized]!, shift: false };
  if (/^0x[0-9a-f]{1,8}$/i.test(key)) return { symbol: Number.parseInt(key.slice(2), 16) >>> 0, shift: false };
  const chars = [...key];
  if (chars.length !== 1) throw new Error(`Unsupported VNC key: ${key}`);
  const char = chars[0]!;
  if (char === "\n" || char === "\r") return { symbol: 0xff0d, shift: false };
  if (char === "\t") return { symbol: 0xff09, shift: false };
  if (char === "\b") return { symbol: 0xff08, shift: false };
  if (char >= "A" && char <= "Z") return { symbol: char.toLowerCase().codePointAt(0)!, shift: true };
  const shifted = "!@#$%^&*()_+{}|:\"<>?~";
  const base = "1234567890-=[]\\;',./`";
  const index = shifted.indexOf(char);
  if (index >= 0) return { symbol: base[index]!.codePointAt(0)!, shift: true };
  const point = char.codePointAt(0)!;
  return { symbol: point <= 0xff ? point : (0x01000000 | point) >>> 0, shift: false };
}

class VncDesktop implements Desktop {
  private width: number;
  private height: number;
  private pixels: Uint8Array;
  private queue = Promise.resolve();
  private closed = false;

  constructor(
    private readonly socket: Socket,
    private readonly reader: ByteReader,
    private readonly format: PixelFormat,
    width: number,
    height: number,
  ) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8Array(width * height * 4);
  }

  look(signal: AbortSignal): Promise<Frame> {
    return this.enqueue(async () => {
      this.assertUsable(signal);
      // Request a full update even for a static screen. An incremental
      // request may remain pending indefinitely until a pixel changes.
      const request = () => write(this.socket, joined(
        Uint8Array.of(3, 0), u16(0), u16(0), u16(this.width), u16(this.height),
      ), signal);
      await request();
      while (true) {
        this.assertUsable(signal);
        const type = (await this.reader.read(1, signal))[0]!;
        if (type === 0) {
          if (await this.readUpdate(signal)) {
            // DesktopSize can be the only rectangle. The new framebuffer
            // has no pixels until the server answers a fresh request.
            await request();
            continue;
          }
          const image = new PNG({ width: this.width, height: this.height, colorType: 6 });
          image.data.set(this.pixels);
          const png = PNG.sync.write(image);
          return { png: new Uint8Array(png), width: this.width, height: this.height };
        }
        if (type === 1) {
          const count = number16(await this.reader.read(5, signal), 3);
          await this.reader.read(count * 6, signal);
        } else if (type === 2) {
          continue;
        } else if (type === 3) {
          await this.reader.read(3, signal);
          const length = number32(await this.reader.read(4, signal));
          if (length > MAX_CUT_TEXT) throw new Error("VNC clipboard message is too large");
          await this.reader.read(length, signal);
        } else {
          throw new Error(`Unsupported VNC server message ${type}`);
        }
      }
    }, signal);
  }

  input(event: InputEvent, signal: AbortSignal): Promise<void> {
    return this.enqueue(async () => {
      this.assertUsable(signal);
      if (event.type === "move") {
        await this.pointer(0, event.x, event.y, signal);
      } else if (event.type === "click") {
        const button = { left: 1, middle: 2, right: 4 }[event.button ?? "left"];
        await this.clickPointer(button, event.count ?? 1, signal);
      } else if (event.type === "scroll") {
        const mask = { up: 8, down: 16, left: 32, right: 64 }[event.direction];
        await this.clickPointer(mask, event.count ?? 1, signal);
      } else if (event.type === "key") {
        const mapped = event.keys.map(keysym);
        const pressed: number[] = [];
        const press = async (symbol: number) => {
          if (pressed.includes(symbol)) return;
          await this.key(symbol, true, signal);
          pressed.push(symbol);
        };
        try {
          for (const key of mapped) {
            if (key.shift) await press(0xffe1);
            await press(key.symbol);
          }
        } finally {
          for (const symbol of pressed.reverse()) await this.key(symbol, false, signal);
        }
      } else if (event.type === "type") {
        for (const char of event.text) {
          const mapped = keysym(char);
          if (mapped.shift) await this.key(0xffe1, true, signal);
          try {
            await this.key(mapped.symbol, true, signal);
            await this.key(mapped.symbol, false, signal);
          } finally {
            if (mapped.shift) await this.key(0xffe1, false, signal);
          }
        }
      }
    }, signal);
  }

  private closePromise: Promise<void> | undefined;

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    if (this.socket.closed) return Promise.resolve();
    this.closePromise = new Promise((resolve) => {
      this.socket.once("close", resolve);
      this.socket.destroy();
    });
    return this.closePromise;
  }

  private enqueue<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result.catch((error) => {
      if (signal.aborted) this.close();
      throw error;
    });
  }

  private assertUsable(signal: AbortSignal): void {
    throwIfAborted(signal);
    if (this.closed || this.socket.destroyed) throw new Error("VNC desktop is closed");
  }

  private async pointer(mask: number, x: number, y: number, signal: AbortSignal): Promise<void> {
    this.assertUsable(signal);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= this.width || y >= this.height) {
      throw new Error(`VNC pointer coordinate is outside ${this.width}x${this.height}`);
    }
    this.pointerX = x;
    this.pointerY = y;
    await write(this.socket, joined(Uint8Array.of(5, mask), u16(x), u16(y)), signal);
  }

  private async clickPointer(mask: number, count: number, signal: AbortSignal): Promise<void> {
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error("VNC click count must be between 1 and 100");
    for (let i = 0; i < count; i++) {
      await this.pointer(mask, this.pointerX, this.pointerY, signal);
      await this.pointer(0, this.pointerX, this.pointerY, signal);
    }
  }

  private pointerX = 0;
  private pointerY = 0;

  private async key(symbol: number, down: boolean, signal: AbortSignal): Promise<void> {
    this.assertUsable(signal);
    await write(this.socket, joined(Uint8Array.of(4, down ? 1 : 0), new Uint8Array(2), u32(symbol)), signal);
  }

  private async readUpdate(signal: AbortSignal): Promise<boolean> {
    let resized = false;
    await this.reader.read(1, signal);
    const count = number16(await this.reader.read(2, signal));
    if (count > 4096) throw new Error("VNC update contains too many rectangles");
    for (let i = 0; i < count; i++) {
      const header = await this.reader.read(12, signal);
      const x = number16(header, 0);
      const y = number16(header, 2);
      const width = number16(header, 4);
      const height = number16(header, 6);
      const encoding = number32(header, 8) | 0;
      if (encoding === -223) {
        safeDimensions(width, height);
        if (i !== count - 1) throw new Error("DesktopSize must end a VNC update.");
        this.width = width;
        this.height = height;
        this.pixels = new Uint8Array(width * height * 4);
        this.pointerX = Math.min(this.pointerX, width - 1);
        this.pointerY = Math.min(this.pointerY, height - 1);
        resized = true;
        continue;
      }
      this.assertRect(x, y, width, height, this.width, this.height);
      if (encoding === 0) {
        const byteCount = width * height * this.format.bytesPerPixel;
        if (!Number.isSafeInteger(byteCount) || byteCount > MAX_PIXELS * 4) throw new Error("VNC rectangle is too large");
        const raw = await this.reader.read(byteCount, signal);
        this.decodeRaw(x, y, width, height, raw);
      } else if (encoding === 1) {
        const source = await this.reader.read(4, signal);
        const sx = number16(source, 0);
        const sy = number16(source, 2);
        this.assertRect(sx, sy, width, height, this.width, this.height);
        const copy = new Uint8Array(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((sy + row) * this.width + sx) * 4;
          copy.set(this.pixels.subarray(start, start + width * 4), row * width * 4);
        }
        for (let row = 0; row < height; row++) {
          const start = ((y + row) * this.width + x) * 4;
          this.pixels.set(copy.subarray(row * width * 4, (row + 1) * width * 4), start);
        }
      } else {
        throw new Error(`VNC server used unsupported encoding ${encoding}`);
      }
    }
    return resized;
  }

  private assertRect(x: number, y: number, width: number, height: number, frameWidth: number, frameHeight: number): void {
    if (width < 1 || height < 1 || x + width > frameWidth || y + height > frameHeight || width * height > MAX_PIXELS) {
      throw new Error("VNC server sent an out-of-bounds framebuffer rectangle");
    }
  }

  private decodeRaw(x: number, y: number, width: number, height: number, raw: Uint8Array): void {
    const bpp = this.format.bytesPerPixel;
    let source = 0;
    for (let row = 0; row < height; row++) {
      let target = ((y + row) * this.width + x) * 4;
      for (let col = 0; col < width; col++) {
        let pixel = 0;
        for (let byte = 0; byte < bpp; byte++) {
          const index = this.format.bigEndian ? byte : bpp - byte - 1;
          pixel = (pixel * 256 + raw[source + index]!) >>> 0;
        }
        source += bpp;
        const red = (pixel >>> this.format.redShift) & this.format.redMax;
        const green = (pixel >>> this.format.greenShift) & this.format.greenMax;
        const blue = (pixel >>> this.format.blueShift) & this.format.blueMax;
        this.pixels[target++] = Math.round((red * 255) / this.format.redMax);
        this.pixels[target++] = Math.round((green * 255) / this.format.greenMax);
        this.pixels[target++] = Math.round((blue * 255) / this.format.blueMax);
        this.pixels[target++] = 255;
      }
    }
  }
}

export async function openVnc(source: VncSource, password: string | undefined, signal: AbortSignal): Promise<Desktop> {
  throwIfAborted(signal);
  const port = source.port ?? 5900;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("VNC port must be between 1 and 65535");
  if (source.username !== undefined && password === undefined) throw new Error("VNC username requires a password");
  const socket = createConnection({ host: source.host, port });
  const reader = new ByteReader(socket);
  let connected = false;
  const onAbort = () => socket.destroy(abortError(signal.reason));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        socket.off("connect", onConnect);
        socket.off("error", onError);
        signal.removeEventListener("abort", onAbortPromise);
      };
      const onConnect = () => {
        connected = true;
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onAbortPromise = () => {
        cleanup();
        reject(abortError(signal.reason));
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
      signal.addEventListener("abort", onAbortPromise, { once: true });
      if (signal.aborted) onAbortPromise();
    });
    const banner = new TextDecoder().decode(await reader.read(12, signal));
    const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
    if (!match) throw new Error("VNC server sent an invalid RFB version");
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major !== 3 || minor < 3) throw new Error(`Unsupported RFB version ${major}.${minor}`);
    const versionMinor = minor < 7 ? 3 : Math.min(minor, 8);
    await write(socket, new TextEncoder().encode(`RFB 003.${String(versionMinor).padStart(3, "0")}\n`), signal);

    const hasReason = versionMinor >= 8;
    let securityType: number;
    if (versionMinor === 3) {
      securityType = number32(await reader.read(4, signal));
      if (securityType === 0) throw new Error(`VNC server refused connection: ${await readText(reader, signal)}`);
    } else {
      const count = (await reader.read(1, signal))[0]!;
      if (count === 0) {
        const reason = hasReason ? await readText(reader, signal) : "";
        throw new Error(`VNC server refused connection${reason ? `: ${reason}` : ""}`);
      }
      const types = await reader.read(count, signal);
      if (source.username !== undefined) {
        if (!types.includes(19)) throw new Error("VNC server does not offer VeNCrypt for username authentication");
        securityType = 19;
      } else if (password !== undefined && types.includes(2)) {
        securityType = 2;
      } else if (password !== undefined) {
        throw new Error("VNC server does not offer classic VNC password authentication");
      } else if (types.includes(1)) {
        securityType = 1;
      } else if (types.includes(2)) {
        throw new Error("VNC server requires a password");
      } else {
        throw new Error("VNC server offers no supported authentication method");
      }
      await write(socket, Uint8Array.of(securityType), signal);
    }

    if (securityType === 1) {
      if (password !== undefined || source.username !== undefined) throw new Error("Refusing unauthenticated VNC with credentials configured");
      if (hasReason) await readSecurityResult(reader, signal, true);
    } else if (securityType === 2) {
      if (source.username !== undefined) throw new Error("VNC server does not support username authentication.");
      if (password === undefined) throw new Error("VNC server requires a password");
      await write(socket, vncResponse(password, await reader.read(16, signal)), signal);
      await readSecurityResult(reader, signal, hasReason);
    } else if (securityType === 19) {
      if (source.username === undefined || password === undefined) throw new Error("VNC username and password required.");
      const version = await reader.read(2, signal);
      if (version[0] !== 0 || version[1]! < 2) throw new Error("Unsupported VeNCrypt version");
      await write(socket, Uint8Array.of(0, 2), signal);
      if ((await reader.read(1, signal))[0] !== 0) throw new Error("VeNCrypt version negotiation failed");
      const subtypeCount = (await reader.read(1, signal))[0]!;
      if (subtypeCount > 32) throw new Error("VeNCrypt server offered too many authentication methods");
      const subtypes = new Set<number>();
      for (let i = 0; i < subtypeCount; i++) subtypes.add(number32(await reader.read(4, signal)));
      if (!subtypes.has(256)) throw new Error("VNC server does not offer VeNCrypt Plain authentication");
      await write(socket, u32(256), signal);
      const username = new TextEncoder().encode(source.username);
      const pass = new TextEncoder().encode(password);
      if (username.length > 1024 || pass.length > 1024) throw new Error("VNC username or password is too long");
      await write(socket, joined(u32(username.length), u32(pass.length), username, pass), signal);
      await readSecurityResult(reader, signal, hasReason);
    } else {
      throw new Error(`Unsupported VNC security type ${securityType}`);
    }

    await write(socket, Uint8Array.of(1), signal);
    const serverInit = await reader.read(24, signal);
    const width = number16(serverInit, 0);
    const height = number16(serverInit, 2);
    safeDimensions(width, height);
    const format = pixelFormat(serverInit.subarray(4, 20));
    const nameLength = number32(serverInit, 20);
    if (nameLength > MAX_CUT_TEXT) throw new Error("VNC desktop name is too long");
    await reader.read(nameLength, signal);
    await write(socket, joined(Uint8Array.of(2, 0), u16(2), u32(0), u32(-223)), signal);
    signal.removeEventListener("abort", onAbort);
    return new VncDesktop(socket, reader, format, width, height);
  } catch (error) {
    if (!connected || !socket.destroyed) socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
