import { createServer, type Server, type Socket } from "node:net";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "bun:test";
import { openVnc } from "../src/vnc.js";

const fixtures: Fixture[] = [];

interface Fixture {
  port: number;
  server: Server;
  sockets: Set<Socket>;
  errors: unknown[];
  close(): Promise<void>;
}

class PeerReader {
  private buffer = Buffer.alloc(0);
  private waiters: (() => void)[] = [];
  private failure: Error | undefined;

  constructor(socket: Socket) {
    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
      for (const wake of this.waiters.splice(0)) wake();
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("Fixture connection closed")));
  }

  async read(size: number): Promise<Buffer> {
    while (this.buffer.length < size) {
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    const out = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return out;
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const wake of this.waiters.splice(0)) wake();
  }
}

function u16(n: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(n);
  return out;
}

function u32(n: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n >>> 0);
  return out;
}

function concat(...parts: (Buffer | Uint8Array)[]): Buffer {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}

async function startFixture(handler: (socket: Socket, reader: PeerReader) => Promise<void>): Promise<Fixture> {
  const sockets = new Set<Socket>();
  const errors: unknown[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    void handler(socket, new PeerReader(socket)).catch((error) => {
      errors.push(error);
      socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind a TCP port");
  const fixture: Fixture = {
    port: address.port,
    server,
    sockets,
    errors,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

async function sendServerInit(socket: Socket, reader: PeerReader, width = 2, height = 2): Promise<void> {
  expect((await reader.read(1))[0]).toBe(1);
  const format = Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]);
  socket.write(concat(u16(width), u16(height), format, u32(0)));
  const encodings = await reader.read(12);
  expect(encodings[0]).toBe(2);
  expect(encodings.readUInt16BE(2)).toBe(2);
  expect(encodings.readInt32BE(4)).toBe(0);
  expect(encodings.readInt32BE(8)).toBe(-223);
}

async function noneHandshake(socket: Socket, reader: PeerReader): Promise<void> {
  socket.write("RFB 003.008\n");
  expect((await reader.read(12)).toString()).toBe("RFB 003.008\n");
  socket.write(Buffer.from([1, 1]));
  expect((await reader.read(1))[0]).toBe(1);
  socket.write(u32(0));
  await sendServerInit(socket, reader);
}

describe("openVnc", () => {
  it("negotiates None, returns a full PNG frame, and sends pointer and key events in order", async () => {
    const fixture = await startFixture(async (socket, reader) => {
      await noneHandshake(socket, reader);
      const request = await reader.read(10);
      expect(request[0]).toBe(3);
      expect(request[1]).toBe(0);
      expect(request.readUInt16BE(6)).toBe(2);
      expect(request.readUInt16BE(8)).toBe(2);
      const pixels = Buffer.from([
        0, 0, 255, 0, 0, 255, 0, 0,
        255, 0, 0, 0, 255, 255, 255, 0,
      ]);
      socket.write(concat(Buffer.from([0, 0, 0, 1]), u16(0), u16(0), u16(2), u16(2), u32(0), pixels));

      const move = await reader.read(6);
      expect([...move]).toEqual([5, 0, 0, 1, 0, 1]);
      const clickDown = await reader.read(6);
      const clickUp = await reader.read(6);
      expect([...clickDown]).toEqual([5, 4, 0, 1, 0, 1]);
      expect([...clickUp]).toEqual([5, 0, 0, 1, 0, 1]);
      const keys = [];
      for (let i = 0; i < 6; i++) keys.push(await reader.read(8));
      expect(keys.map((key) => [key[1], key.readUInt32BE(4)])).toEqual([
        [1, 0xffe3], [1, 0xffe1], [1, 97], [0, 97], [0, 0xffe1], [0, 0xffe3],
      ]);
      const typed = [];
      for (let i = 0; i < 8; i++) typed.push(await reader.read(8));
      expect(typed.map((key) => [key[1], key.readUInt32BE(4)])).toEqual([
        [1, 0xffe1], [1, 97], [0, 97], [0, 0xffe1],
        [1, 0xffe1], [1, 49], [0, 49], [0, 0xffe1],
      ]);
      const nextRequest = await reader.read(10);
      expect(nextRequest[0]).toBe(3);
      expect(nextRequest[1]).toBe(0);
      socket.write(concat(Buffer.from([0, 0, 0, 1]), u16(0), u16(0), u16(2), u16(2), u32(0), pixels));
    });

    const desktop = await openVnc({ type: "vnc", host: "127.0.0.1", port: fixture.port }, undefined, new AbortController().signal);
    const frame = await desktop.look(new AbortController().signal);
    expect([frame.width, frame.height]).toEqual([2, 2]);
    const decoded = PNG.sync.read(Buffer.from(frame.png));
    expect([...decoded.data.subarray(0, 16)]).toEqual([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
    ]);
    const signal = new AbortController().signal;
    await desktop.input({ type: "move", x: 1, y: 1 }, signal);
    await desktop.input({ type: "click", button: "right" }, signal);
    await desktop.input({ type: "key", keys: ["Control_L", "A"] }, signal);
    await desktop.input({ type: "type", text: "A!" }, signal);
    const secondFrame = await desktop.look(signal);
    expect([secondFrame.width, secondFrame.height]).toEqual([2, 2]);
    await desktop.close();
  });

  it("uses classic VNC DES authentication and rejects None when a password is configured", async () => {
    const fixture = await startFixture(async (socket, reader) => {
      socket.write("RFB 003.008\n");
      await reader.read(12);
      socket.write(Buffer.from([2, 1, 2]));
      expect((await reader.read(1))[0]).toBe(2);
      const challenge = Buffer.from(Array.from({ length: 16 }, (_, index) => index));
      socket.write(challenge);
      expect((await reader.read(16)).toString("hex")).toBe("b866924125c8eebb9debc1db61c538e2");
      socket.write(u32(0));
      await sendServerInit(socket, reader);
    });
    const desktop = await openVnc({ type: "vnc", host: "127.0.0.1", port: fixture.port }, "password", new AbortController().signal);
    await desktop.close();
    expect(fixture.errors).toEqual([]);

    const noneOnly = await startFixture(async (socket, reader) => {
      socket.write("RFB 003.008\n");
      await reader.read(12);
      socket.write(Buffer.from([1, 1]));
      await reader.read(1).catch(() => undefined);
    });
    await expect(openVnc({ type: "vnc", host: "127.0.0.1", port: noneOnly.port }, "secret", new AbortController().signal))
      .rejects.toThrow("does not offer classic VNC password authentication");
  });

  it("supports VeNCrypt Plain username and password authentication", async () => {
    const fixture = await startFixture(async (socket, reader) => {
      socket.write("RFB 003.008\n");
      await reader.read(12);
      socket.write(Buffer.from([1, 19]));
      expect((await reader.read(1))[0]).toBe(19);
      socket.write(Buffer.from([0, 2]));
      expect((await reader.read(2)).toString("hex")).toBe("0002");
      socket.write(Buffer.from([0, 1]));
      socket.write(u32(256));
      expect((await reader.read(4)).readUInt32BE()).toBe(256);
      const lengths = await reader.read(8);
      const usernameLength = lengths.readUInt32BE(0);
      const passwordLength = lengths.readUInt32BE(4);
      const credentials = await reader.read(usernameLength + passwordLength);
      expect(credentials.subarray(0, usernameLength).toString()).toBe("operator");
      expect(credentials.subarray(usernameLength).toString()).toBe("secret");
      socket.write(u32(0));
      await sendServerInit(socket, reader);
    });
    const desktop = await openVnc(
      { type: "vnc", host: "127.0.0.1", port: fixture.port, username: "operator" },
      "secret",
      new AbortController().signal,
    );
    await desktop.close();
    expect(fixture.errors).toEqual([]);
  });

  it("rejects out-of-bounds rectangles and settles connect cancellation with string reasons", async () => {
    const malformed = await startFixture(async (socket, reader) => {
      await noneHandshake(socket, reader);
      await reader.read(10);
      socket.write(concat(Buffer.from([0, 0, 0, 1]), u16(1), u16(0), u16(2), u16(2), u32(0)));
    });
    const desktop = await openVnc({ type: "vnc", host: "127.0.0.1", port: malformed.port }, undefined, new AbortController().signal);
    await expect(desktop.look(new AbortController().signal)).rejects.toThrow("out-of-bounds");
    await desktop.close();

    let accepted!: () => void;
    const isAccepted = new Promise<void>((resolve) => { accepted = resolve; });
    const hanging = await startFixture(async () => { accepted(); await new Promise<void>(() => {}); });
    const controller = new AbortController();
    const opening = openVnc({ type: "vnc", host: "127.0.0.1", port: hanging.port }, undefined, controller.signal);
    await isAccepted;
    controller.abort("stop now");
    await expect(opening).rejects.toThrow("stop now");
  });
});

it("requests fresh pixels after a DesktopSize update and consumes color map messages", async () => {
  const fixture = await startFixture(async (socket, reader) => {
    await noneHandshake(socket, reader);
    await reader.read(10);
    socket.write(concat(
      Buffer.from([1, 0]), u16(0), u16(1), Buffer.alloc(6),
      Buffer.from([0, 0, 0, 1]), u16(0), u16(0), u16(3), u16(1), u32(-223),
    ));
    const next = await reader.read(10);
    expect([...next]).toEqual([3, 0, 0, 0, 0, 0, 0, 3, 0, 1]);
    socket.write(concat(Buffer.from([0, 0, 0, 1]), u16(0), u16(0), u16(3), u16(1), u32(0), Buffer.alloc(12, 255)));
  });
  const signal = AbortSignal.timeout(1500);
  const desktop = await openVnc({ type: "vnc", host: "127.0.0.1", port: fixture.port }, undefined, signal);
  try {
    const frame = await desktop.look(signal);
    expect([frame.width, frame.height]).toEqual([3, 1]);
    expect([...PNG.sync.read(Buffer.from(frame.png)).data]).toEqual(Array(12).fill(255));
  } finally {
    await desktop.close();
  }
});

it("closes promptly if the server disconnects during a capture", async () => {
  const fixture = await startFixture(async (socket, reader) => {
    await noneHandshake(socket, reader);
    await reader.read(10);
    socket.end();
  });
  const signal = AbortSignal.timeout(1500);
  const desktop = await openVnc({ type: "vnc", host: "127.0.0.1", port: fixture.port }, undefined, signal);
  await expect(desktop.look(signal)).rejects.toThrow("closed");
  await Bun.sleep(20);
  await desktop.close();
  expect(signal.aborted).toBe(false);
}, 2000);
