export type LocalSource = { type: "local"; display?: string; input?: "ydotool" | "xdotool" };
type Remote = { host: string; port?: number; passwordEnv?: string; passwordSecret?: string };
export type VncSource = Remote & { type: "vnc"; username?: string };
export type RdpSource = Remote & {
  type: "rdp"; username: string; domain?: string; width?: number; height?: number;
};
export type FixedSource = LocalSource | VncSource | RdpSource;
export type Source = FixedSource | { type: "virtual-desktop"; width?: number; height?: number };
export interface Config {
  sources: Record<string, Source>;
  defaultSource: string;
  implicitLocal?: boolean;
  screenshotQuality: number;
  timeoutMs: number;
  idleTimeoutMs: number;
}

export type InputEvent =
  | { type: "move"; x: number; y: number }
  | { type: "click"; button?: "left" | "middle" | "right"; count?: number }
  | { type: "scroll"; direction: "up" | "down" | "left" | "right"; count?: number }
  | { type: "key"; keys: string[] }
  | { type: "type"; text: string };

export type ComputerEvent = InputEvent | { type: "wait"; ms: number };

export interface Frame {
  png: Uint8Array;
  width: number;
  height: number;
}

export interface EncodedFrame {
  data: string;
  mimeType: "image/png" | "image/jpeg";
  width: number;
  height: number;
}

export interface Desktop {
  look(signal: AbortSignal): Promise<Frame>;
  lookEncoded?(quality: number, signal: AbortSignal): Promise<EncodedFrame>;
  validateInput?(event: InputEvent): string | undefined;
  input(event: InputEvent, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
