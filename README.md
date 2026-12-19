# Windline Computer

Agents share the host desktop by default. Call `start({})`, then `look({})`, `interact({ events: [...] })` and `stop({})`. Each session gets its own connection. Input batches run in order on each desktop, while screenshots remain available to other sessions.

## Install

From this checkout with Bun and a sibling Core checkout, run the following commands to install a copy in your Windline home.

```sh
bun install --frozen-lockfile
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts config validate
```

Only expose desktops you trust the caller to control. A model can see any visible data and operate applications with the desktop account's privileges. Agent approvals apply when Agent invokes the tools. Other plugins with direct access to the tools scope can also use the configured sources. Use a dedicated desktop for automation. Avoid entering secrets through tool arguments. Callers may store screenshots and input in transcripts.

## Shared local desktop

Run Windline in the logged-in graphical session. With no configuration the `local` provider selects the host driver at connection time.

| Host | Capture | Input |
| --- | --- | --- |
| Linux X11 | `scrot` | `ydotool` when its daemon is reachable, otherwise `xdotool` |
| Linux Wayland with a compositor that supports `grim` | `grim -c -s 1` | `ydotool` |
| macOS main display | `screencapture` | Quartz via Python 3 and `pyobjc-framework-Quartz` |

On Linux, use `ydotool` 1.x with a running `ydotoold` and access to its socket. Windline passes through `YDOTOOL_SOCKET` and `XDG_RUNTIME_DIR`. The daemon sends input to the host seat. Disable pointer acceleration for accurate absolute moves. The driver supports a US keyboard layout, printable ASCII, tabs and newlines. It rejects unsupported text and key names before starting the batch.

To require `ydotool` even on X11, set `input = "ydotool"` as shown below. To target a specific X server, use `display = ":1"` and omit `input` or set it to `"xdotool"`. Set `XAUTHORITY` if needed. Explicit X displays always use display-scoped input. This also applies to private Xvfb and RDP displays.

On macOS, give the process Screen Recording and Accessibility access. Install `pyobjc-framework-Quartz` in the Python 3 environment on Windline's `PATH`. The driver converts screenshot pixels to logical points for Retina displays. `Super_L` maps to Command.

## Desktop providers

The `providers` map in `config.toml` replaces the implicit provider. Each key names a provider. Multiple providers can use the same type with different settings. The default is `local` if configured, otherwise the alphabetically first name. An explicit `defaultProvider` must exist. The legacy `sources` and `defaultSource` keys and `local-desktop`, `vnc-desktop` and `rdp-desktop` type names remain valid. Use one spelling per setting.

```toml
[windline-computer]
defaultProvider = "local"
timeoutMs = 60000
idleTimeoutMs = 600000
screenshotQuality = 100

[windline-computer.providers.local]
type = "local"
input = "ydotool"

[windline-computer.providers.scratch]
type = "virtual-desktop"
width = 1280
height = 800

[windline-computer.providers.lab]
type = "vnc"
host = "127.0.0.1"
port = 5901
username = "operator"
passwordEnv = "LAB_VNC_PASSWORD"

[windline-computer.providers.windows]
type = "rdp"
host = "192.0.2.10"
port = 3389
username = "operator"
passwordSecret = "secret:desktop:vault"
width = 1280
height = 800
```

Supply either `passwordEnv` (the name of an environment variable) or `passwordSecret` (a Windline secret ID or `secret:<id>:<provider>`). An unqualified ID requires exactly one `secret@1` provider. The plugin reads the password when connecting. Inline passwords, model-supplied destinations and model-supplied credentials are rejected.

- **Virtual desktop** starts a private Xvfb display with its own Xauthority cookie. It needs `Xvfb`, `xdotool` and `scrot`. The default size is 1280 by 800. The display starts blank without a window manager or applications. It shares the host account and filesystem.
- **Direct VNC** connects over TCP on port 5900 by default. With a username and password it uses VeNCrypt Plain. For classic VNC authentication, omit the username. Classic VNC uses only the first eight password bytes. Omit both credentials only if the server explicitly allows unauthenticated access. Use a trusted tunnel or isolated network. **This client does not encrypt VNC traffic.** VeNCrypt Plain sends the password in cleartext. TLS-only servers require a compatible gateway. The client requests raw true-color frames up to 16,777,216 pixels. Large screens need more bandwidth.
- **RDP** uses FreeRDP on an isolated Xvfb display. Install `xfreerdp3` or `xfreerdp`, `Xvfb`, `xdotool` and `scrot`. Provide a username and a password reference. The optional `domain` selects a Windows domain. Defaults are port 3389 and 1280 by 800 pixels. Use a server certificate trusted by the system. The client passes passwords through standard input and disables clipboard sharing. Startup waits up to 20 seconds for a visible window.

## Windline secret storage

When a `secret@1` provider is available, the VNC and RDP Settings groups offer a write-only password override for sources without an explicit `passwordSecret`. This uses `windline-localsecret` or the sole active provider. Only the reference and a fingerprint of the destination and account are saved. Changing the host, port, protocol or account prevents reuse. Clear the field to restore the configured fallback. Existing sessions keep their credentials until reconnect. Computer has no legacy password file to migrate and never imports environment variables.

Grant the Core user attached to `plugin:windline-computer` the three permissions below. Set `user` to that user ID. If this principal has no user yet, create a dedicated one and attach it first.

```sh
windline permission grant "$user" secret.plugin.windline-computer.read secret.plugin.windline-computer.write secret.plugin.windline-computer.delete
```

## Settings

