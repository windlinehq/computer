export type LocalSource = { type: "local"; display?: string };
type Remote = { host: string; port?: number; passwordEnv?: string; passwordSecret?: string };
export type VncSource = Remote & { type: "vnc"; username?: string };
export type RdpSource = Remote & {
  type: "rdp"; username: string; domain?: string; width?: number; height?: number;
};
export type Source = LocalSource | VncSource | RdpSource;
export interface Config {
  sources: Record<string, Source>;
  defaultSource: string;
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

export interface Desktop {
  look(signal: AbortSignal): Promise<Frame>;
  input(event: InputEvent, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
