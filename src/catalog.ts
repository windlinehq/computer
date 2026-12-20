import Ajv2020 from "ajv/dist/2020.js";
import type { ToolSpec } from "@windline/sdk";
import { canCreate } from "./desktop-providers.js";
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

export type Input = { source?: string; provider?: string; id?: string; fresh?: boolean; events?: ComputerEvent[] };

export function toolNames(config: Config) {
  const providers = Object.values(config.sources);
  if (!providers.length) return [];
  return ["start", ...(providers.some(canCreate) ? ["list", "destroy"] : []), "look", "interact", "stop"];
}

const ajv = new Ajv2020({ ownProperties: true });

function buildTool(name: string, description: string, inputSchema = object({})) {
  const spec: ToolSpec = {
    name, provider: "windline-computer", description, inputSchema, tags: ["computer", "desktop"],
    idempotency: name === "look" || name === "list" ? "read_only" : "non_idempotent",
  };
  return [name, { spec, validate: ajv.compile<Input>(inputSchema) }] as const;
}

const staticLook = buildTool(
  "look",
  "Capture the active desktop. Use the image pixel coordinates for interact, with (0,0) at top left.",
);
const staticInteract = buildTool(
  "interact",
  "Send events in order to the active computer. Move before clicking. Click defaults to one left click. Type inserts text, key presses a chord, and wait pauses in milliseconds. Call look to check the result.",
  object({ events }, ["events"]),
);
const staticStop = buildTool(
  "stop",
  "Disconnect this session's computer without shutting down the desktop.",
);

export function catalog(config: Config) {
  const names = Object.keys(config.sources).sort();
  if (!names.length) return new Map<string, ReturnType<typeof buildTool>[1]>();
  const hasDefault = names.includes(config.defaultSource);
  const managed = names.filter(name => canCreate(config.sources[name]));
  const selectable = config.implicitLocal ? [...names, "local-desktop"] : names;
  const provider = { type: "string", enum: selectable, ...(hasDefault ? { default: config.defaultSource } : {}) };
  const id = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" };
  const entries = new Map([
    buildTool("start", managed.length
      ? "Attach by provider and desktop id, or use fresh:true to create a desktop. Stop before switching. Call look next."
      : "Connect this session to a shared desktop. Stop before switching. Call look next.",
      object({ provider, source: { type: "string", enum: selectable, description: "Legacy alias for provider." },
        ...(managed.length ? { id, fresh: { type: "boolean" } } : {}) })),
    ...(managed.length ? [
      buildTool("list", "List providers, desktop IDs and connected session counts.",
        object({ provider: { type: "string", enum: names } })),
      buildTool("destroy", "Permanently destroy a detached desktop. All sessions must stop first.",
        object({ provider: { type: "string", enum: managed }, id }, ["provider", "id"])),
    ] : []),
    staticLook,
    staticInteract,
    staticStop,
  ]);
  return entries;
}
