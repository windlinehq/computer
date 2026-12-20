import { createCipheriv } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { PNG } from "pngjs";
import type { Desktop, EncodedFrame, Frame, InputEvent, VncSource } from "./types.js";

const MAX_PIXELS = 16_777_216;
const MAX_CUT_TEXT = 16 * 1024 * 1024;
const MAX_BUFFERED = MAX_PIXELS * 4 + 1024 * 1024;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const PNG_FAST_OPTIONS = { colorType: 6, filterType: 0, deflateLevel: 1, deflateStrategy: 0 } as const;

function buildChannelLut(max: number): Uint8Array {
  const lut = new Uint8Array(max + 1);
  for (let i = 0; i <= max; i++) lut[i] = Math.round((i * 255) / max);
  return lut;
}

function abortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(reason === undefined ? "VNC operation aborted" : String(reason));
}

class ByteReader {
  private chunks: Uint8Array[] = [];
  private headIdx = 0;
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
      this.chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      this.length += chunk.length;
      this.wake();
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("end", () => this.fail(new Error("VNC server closed the connection")));
    socket.on("close", () => this.fail(new Error("VNC connection closed")));
  }

  async read(size: number, signal: AbortSignal): Promise<Uint8Array> {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid VNC message size");
    if (size === 0) return new Uint8Array(0);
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

    const first = this.chunks[this.headIdx]!;
    if (first.length >= size) {
      const view = first.subarray(0, size);
      this.length -= size;
      if (size === first.length) {
        this.chunks[this.headIdx++] = undefined!;
        if (this.headIdx === this.chunks.length) {
          this.chunks.length = 0;
          this.headIdx = 0;
        } else if (this.headIdx >= 64) {
          this.chunks = this.chunks.slice(this.headIdx);
          this.headIdx = 0;
        }
      } else {
        this.chunks[this.headIdx] = first.subarray(size);
      }
      return view;
    }

    const result = new Uint8Array(size);
    let written = 0;
    while (written < size) {
      const head = this.chunks[this.headIdx]!;
      const count = Math.min(head.length, size - written);
      result.set(head.subarray(0, count), written);
      written += count;
      this.length -= count;
      if (count === head.length) {
        this.chunks[this.headIdx++] = undefined!;
      } else {
        this.chunks[this.headIdx] = head.subarray(count);
      }
    }
    if (this.headIdx === this.chunks.length) {
      this.chunks.length = 0;
      this.headIdx = 0;
    } else if (this.headIdx >= 64) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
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

function writePointerEvent(buf: Uint8Array, offset: number, mask: number, x: number, y: number): number {
  buf[offset] = 5;
  buf[offset + 1] = mask;
  buf[offset + 2] = (x >>> 8) & 255;
  buf[offset + 3] = x & 255;
  buf[offset + 4] = (y >>> 8) & 255;
  buf[offset + 5] = y & 255;
  return offset + 6;
}

function writeKeyEvent(buf: Uint8Array, offset: number, symbol: number, down: boolean): number {
  buf[offset] = 4;
  buf[offset + 1] = down ? 1 : 0;
  buf[offset + 2] = 0;
  buf[offset + 3] = 0;
  buf[offset + 4] = (symbol >>> 24) & 255;
  buf[offset + 5] = (symbol >>> 16) & 255;
  buf[offset + 6] = (symbol >>> 8) & 255;
  buf[offset + 7] = symbol & 255;
  return offset + 8;
}

class VncDesktop implements Desktop {
  private width: number;
  private height: number;
  private pixels: Uint8Array;
  private queue = Promise.resolve();
  private closed = false;
  private readonly fast4Byte: boolean;
  private readonly rOff: number;
  private readonly gOff: number;
  private readonly bOff: number;
  private readonly u32Mode: 0 | 1 | 2; // 0 = byte-offset, 1 = RGBA/RGBX, 2 = BGRA/BGRX
  private readonly redLut: Uint8Array | undefined;
  private readonly greenLut: Uint8Array | undefined;
  private readonly blueLut: Uint8Array | undefined;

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
    if (
      format.bytesPerPixel === 4 &&
      format.redMax === 255 && format.greenMax === 255 && format.blueMax === 255 &&
      (format.redShift & 7) === 0 && (format.greenShift & 7) === 0 && (format.blueShift & 7) === 0
    ) {
      this.fast4Byte = true;
      this.rOff = format.bigEndian ? 3 - (format.redShift >>> 3) : (format.redShift >>> 3);
      this.gOff = format.bigEndian ? 3 - (format.greenShift >>> 3) : (format.greenShift >>> 3);
      this.bOff = format.bigEndian ? 3 - (format.blueShift >>> 3) : (format.blueShift >>> 3);
      if (IS_LITTLE_ENDIAN && this.rOff === 0 && this.gOff === 1 && this.bOff === 2) this.u32Mode = 1;
      else if (IS_LITTLE_ENDIAN && this.rOff === 2 && this.gOff === 1 && this.bOff === 0) this.u32Mode = 2;
      else this.u32Mode = 0;
    } else {
      this.fast4Byte = false;
      this.rOff = 0;
      this.gOff = 0;
      this.bOff = 0;
      this.u32Mode = 0;
      this.redLut = buildChannelLut(format.redMax);
      this.greenLut = buildChannelLut(format.greenMax);
      this.blueLut = buildChannelLut(format.blueMax);
    }
  }

  private async captureFramebuffer(signal: AbortSignal): Promise<void> {
    this.assertUsable(signal);
    // Request a full update even for a static screen. An incremental
    // request may remain pending indefinitely until a pixel changes.
    const request = () => {
      const msg = new Uint8Array(10);
      msg[0] = 3;
      msg[1] = 0;
      msg[6] = (this.width >>> 8) & 255;
      msg[7] = this.width & 255;
      msg[8] = (this.height >>> 8) & 255;
      msg[9] = this.height & 255;
      return write(this.socket, msg, signal);
    };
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
        return;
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
  }

  private encodePng(): Buffer {
    return PNG.sync.write(
      {
        width: this.width,
        height: this.height,
        data: Buffer.from(this.pixels.buffer, this.pixels.byteOffset, this.pixels.byteLength),
      } as PNG,
      PNG_FAST_OPTIONS,
    );
  }

  private encodeBmp(): Buffer {
    const src = this.pixels;
    const pixelBytes = src.length;
    const total = 54 + pixelBytes;
    const bmp = Buffer.allocUnsafe(total);
    bmp[0] = 0x42;
    bmp[1] = 0x4d;
    bmp.writeUInt32LE(total, 2);
    bmp.writeUInt32LE(0, 6);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(this.width, 18);
    bmp.writeInt32LE(-this.height, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(32, 28);
    bmp.writeUInt32LE(0, 30);
    bmp.writeUInt32LE(pixelBytes, 34);
    bmp.writeInt32LE(0, 38);
    bmp.writeInt32LE(0, 42);
    bmp.writeUInt32LE(0, 46);
    bmp.writeUInt32LE(0, 50);
    for (let i = 0, j = 54; i < pixelBytes; i += 4, j += 4) {
      bmp[j] = src[i + 2]!;
      bmp[j + 1] = src[i + 1]!;
      bmp[j + 2] = src[i]!;
      bmp[j + 3] = 255;
    }
    return bmp;
  }

  look(signal: AbortSignal): Promise<Frame> {
    return this.enqueue(async () => {
      await this.captureFramebuffer(signal);
      return { png: this.encodePng(), width: this.width, height: this.height };
    }, signal);
  }

  lookEncoded(quality: number, signal: AbortSignal): Promise<EncodedFrame> {
    return this.enqueue(async () => {
      await this.captureFramebuffer(signal);
      if (quality >= 100) {
        const png = this.encodePng();
        return { data: png.toString("base64"), mimeType: "image/png", width: this.width, height: this.height };
      }
      const data = await new Bun.Image(this.encodeBmp()).jpeg({ quality }).toBase64();
      return { data, mimeType: "image/jpeg", width: this.width, height: this.height };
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
        for (const key of mapped) {
          if (key.shift && !pressed.includes(0xffe1)) pressed.push(0xffe1);
          if (!pressed.includes(key.symbol)) pressed.push(key.symbol);
        }
        const buf = new Uint8Array(pressed.length * 16);
        let offset = 0;
        for (let i = 0; i < pressed.length; i++) offset = writeKeyEvent(buf, offset, pressed[i]!, true);
        for (let i = pressed.length - 1; i >= 0; i--) offset = writeKeyEvent(buf, offset, pressed[i]!, false);
        await write(this.socket, buf, signal);
      } else if (event.type === "type") {
        const mapped: Array<{ symbol: number; shift: boolean }> = [];
        let msgCount = 0;
        for (const char of event.text) {
          const item = keysym(char);
          mapped.push(item);
          msgCount += item.shift ? 4 : 2;
        }
        if (msgCount === 0) return;
        const buf = new Uint8Array(msgCount * 8);
        let offset = 0;
        for (const item of mapped) {
          if (item.shift) offset = writeKeyEvent(buf, offset, 0xffe1, true);
          offset = writeKeyEvent(buf, offset, item.symbol, true);
          offset = writeKeyEvent(buf, offset, item.symbol, false);
          if (item.shift) offset = writeKeyEvent(buf, offset, 0xffe1, false);
        }
        await write(this.socket, buf, signal);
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

  private assertPointerCoords(x: number, y: number): void {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= this.width || y >= this.height) {
      throw new Error(`VNC pointer coordinate is outside ${this.width}x${this.height}`);
    }
  }

  private async pointer(mask: number, x: number, y: number, signal: AbortSignal): Promise<void> {
    this.assertUsable(signal);
    this.assertPointerCoords(x, y);
    this.pointerX = x;
    this.pointerY = y;
    const buf = new Uint8Array(6);
    writePointerEvent(buf, 0, mask, x, y);
    await write(this.socket, buf, signal);
  }

  private async clickPointer(mask: number, count: number, signal: AbortSignal): Promise<void> {
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error("VNC click count must be between 1 and 100");
    this.assertUsable(signal);
    this.assertPointerCoords(this.pointerX, this.pointerY);
    const buf = new Uint8Array(count * 12);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      offset = writePointerEvent(buf, offset, mask, this.pointerX, this.pointerY);
      offset = writePointerEvent(buf, offset, 0, this.pointerX, this.pointerY);
    }
    await write(this.socket, buf, signal);
  }

  private pointerX = 0;
  private pointerY = 0;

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
        const stride = this.width * 4;
        const rowBytes = width * 4;
        if (y <= sy) {
          for (let row = 0; row < height; row++) {
            const srcStart = (sy + row) * stride + sx * 4;
            const dstStart = (y + row) * stride + x * 4;
            this.pixels.copyWithin(dstStart, srcStart, srcStart + rowBytes);
          }
        } else {
          for (let row = height - 1; row >= 0; row--) {
            const srcStart = (sy + row) * stride + sx * 4;
            const dstStart = (y + row) * stride + x * 4;
            this.pixels.copyWithin(dstStart, srcStart, srcStart + rowBytes);
          }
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
    const pixels = this.pixels;
    const frameWidth = this.width;
    if (this.fast4Byte) {
      if (this.u32Mode !== 0 && (raw.byteOffset & 3) === 0) {
        const src32 = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength >>> 2);
        const dst32 = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >>> 2);
        let s = 0;
        if (this.u32Mode === 1) {
          for (let row = 0; row < height; row++) {
            let t = (y + row) * frameWidth + x;
            const tEnd = t + width;
            while (t < tEnd) dst32[t++] = (src32[s++]! | 0xff000000) >>> 0;
          }
        } else {
          for (let row = 0; row < height; row++) {
            let t = (y + row) * frameWidth + x;
            const tEnd = t + width;
            while (t < tEnd) {
              const p = src32[s++]!;
              dst32[t++] = (((p & 0xff) << 16) | (p & 0x0000ff00) | ((p >>> 16) & 0xff) | 0xff000000) >>> 0;
            }
          }
        }
        return;
      }
      const rOff = this.rOff;
      const gOff = this.gOff;
      const bOff = this.bOff;
      let source = 0;
      for (let row = 0; row < height; row++) {
        let target = ((y + row) * frameWidth + x) * 4;
        for (let col = 0; col < width; col++) {
          pixels[target] = raw[source + rOff]!;
          pixels[target + 1] = raw[source + gOff]!;
          pixels[target + 2] = raw[source + bOff]!;
          pixels[target + 3] = 255;
          source += 4;
          target += 4;
        }
      }
      return;
    }

    const { bytesPerPixel: bpp, bigEndian, redMax, greenMax, blueMax, redShift, greenShift, blueShift } = this.format;
    const redLut = this.redLut!;
    const greenLut = this.greenLut!;
    const blueLut = this.blueLut!;
    let source = 0;
    for (let row = 0; row < height; row++) {
      let target = ((y + row) * frameWidth + x) * 4;
      for (let col = 0; col < width; col++) {
        let pixel: number;
        if (bpp === 2) {
          pixel = bigEndian ? ((raw[source]! << 8) | raw[source + 1]!) : (raw[source]! | (raw[source + 1]! << 8));
        } else if (bpp === 1) {
          pixel = raw[source]!;
        } else {
          pixel = bigEndian
            ? (((raw[source]! * 0x1000000) + (raw[source + 1]! << 16) + (raw[source + 2]! << 8) + raw[source + 3]!) >>> 0)
            : (((raw[source + 3]! * 0x1000000) + (raw[source + 2]! << 16) + (raw[source + 1]! << 8) + raw[source]!) >>> 0);
        }
        source += bpp;
        pixels[target] = redLut[(pixel >>> redShift) & redMax]!;
        pixels[target + 1] = greenLut[(pixel >>> greenShift) & greenMax]!;
        pixels[target + 2] = blueLut[(pixel >>> blueShift) & blueMax]!;
        pixels[target + 3] = 255;
        target += 4;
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