Use `settings@1` to choose a default desktop, set timeouts and adjust screenshot quality. These changes apply on the next call. Saved overrides persist in plugin data. Add and remove sources or change addresses, accounts and credential references in startup config.

- **Enable provider** controls availability immediately. Disabling a provider disconnects its sessions and destroys its virtual desktops. When the default is disabled, `start` requires an explicit source. Disabling every desktop hides the computer tools.
- **RDP resolution** accepts widths from 640 to 4096 and heights from 480 to 2160 pixels. Save the change, then stop and restart the session to apply it.
- **Test connection** asks for confirmation, opens the saved connection, then closes it without taking a screenshot or sending input. It skips busy sources and respects the tool timeout. A remote login can interrupt a session outside Windline. For RDP, success means FreeRDP opened a window. Windows sign-in may still be pending.

Settings access uses `settings.providers.windline-computer.read` and `settings.providers.windline-computer.write`. Connection tests require read access and the source's action permission. For example, grant `settings.providers.windline-computer.action.test-lab` to allow testing `lab`. Use `settings.providers.windline-computer.action.*` to allow tests for all configured sources.

## Using the tools

Enabling a provider that can create desktops adds `list`, `destroy` and the `id` and `fresh` arguments to `start`. Call `list` with `{}` or `{"provider":"scratch"}` to see desktop IDs, connected session counts and available actions. IDs are scoped to a provider in this plugin instance. Anyone with access to these tools can list and attach to the enabled desktops.

1. Call `start` with `{}` for the default fixed desktop or `{"provider":"lab"}` for a named provider. `source` is a legacy alias for `provider`. Local, VNC and RDP providers each expose a single target whose ID matches the provider name. Each session opens its own backend connection. Remote servers control actual login and sharing behavior. For a virtual desktop use `{"provider":"scratch","fresh":true}` and save the returned ID. Reattach with `{"provider":"scratch","id":"<returned ID>"}`. Call `stop` before switching desktops.
2. Call `look` with `{}`. The response contains dimensions and an SDK image part with base64 image data. The default **Screenshot quality** of 100 keeps the original lossless PNG. Values from 1 to 99 use Bun.Image to encode JPEG at the chosen quality. Lower values reduce fine detail and usually reduce transfer size. The image part declares `image/png` or `image/jpeg` accordingly. Coordinates are unscaled pixels from the upper left. For a 1280 by 800 screenshot, the last pixel is (1279, 799).
3. Call `interact` with up to 100 events. The plugin checks the whole batch against the schema, then sends each event in order.

```json
{
  "events": [
    { "type": "move", "x": 310, "y": 144 },
    { "type": "click" },
    { "type": "key", "keys": ["Control_L", "a"] },
    { "type": "type", "text": "example" },
    { "type": "wait", "ms": 250 },
    { "type": "move", "x": 490, "y": 208 },
    { "type": "click", "button": "left" }
  ]
}
```

4. Call `look` to verify the result. Call `stop` with `{}` to detach. Virtual desktops keep consuming resources after detachment and idle disconnects.
5. Call `destroy` with `{"provider":"scratch","id":"<returned ID>"}` to permanently remove a virtual desktop once all sessions have detached. Disabling the provider or unloading the plugin also destroys its virtual desktops.

| Event | Fields |
| --- | --- |
| `move` | Integer `x` and `y` inside the current screen |
| `click` | Optional `button` of `left`, `middle` or `right` and `count` from 1 to 3. Defaults to one left click |
| `scroll` | `direction` of `up`, `down`, `left` or `right` and optional `count` from 1 to 50 |
| `type` | `text` of 1 to 4096 characters. Character support depends on the keyboard layout and server |
| `key` | `keys` lists one to five X11 key names in press order. Use `Return`, `Escape`, `Tab`, `BackSpace` or a chord. VNC supports a subset of X11 names |
| `wait` | `ms` from 0 to 30000 |

Move before clicking or scrolling. A VNC session starts with its pointer coordinates at (0, 0). The timeout includes time in the input queue and explicit waits. A caller can request a shorter timeout. An input failure or cancellation can leave earlier events applied. The plugin disconnects on backend errors and interrupted operations. Start and look again before deciding what to retry.

Each active connection belongs to its calling plugin, owner and session, including after a project move. Other agents can change the screen between batches. Keep moves and their clicks in the same batch. `start` reports the connected session count for that provider and desktop ID in this plugin instance, including the caller. Concurrent calls on one session return a busy error. Other clients, processes or aliases for the same desktop can still interfere. Idle sessions disconnect after ten minutes by default. Unloading the plugin closes all connections. Run history keeps the last 256 completed calls in memory, omits image data and records only an event count for interaction input. Reused call IDs are rejected while retained.

## Development

`src/desktop-providers.ts` defines fixed targets and providers that create instances. Each instance attaches a `Desktop` driver. `src/local.ts` selects host capture and input implementations. `src/desktops.ts` owns session attachment, disconnection and scheduling. A container provider could create a container, attach with the existing VNC driver, and remove the container on destroy.

Run `bun run typecheck` and `bun test`. The Core integration test uses a temporary Windline home and a private Xvfb display. It needs a sibling Core checkout with dependencies installed, plus `Xvfb`, `xdotool`, `scrot`, `xsetroot`, `xev`, `x0vncserver` and `vncpasswd`. It checks image pixels and observes keyboard and mouse events over both X11 and a loopback TigerVNC connection. The RDP fixture uses `xmessage` as a stand-in for the FreeRDP executable and checks the private display, standard input and cleanup. It does not test Windows authentication or an RDP server.
