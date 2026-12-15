# headagent Companion

The desktop app for headagent's [screen agent](../README.md#screen-agent-talk-it-clicks): **talk, it clicks.**
Hold a key and say what you want done. A small companion cursor shows where it is about to act,
anything that matters waits for your OK, and you can always stop it.

It is a tray / menu-bar app for macOS, Windows and Linux, built with Electron in plain JavaScript.
The brain is `headagent screen serve` (see [spec/screen-protocol.md](../spec/screen-protocol.md));
this app is the human's controls around it. It is a separate package: the main `headagent`
package stays dependency-free and does not ship it.

```bash
cd companion
npm install
npm start          # the first start downloads Electron's binary
npm test           # the pure logic, with plain node (no Electron)
npm run check      # every JS file parses
npx electron scripts/video.mjs        # the README's video (../docs/assets/screen-agent.*), rendered offscreen, needs ffmpeg
npx electron scripts/setup-shots.mjs  # the README's pictures of setup (../docs/assets/companion-setup.jpg)
```

## What it does

- **Popover** next to the tray icon. Type a task and press Enter. Pick how it acts: **Dry-run**,
  **Background** (inside one app you name, your pointer stays yours) or **Drive** (the real mouse
  and keyboard). Background and Drive stay disabled until you turn on **live input**. It shows the
  connection, the running task with its steps (✓ done, the current one, waiting for you),
  confirmations inline, the model, and a big **Stop**.
- **Push to talk.** Hold **Ctrl+Space** (configurable), talk, let go. The recording goes to
  `/v1/voice?run=1&input=<mode>` and becomes a task. Holding needs key-up events, which come from
  [`uiohook-napi`](https://www.npmjs.com/package/uiohook-napi), a listen-only global hook that never
  swallows keys (an optional dependency). Without it, the hotkey is a toggle: press to start, press
  again to send.
- **The companion.** A transparent, click-through, always-on-top overlay on every display draws a
  small glowing cursor. Idle, it follows your cursor loosely (or hides). Listening, it ripples.
  Thinking, it shimmers. Working, it flies to each target with a trail. It turns amber when paused,
  shakes once on an error, and lands when done. The overlay is excluded from screen capture on
  macOS and Windows, so the agent does not see its own companion.
- **Confirm pills.** When an action waits for you, a pill appears next to the target: *“Press Send
  · cancels in 30 s”* with **Cancel** and **Now**. Only the pill takes clicks. No answer by the
  deadline means **cancelled**.
- **Stop and take over.** Press **Esc twice within a second** to stop everything. While a task
  drives the real mouse and keyboard, touching either one pauses it (the server then stops it and
  gives you the screen). The app's own clicks and typing are not counted as you.
- **Starts the brain for you.** When nothing answers on `127.0.0.1:8765`, it runs
  `headagent screen serve` itself with its own runtime as Node (`ELECTRON_RUN_AS_NODE=1`, so no
  separate Node is needed), with your API keys from secure storage in its environment. It finds
  headagent from the path in Setup, else `headagent` on your PATH, else `../bin/headagent.js` when it
  runs from a headagent checkout. It logs to the app's logs folder (`brain.log`) and stops the brain
  on quit if it started it.
- **Setup** (first run, and any time from the popover): welcome → permissions (what
  `/v1/doctor` says is missing; on macOS, buttons that open the right System Settings pane for
  Screen Recording, Accessibility, Microphone and Input Monitoring) → model (vendor and model, or
  your Claude Code / Codex sign-in; paste a key) → live input → a **dry run** on your real screen →
  done.

## Security

- **The token never reaches a page.** All traffic with the server (HTTP and the WebSocket) runs in
  the main process, which reads the token (`HEADAGENT_SCREEN_TOKEN`, else
  `<config dir>/screen-token`). Pages get a computed view over IPC and ask for actions through a
  small preload API; main checks which page sent each call and validates its arguments.
- Every window: `contextIsolation`, no `nodeIntegration`, `sandbox`, pages served from `app://`
  (not `file://`) with a strict Content-Security-Policy (no inline script, no remote anything), no
  navigation, no new windows, no webviews, no downloads. Every request that is not the app's own is
  blocked. The only permission granted is the microphone, audio only, for the app's own pages.
- **API keys** are encrypted with Electron's `safeStorage` (Keychain, DPAPI, or the Secret Service /
  KWallet on Linux) and stored in the app's data folder. They are never written in plain text: on a
  Linux system without a keyring, saving a key is refused (set it in your environment instead).
- Turning on live input from the popover or the tray asks first.

## Platform notes

- **macOS:** allow Screen Recording and Accessibility for the app (setup opens the panes). When the
  app starts the brain, the brain runs under the app's permissions. Holding the hotkey and Esc-Esc
  need Accessibility / Input Monitoring for the hook; until then the hotkey is a toggle.
- **Windows:** `target` coordinates are physical pixels and are converted with
  `screen.screenToDipPoint`.
- **Linux (X11):** coordinates are divided by the display's scale. Overlay windows are only shown
  while something is happening (a transparent window needs a compositor). **Wayland:** the global
  hook and the pointer position are not available to X11 apps, so use the popover's Stop and the
  toggle hotkey.

## Layout

```
src/main/      main process: main.js (wiring, IPC), server.js (brain lifecycle), overlay.js,
               input.js (global hook / shortcuts), windows.js (windows, app://, lockdown), store.js
src/preload/   popover.cjs, overlay.cjs, onboarding.cjs (sandboxed, minimal APIs)
src/renderer/  popover/, overlay/, onboarding/, shared/base.css
src/lib/       pure logic, tested with plain node: protocol client, backoff, confirm countdown,
               push-to-talk state machine, hotkeys, double-Esc and takeover detectors, coordinates,
               popover position, brain launcher, models, view model, app:// routing, token path
test/          node --test
assets/        tray and app icons (drawn by scripts/make-icons.mjs)
```
