import type { InputEvent } from "./types.js";
import { checkMove, DriverError, type Run, type Send, type Size } from "./local-driver.js";

// Linux evdev key codes, independent of the X server's keycode offset.
const codes = new Map<string, number>();
function row(first: number, names: string) {
  names.split(" ").forEach((name, i) => codes.set(name, first + i));
}
row(1, "Escape 1 2 3 4 5 6 7 8 9 0 minus equal BackSpace Tab");
row(16, "q w e r t y u i o p bracketleft bracketright Return Control_L");
row(30, "a s d f g h j k l semicolon apostrophe grave Shift_L backslash");
row(44, "z x c v b n m comma period slash Shift_R KP_Multiply Alt_L space Caps_Lock");
row(59, "F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 Num_Lock Scroll_Lock");
row(71, "KP_7 KP_8 KP_9 KP_Subtract KP_4 KP_5 KP_6 KP_Add KP_1 KP_2 KP_3 KP_0 KP_Decimal");
row(87, "F11 F12");
row(96, "KP_Enter Control_R KP_Divide Print Alt_R");
row(102, "Home Up Page_Up Left Right End Down Page_Down Insert Delete");
row(119, "Pause");
row(125, "Super_L Super_R Menu");
row(183, "F13 F14 F15 F16 F17 F18 F19 F20 F21 F22 F23 F24");

function keycode(key: string) {
  return codes.get(/^[A-Z]$/.test(key) ? key.toLowerCase() : key);
}

export function validateYdotool(event: InputEvent) {
  if (event.type === "key" && event.keys.some(key => !keycode(key))) return "Unsupported ydotool key name.";
  if (event.type === "type" && /[^\x20-\x7e\n\t]/.test(event.text)) return "ydotool requires US ASCII text.";
}

export function chord(keys: string[]) {
  const pressed = keys.map(key => {
    const code = keycode(key);
    if (!code) throw new DriverError("Unsupported ydotool key name.");
    return code;
  });
  const release = pressed.toReversed().map(code => `${code}:0`);
  return { sequence: [...pressed.map(code => `${code}:1`), ...release], release };
}

export function ydotoolInput(run: Run, geometry: (signal: AbortSignal, x?: number, y?: number) => Promise<Size>): Send {
  return async (event, signal) => {
    signal.throwIfAborted();
    // Finish releases if cancellation kills the CLI between a press and its release.
    async function send(args: string[], release?: string[], text?: string) {
      signal.throwIfAborted();
      try {
        await run("ydotool", args, signal, text);
      } catch (error) {
        if (signal.aborted && release) await run("ydotool", release, AbortSignal.timeout(500)).catch(() => {});
        throw error;
      }
    }
    switch (event.type) {
      case "move":
        checkMove(event, await geometry(signal, event.x, event.y));
        await send(["mousemove", "--absolute", "-x", String(event.x), "-y", String(event.y)]);
        break;
      case "click": {
        const button = { left: 0, right: 1, middle: 2 }[event.button ?? "left"];
        await send(["click", "-r", String(event.count ?? 1), `0xC${button}`], ["click", `0x8${button}`]);
        break;
      }
      case "scroll": {
        const n = event.count ?? 1;
        const [x, y] = { up: [0, n], down: [0, -n], left: [-n, 0], right: [n, 0] }[event.direction];
        await send(["mousemove", "--wheel", "--", String(x), String(y)]);
        break;
      }
      case "key": {
        const { sequence, release } = chord(event.keys);
        await send(["key", ...sequence], ["key", ...release]);
        break;
      }
      case "type":
        const invalid = validateYdotool(event);
        if (invalid) throw new DriverError(invalid);
        await send(["type", "-d", "2", "-H", "2", "-f", "-"], ["key", "42:0"], event.text);
        break;
    }
  };
}
