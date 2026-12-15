# Screen agent protocol (v1)

`headagent screen serve` runs the screen agent's **brain** as a local server: the planner, the
decision model, the safety gate and the task list. Apps (the headagent companion), scripts and other
agents connect to it. It is the same engine as `headagent screen "<task>"`, kept running.

## Connecting

- Listens on `127.0.0.1:8765` by default (`--host`, `--port`). Never on a public interface unless
  `--host` says so explicitly.
- **Token.** Every request carries the token: `Authorization: Bearer <token>` over HTTP, and
  `?token=<token>` on the WebSocket URL (browsers cannot set headers there). The token is
  `HEADAGENT_SCREEN_TOKEN`, else the contents of `<config dir>/screen-token` (created with mode
  0600 on first start; `<config dir>` is `~/.config/headagent`, `$XDG_CONFIG_HOME/headagent`, or
  `$HEADAGENT_HOME/.config/headagent`). Missing or wrong token: `401`.
- **Host check.** Requests whose `Host` header is not `127.0.0.1:<port>`, `localhost:<port>` or
  `[::1]:<port>` are refused with `403` (DNS rebinding). An `Origin` header, when present, must be
  `null`, `file://…`, `app://…`, or `http(s)://127.0.0.1|localhost(:port)`, else `403`. When
  `--host` names a specific address, `<that address>:<port>` is accepted as a `Host` too.
- **CORS.** Responses to an allowed `Origin` carry `Access-Control-Allow-Origin` with it, and an
  `OPTIONS` preflight gets `204` without a token, so a browser or `app://` client can send the
  `Authorization` header. The token works as `?token=` on HTTP too.
- Wrong method: `405`. Unknown keys in `POST /v1/settings`: `400`. Audio of a type the server
  cannot read: `415`.
- Bodies are JSON (`content-type: application/json`), at most 1 MiB, except `/v1/voice`
  (audio bytes, at most 25 MiB). Errors: `{ "error": "message" }` with a 4xx/5xx status.

## Input modes

| `input` | What happens |
|---|---|
| `dry-run` | Plans on the real screen and shows where it would act; no input is posted. |
| `background` | Acts inside the target app through its accessibility API (press, focus, set value); else sends input to that app's window only. The pointer never moves; another app can stay in front. Needs `targetApp`. |
| `drive` | Uses the real mouse and keyboard, like a person. |

`background` and `drive` need live input to be allowed (`live: true` in settings); otherwise the
server runs them as `dry-run` and says so in the task (`"input": "dry-run", "downgraded": true`).
The permission `mode` (`read` | `check` | `write` | `yolo`) is separate and defaults to `write`.

## HTTP

| Method and path | Body | Answer |
|---|---|---|
| `GET /v1/health` | | `{ ok: true, version, protocol: 1, driver, model, live, input, busy }` |
| `GET /v1/doctor` | | what `headagent screen doctor` shows, as JSON (`screenStatus()`), plus `agents`: `[{ id: 'claude'\|'codex', label, installed, wired }]` (wired = headagent's MCP server is in that agent's config) |
| `POST /v1/agents/connect` | `{ agents: ['claude', 'codex'] }` | wires headagent's MCP server into those that are installed, as `headagent setup --agent` does (backs up first): `{ results: [{ id, label, status, detail }], agents }`; none installed or none named: `400` |
| `GET /v1/settings` | | `{ live, model, decider, input, targetApp, confirmTimeoutMs }` |
| `POST /v1/settings` | any of those fields | the new settings |
| `GET /v1/observe` | | `{ png: <base64>, width, height, screen: { x, y, width, height } }` |
| `POST /v1/tasks` | `{ text, input?, mode?, model?, targetApp?, maxSteps? }` | `{ id }` (202). One task runs at a time; a second waits in line. |
| `GET /v1/tasks` | | `{ tasks: [task…] }`, newest first (the last 50) |
| `GET /v1/tasks/:id` | | `task` |
| `POST /v1/tasks/:id/stop` | | `{ ok: true }` |
| `POST /v1/stop` | | stops every task and clears the line: `{ ok: true, stopped: n }` |
| `POST /v1/act` | `{ commands, input? }` | `{ live, results: [{ line, verdict, reason? }] }` (see `headagent screen act`) |
| `POST /v1/confirm` | `{ id, allow }` | `{ ok: true }` |
| `POST /v1/voice` | audio bytes; `content-type: audio/wav`, `audio/webm`, `audio/ogg` or `audio/mpeg`; query `?run=1` also starts a task from what was said, `&input=…` | `{ text, taskId? }` |

`task` is `{ id, text, status, input, downgraded?, mode, model, targetApp?, createdAt, startedAt?,
endedAt?, steps: [{ step, thought, actions: [string], live }], output?, error? }` with `status` one of
`queued` | `running` | `paused` | `waiting` (for a confirmation) | `done` | `failed` | `approval` |
`took-over` | `out-of-steps` | `stopped` | `error`.

## WebSocket: `GET /v1/events?token=…`

The server sends JSON messages; the first is `hello`. Every message has `type` and `at` (ISO time).

| `type` | Fields | Meaning |
|---|---|---|
| `hello` | `version, protocol, settings, tasks, confirms` | sent on connect; `confirms` are the confirmations still open, each as a `confirm` event with `timeoutMs` set to the time it has left |
| `state` | `phase`: `idle` \| `listening` \| `thinking` \| `working` \| `paused` \| `waiting` \| `error` \| `done`, `taskId?`, `message?` | what the companion shows |
| `task` | `task` | a task was created or changed status |
| `step` | `taskId, step, thought, actions, live` | one look → act step |
| `target` | `taskId, x, y, action, phase`: `aim` \| `act` | screen coordinates (the input system's, the same space as `observe.screen`) of the action about to run (`aim`) or running (`act`); the overlay flies its cursor there |
| `confirm` | `id, taskId, action, reason, timeoutMs, x?, y?` | an action waits for the human; answer with `confirm` (or `POST /v1/confirm`). No answer within `timeoutMs` = **cancelled**. |
| `confirm-resolved` | `id, allow, by`: `human` \| `timeout` \| `stop` | |
| `transcript` | `text, final` | speech recognized from `/v1/voice` |
| `settings` | `settings` | settings changed |
| `log` | `level, message` | for a debug pane |

The client may send:

| `type` | Fields | Meaning |
|---|---|---|
| `confirm` | `id, allow` | answer a confirmation |
| `stop` | `taskId?` | stop one task, or all |
| `pause` / `resume` | | the human touched the mouse or keyboard (`pause`): the running task stops before its next action until `resume`; in `drive` input a `pause` stops the task (the human took over) |
| `task` | `text, input?, mode?, targetApp?` | same as `POST /v1/tasks`; answered with a `task` event |
| `ping` | | answered with `pong` |

## Stopping

- `POST /v1/stop`, a WebSocket `stop`, or SIGINT/SIGTERM to the server stop everything at once.
- The companion maps **Esc twice within one second** and **touching the mouse or keyboard** to
  `stop` / `pause` (it watches input with a listen-only hook; it never swallows keys).
