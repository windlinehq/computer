# Windline Computer

Windline Computer gives a model four `tools@1` tools to operate a desktop. Start a named source, look at its screen, send a batch of input, then look again. Stop disconnects the session and leaves the desktop running.

## Install

From this checkout with Bun and a sibling Core checkout, run the following commands to install a copy in your Windline home.

```sh
bun install --frozen-lockfile
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts config validate
```

Only expose desktops you trust the caller to control. A model can see any visible data and operate applications with the desktop account's privileges. Agent approvals apply when Agent invokes the tools. Other plugins with direct access to the tools scope can also use the configured sources. Use a dedicated desktop for automation. Avoid entering secrets through tool arguments. Callers may store screenshots and input in transcripts.

## Sources

Without configuration, `local` uses the Windline process's X display. A `sources` map in `config.toml` replaces that default list. Give each desktop a unique source name. The default source is `local` if present, otherwise the alphabetically first name. An explicit `defaultSource` must exist.

```toml
[windline-computer]
defaultSource = "local"
timeoutMs = 60000
idleTimeoutMs = 600000
screenshotQuality = 100

[windline-computer.sources.local]
type = "local"
display = ":1"

[windline-computer.sources.lab]
type = "vnc"
host = "127.0.0.1"
port = 5901
username = "operator"
passwordEnv = "LAB_VNC_PASSWORD"

[windline-computer.sources.windows]
type = "rdp"
host = "192.0.2.10"
port = 3389
username = "operator"
passwordSecret = "secret:desktop:vault"
width = 1280
height = 800
```

Supply either `passwordEnv` (the name of an environment variable) or `passwordSecret` (a Windline secret ID or `secret:<id>:<provider>`). An unqualified ID requires exactly one `secret@1` provider. The plugin reads the password when connecting. Inline passwords, model-supplied destinations and model-supplied credentials are rejected.

- **Local X11** needs `xdotool`, `scrot` and access to the X server. Omit `display` to inherit `DISPLAY`. Start checks the existing display without launching a desktop. Use a local display number such as `:1`. Set `XAUTHORITY` if the cookie is outside the default authority file. Screenshots use a private temporary directory removed after capture. Native Wayland sessions are unsupported.
- **Direct VNC** connects over TCP on port 5900 by default. With a username and password it uses VeNCrypt Plain. For classic VNC authentication, omit the username. Classic VNC uses only the first eight password bytes. Omit both credentials only if the server explicitly allows unauthenticated access. Use a trusted tunnel or isolated network. **This client does not encrypt VNC traffic.** VeNCrypt Plain sends the password in cleartext. TLS-only servers require a compatible gateway. The client requests raw true-color frames up to 16,777,216 pixels. Large screens need more bandwidth.
- **RDP** uses FreeRDP on an isolated Xvfb display. Install `xfreerdp3` or `xfreerdp`, `Xvfb`, `xdotool` and `scrot`. Provide a username and a password reference. The optional `domain` selects a Windows domain. Defaults are port 3389 and 1280 by 800 pixels. Use a server certificate trusted by the system. The client passes passwords through standard input and disables clipboard sharing. Startup waits up to 20 seconds for a visible window.

## Settings

Use `settings@1` to choose a default desktop, set timeouts and adjust screenshot quality. These changes apply on the next call. Saved overrides persist in plugin data. Add and remove sources or change addresses, accounts and credential references in startup config.

- **Enable source** controls availability immediately. Disabling a desktop interrupts its active session. When the default is disabled, `start` requires an explicit source. Disabling every desktop hides the computer tools.
- **RDP resolution** accepts widths from 640 to 4096 and heights from 480 to 2160 pixels. Save the change, then stop and restart the session to apply it.
- **Test connection** asks for confirmation, opens the saved connection, then closes it without taking a screenshot or sending input. It skips busy sources and respects the tool timeout. A remote login can interrupt a session outside Windline. For RDP, success means FreeRDP opened a window. Windows sign-in may still be pending.

Settings access uses `settings.providers.windline-computer.read` and `settings.providers.windline-computer.write`. Connection tests require read access and the source's action permission. For example, grant `settings.providers.windline-computer.action.test-lab` to allow testing `lab`. Use `settings.providers.windline-computer.action.*` to allow tests for all configured sources.

## Using the tools

1. Call `start` with `{}` or `{"source":"lab"}`. Starting the same source again reuses the session. Call `stop` before switching sources.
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

4. Call `look` to verify the result. Call `stop` with `{}` when finished.

| Event | Fields |
| --- | --- |
| `move` | Integer `x` and `y` inside the current screen |
| `click` | Optional `button` of `left`, `middle` or `right` and `count` from 1 to 3. Defaults to one left click |
| `scroll` | `direction` of `up`, `down`, `left` or `right` and optional `count` from 1 to 50 |
| `type` | `text` of 1 to 4096 characters. Character support depends on the keyboard layout and server |
| `key` | `keys` lists one to five X11 key names in press order. Use `Return`, `Escape`, `Tab`, `BackSpace` or a chord. VNC supports a subset of X11 names |
| `wait` | `ms` from 0 to 30000 |

Move before clicking or scrolling. A VNC session starts with its pointer coordinates at (0, 0). The timeout covers the entire call, including waits. A caller can request a shorter timeout. An input failure or cancellation can leave earlier events applied. The plugin disconnects on backend errors and interrupted operations. Start and look again before deciding what to retry.

Each active connection belongs to its calling plugin, owner and session, including after a project move. Other sessions cannot use that source until it disconnects. Concurrent calls on one session return a busy error. These limits are per plugin instance and source name. Other clients, processes or aliases for the same desktop can still interfere. Idle sessions disconnect after ten minutes by default. Unloading the plugin closes all connections. Run history keeps the last 256 completed calls in memory, omits image data and records only an event count for interaction input. Reused call IDs are rejected while retained.

## Development

Run `bun run typecheck` and `bun test`. The Core integration test uses a temporary Windline home and a private Xvfb display. It needs a sibling Core checkout with dependencies installed, plus `Xvfb`, `xdotool`, `scrot`, `xsetroot`, `xev`, `x0vncserver` and `vncpasswd`. It checks image pixels and observes keyboard and mouse events over both X11 and a loopback TigerVNC connection. The RDP fixture uses `xmessage` as a stand-in for the FreeRDP executable and checks the private display, standard input and cleanup. It does not test Windows authentication or an RDP server.
