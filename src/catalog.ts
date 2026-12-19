import Ajv2020 from "ajv/dist/2020.js";
import type { ToolSpec } from "@windline/sdk";
import type { ComputerEvent, Config } from "./types.js";

const integer = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum });
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false });
const event = (type: string, fields: Record<string, unknown>, ...required: string[]) =>
  object({ type: { type: "string", const: type }, ...fields }, ["type", ...required]);
const coordinate = integer(0, 65534);
const events = {
  type: "array", minItems: 1, maxItems: 100,
  items: {
    oneOf: [
      event("move", { x: coordinate, y: coordinate }, "x", "y"),
      event("click", { button: { type: "string", enum: ["left", "middle", "right"] }, count: integer(1, 3) }),
      event("scroll", { direction: { type: "string", enum: ["up", "down", "left", "right"] }, count: integer(1, 50) }, "direction"),
      event("type", { text: { type: "string", minLength: 1, maxLength: 4096, pattern: "^[^\\u0000]+$" } }, "text"),
      event("key", {
        keys: {
          type: "array", minItems: 1, maxItems: 5, uniqueItems: true,
          items: { type: "string", pattern: "^[a-zA-Z0-9_]{1,32}$" },
          description: "One key or a chord in press order, using X11 key names such as Return, Tab, Escape or Control_L and a.",
        },
      }, "keys"),
      event("wait", { ms: integer(0, 30000) }, "ms"),
    ],
  },
};

export type Input = { source?: string; events?: ComputerEvent[] };

export function catalog(config: Config) {
  const names = Object.keys(config.sources).sort();
  const ajv = new Ajv2020({ ownProperties: true });
  function tool(name: string, description: string, inputSchema = object({})) {
    const spec: ToolSpec = {
      name, provider: "windline-computer", description, inputSchema, tags: ["computer", "desktop"],
      idempotency: name === "look" ? "read_only" : "non_idempotent",
    };
    return [name, { spec, validate: ajv.compile<Input>(inputSchema) }] as const;
  }
  if (!names.length) return new Map<string, ReturnType<typeof tool>[1]>();
  const hasDefault = names.includes(config.defaultSource);
  const entries = new Map([
    tool("start", "Start using a computer in this session. Call look next. Stop before switching sources.",
      object({ source: { type: "string", enum: names,
        ...(hasDefault ? { default: config.defaultSource } : {}) } }, hasDefault ? [] : ["source"])),
    tool("look", "Capture the active computer at native resolution. Use the image pixel coordinates for interact, with (0,0) at top left."),
    tool("interact", "Send events in order to the active computer. Move before clicking. Click defaults to one left click. Type inserts text, key presses a chord, and wait pauses in milliseconds. Call look to check the result.",
      object({ events }, ["events"])),
    tool("stop", "Disconnect this session's computer without shutting down the desktop."),
  ]);
  return entries;
}
