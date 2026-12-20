"""Input for the main macOS display. Requires pyobjc-framework-Quartz."""
import json
import sys
import time
import Quartz as q


KEYS = {name: i for i, name in enumerate('''
a s d f h g z x c v section b q w e r y t 1 2 3 4 6 5 equal 9 7 minus 8 0
bracketright o u bracketleft i p Return l j apostrophe k semicolon backslash
comma slash n m period Tab space grave BackSpace _ Escape Super_R Super_L
Shift_L Caps_Lock Alt_L Control_L Shift_R Alt_R Control_R'''.split()) if name != '_'}
KEYS.update(Left=123, Right=124, Down=125, Up=126, Home=115, End=119,
            Page_Up=116, Page_Down=121, Delete=117, KP_Enter=76)
KEYS.update({f'F{i}': code for i, code in enumerate(
    [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111], 1)})
FLAGS = {'Super': q.kCGEventFlagMaskCommand, 'Shift': q.kCGEventFlagMaskShift,
         'Alt': q.kCGEventFlagMaskAlternate, 'Control': q.kCGEventFlagMaskControl}


def post(event):
    q.CGEventPost(q.kCGHIDEventTap, event)


def keyboard(code, down, flags=0, text=None):
    event = q.CGEventCreateKeyboardEvent(None, code, down)
    q.CGEventSetFlags(event, flags)
    if text:
        q.CGEventKeyboardSetUnicodeString(event, len(text.encode('utf-16-le')) // 2, text)
    post(event)


def main(event):
    kind = event['type']
    count = event.get('count', 1)
    if kind == 'probe':
        if not q.CGPreflightScreenCaptureAccess() or not q.CGPreflightPostEventAccess():
            raise PermissionError('Screen Recording and Accessibility required')
    elif kind == 'move':
        bounds = q.CGDisplayBounds(q.CGMainDisplayID())
        point = (event['x'] * bounds.size.width, event['y'] * bounds.size.height)
        post(q.CGEventCreateMouseEvent(None, q.kCGEventMouseMoved, point, 0))
    elif kind == 'click':
        button, down, up = {
            'left': (0, q.kCGEventLeftMouseDown, q.kCGEventLeftMouseUp),
            'right': (1, q.kCGEventRightMouseDown, q.kCGEventRightMouseUp),
            'middle': (2, q.kCGEventOtherMouseDown, q.kCGEventOtherMouseUp),
        }[event.get('button', 'left')]
        point = q.CGEventGetLocation(q.CGEventCreate(None))
        for i in range(count):
            for action in (down, up):
                click = q.CGEventCreateMouseEvent(None, action, point, button)
                q.CGEventSetIntegerValueField(click, q.kCGMouseEventClickState, i + 1)
                post(click)
            time.sleep(0.04)
    elif kind == 'scroll':
        y, x = {'up': (count, 0), 'down': (-count, 0),
                'left': (0, count), 'right': (0, -count)}[event['direction']]
        post(q.CGEventCreateScrollWheelEvent(None, q.kCGScrollEventUnitLine, 2, y, x))
    elif kind == 'key':
        keys = [(KEYS[key.lower() if len(key) == 1 else key], FLAGS.get(key.split('_')[0], 0))
                for key in event['keys']]
        flags = 0
        for code, flag in keys:
            flags |= flag
            keyboard(code, True, flags)
        for code, flag in reversed(keys):
            flags &= ~flag
            keyboard(code, False, flags)
    elif kind == 'type':
        for char in event['text']:
            keyboard(0, True, text=char)
            keyboard(0, False, text=char)
            time.sleep(0.003)


def run_loop():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            main(json.loads(line))
            sys.stdout.write('{"ok":true}\n')
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
            sys.stdout.flush()


if __name__ == '__main__':
    if '--loop' in sys.argv[1:]:
        run_loop()
    else:
        main(json.load(sys.stdin))
