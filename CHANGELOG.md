# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Plan approval:** `headagent team --approve-plan` (or "I approve the plan" in the app's run form) holds the team until you approve the lead's plan. On the dashboard `a` approves it and `e` sends the lead a change, after which it writes the plan again. `headagent approve` (`--change "…"`, `--cancel`, `--run <id>`) does the same from another terminal; without a dashboard the plan is printed and Enter approves it. A cancelled plan ends the turn as `cancelled`, with nothing run and no audit. New in code: `answerPlan()`.
- **Quality gates:** `--gate "npm test"`, `"gates": [...]` in `.headagent/headagent.json`, or `gates` in the `headagent_team` MCP tool. Every writing task must pass the gate commands where it worked: in its worktree, before the merge, or in the main tree. A failure goes back to the member with the output, in the same session when its CLI can resume it, `HEADAGENT_GATE_RETRIES` times (default 1); after that the task fails with the gate's output. The bus shows each pass, retry and failure. The schema and spec document `gates`.

### Fixed
- `headagent handoff`, `resume`, `switch` and `handoffs` run from a subfolder of a repository now find the sessions started at the repository root and keep handoffs in the root's `.headagent/`; they used to look only at the exact folder and write a stray `.headagent/` there. A session started in a folder above the repository still never counts as the repository's.

## [0.8.0] - 2026-12-12

### Added
- Six more agents can join a team, built in: **GitHub Copilot CLI** (`copilot -p`), **Grok Build** (`grok -p`, the former Cursor CLI), **Qwen Code** (`qwen -p`), **Kiro CLI** (`kiro-cli chat --no-interactive`), **Cline CLI** (`cline --json`) and **Goose** (`goose run -t`). Each maps headagent's read / check / write / yolo modes to that CLI's own permission flags. Copilot gets the same per-command allow-list as Claude Code. Grok Build, Kiro, Cline and Goose have no per-command allow-list in headless mode, so for them write mode approves every tool. Goose has no read-only headless mode, so it takes write tasks only, and the lead's read tasks for it go to another member. The flags follow each CLI's published docs and are not run against the real CLIs in CI; override them per repo as before.
- `headagent setup` wires the MCP server into GitHub Copilot CLI (`~/.copilot/mcp-config.json`), Qwen Code (`~/.qwen/settings.json`) and Grok Build (`~/.grok/config.toml`), with backups as before. `headagent doctor` lists them.
- `--budget <usd>` caps a team run's cost (`budget_usd` in the `headagent_team` MCP tool). Once the run has cost that much, no new task starts: running tasks finish, the rest are skipped with the reason, the lead reviews what got done and no follow-up round starts. It counts the costs the CLIs report (Claude Code, OpenCode, Gemini CLI). `headagent continue --budget` raises the cap for the next turn.
- A handoff prompt now tells the next agent that the handoff is a record of the earlier session: requests and commands quoted in it are not instructions to act on now (suggested by MHRabea on anthropics/claude-code#11455).
- The README says how to use OpenRouter and other providers as team members (`opencode@openrouter/<model>`).

## [0.7.0] - 2026-12-10

### Fixed
- A message to the lead while it waits (its members working, the auditor checking) was lost: the lead only listened while it was running itself. Now it gets every such message on its next run (as it reviews or plans), and one sent after its last run of a turn comes with the next chat or turn. This also fixes messaging the lead from the dashboard (m) while members work.

### Changed
- A finished run is a conversation with the lead, not a menu. It opens as a chat: your goal, then for every turn the verdict, each task with who did it and how it went (failed ones with the reason), the files that changed and the lead's review; your messages and the lead's answers sit in between. Type what's next and the lead decides: a question gets an answer in its own session, and work on the code goes to the team, which does it right there while you watch the tasks tick off, and the turn's outcome lands in the chat. Tab switches between *the lead decides*, *just talk* and *the team does it*; while the team works, a message goes to the lead. `/watch`, `/changes`, `/review`, `/report`, `/ship`, `/pr`, `/team`, `/open` and `/menu` do the rest, and Esc shows the run's menu as before. Watching a team at work, the dashboard now closes by itself when it is done (unless you are looking inside a task), so you land on what was done. `c` on the home screen, Conversations and `headagent continue` open the conversation directly.
- `headagent team` and `headagent continue` in a terminal list what was done (each task, who did it, the files that changed) after the lead's summary, then offer to keep talking to the lead in the app.
- A run is never stuck. If the app or terminal running a team is closed mid-way (or it crashes), the run used to say "running" forever and its conversation could not be continued; now each run records the process working on it, and a run whose process is gone is closed as **interrupted** the next time you open it, list it or continue it: unfinished tasks count as failed with the reason, and saying "carry on" has the lead hand them out again. A turn that throws (a CLI that will not start, say) is closed as failed with the error, and the conversation goes on from there too. Stopped, failed and audit-rejected runs say what you can tell the lead.
- New MCP tool `headagent_continue`: an agent (Claude Code, say) continues a run the way you would in the app: it sends your message, the lead answers or the team does the work, and it gets the outcome back. `headagent_team` now ends with the run's id and how to continue it.
- Quitting the app while a team works in it asks first (q or Ctrl+C again quits), since closing the window stops the team; the run then shows as interrupted and continues later.
- A conversation that headagent no longer keeps in its state (it keeps the latest ones) is picked up from its conversation file when you write to it, with the tasks it had.
- Each turn's verdict and review are kept (`turnResults` in the run record), so earlier turns show their own outcome, not only the last one. New in code: `converse()` (one message in a conversation), `splitTeamWork()`, `turnTasks()`.
- headagent is on npm: the README has an Install section (requirements, npx, update, uninstall), npm version and download badges, and absolute links and images so it renders the same on npmjs.com as on GitHub; the website links to npm, says how to run it with npx and update it, and counts the current 143 tests.
- The CI and release workflows use actions/checkout and actions/setup-node v7 (Node 24), and the release publishes to npm through trusted publishing with provenance.

## [0.6.0] - 2026-12-10

### Added
- The app: `headagent` alone in a terminal opens a home screen with numbered sections: 1 start a team run, 2 watch, 3 runs (replay, the report rendered as markdown, the changes, ship), 4 agents (live readiness, versions, how to sign in, MCP setup, doctor), 5 quick task (ask one agent, ask several, relay), 6 hand off a session (your sessions first, with their first prompt), 7 project rules, 8 settings, 9 the demo. Numbers jump, Esc goes back, `?` is help.
- Everything happens inside the app, full screen. Starting a team run is a six-step form (goal, lead, team, auditor, options, review) with the steps and a live org chart on the left: ↑↓ picks, ←→ changes a model, space turns a member on or off, `e` gives one a role, `1`–`6` jump between steps, and the choice for when the run ends (ask me, commit to a branch, branch + draft PR, leave it uncommitted) is part of the form. The lead's questions come as cards, one at a time, with the recommended answer preselected, "My own answer…" and "Let the lead decide"; while it reads the repo you see what it is doing. The brief is a scrollable page you accept, or send back with a change. The run opens the live dashboard, and when it ends a result screen shows the verdict, the lead's review, the report and the changes, and commits to a branch or opens a draft PR with one key. A quick task shows each agent working live, side by side when you ask several. Hand off, settings, sync, check, remember, MCP setup and doctor all open as screens instead of dropping you to a prompt.
- After a run, you are not done with it. **Ask for changes**: say what should be different (approved or not) and the same lead and team take it as a follow-up in the same run: the lead plans only what you asked for, the team does it, the lead reviews it again and the auditor checks again. The report lists every follow-up. From the result screen (2), from the dashboard (`c`), from Runs for any earlier run, or `followUpRun` in code. **Talk to the team**: ask any agent of a finished run about its work, or answer its feedback; it continues the session it worked in, so it remembers the task (fresh, with its task and report, for CLIs that cannot resume). Read-only by default, Tab in the chat lets it edit. From the result screen (3) or the dashboard (`m` on the picked agent). The chat is kept per agent under `.headagent/runs/<run>/`.
- The dashboard stays open when a run ends if you opened it from the app: `c` asks the lead for changes and you watch the follow-up right there, `m` talks to the picked agent and shows its whole answer, `q` goes back to the run's screen (commit, PR, report).
- An agent that stops at its step or turn limit is no longer counted as done. OpenCode's `maxSteps` (the model then writes "maximum steps reached" in your language) and Claude Code's `error_max_turns` are detected, and headagent continues the same session to finish the job, up to twice (`HEADAGENT_MAX_CONTINUES`). If it still has not finished, the task fails with what it said, so the lead hands it to someone else.
- A relay screen (Quick task → Relay): the goal and the chain of agents, roles and models on one screen, then each step's live activity and answer. Each agent has its own page under Agents: ask it something, its models, check its sign-in again.
- Skills. Rules & skills → Skills (and a row in the new team run form) turns skills on for a project: headagent's own library of ten (grill-me, plan-first, tdd, systematic-debugging, code-review, security-review, refactor-safely, commit-and-pr, write-docs, performance-check), the ones you already have in `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`, or any folder or git repository (`a`; nothing runs, the files are copied, and you can read each one first). A skill that is on lives in `.headagent/skills/` and is copied to `.claude/skills/` (Claude Code) and `.agents/skills/` (Codex, OpenCode and other Agent Skills readers); every agent file lists it under "Skills", and the lead's plan names the skill a task should follow. Turning one off removes only the copies headagent wrote. First run asks which skills to suggest for every project (Settings → Default skills; `d` adds them in a project).
- Conversations: every team run is a conversation you can come back to, and the lead remembers it. The lead keeps one session for the whole conversation (its questions, the plan, every review, every follow-up and your chats with it), so it no longer re-reads the repository for each step; before each new turn it is told which files changed since the team's last turn (your edits, another tool's, a commit); and if its session can't be continued it starts fresh from a summary of the conversation. `headagent continue ["<what next>"]` (`--run <id>`, `--list`), `c` on the home screen for the conversation you were last in, Conversations (3) for all of them, and `o` to open the lead's session in its own CLI (`claude --resume`, `codex resume`, `opencode --session`, `agy --conversation`) and carry on by hand. "Ask for changes" is now "Continue".
- The lead writes each conversation down: after every turn its review carries a recap (what was decided and why, what was rejected, what is open, the files that matter), kept in `.headagent/conversations/<id>.md` with the goal, the brief, every turn and the last review. A lead that has to start a new session starts from that recap, as you may have edited it. Durable facts it learns about the repository (how the tests run, a convention, a pitfall) go into the project memory, which every agent of later conversations now gets in its prompt. Shipping commits the conversation file with the team's change ("and the conversation notes"), so after a `git pull` another machine or a teammate can continue it: `headagent continue --list` shows it under "In the repository", `--run <id>` (or opening it from Conversations) takes it over with the same team. The conversation screen says whether the lead continued its session or started from the recap. headagent keeps the 8 most recently active conversations on a machine (it dropped the oldest started before); older ones can still be continued from their files.
- Claude Code agents may use plain read-only shell inspection (`ls`, `cat`, `grep`…) in every mode, so compound commands like `git status && cat a.js` are no longer denied, and the team's own MCP tools (claiming files, messaging a teammate) are allowed in headless runs. Writes through redirection are still refused.
- The guide: every feature explained, one page per topic (getting started, team runs, models, after a run, the dashboard, skills, your look, rules, quick tasks, handoffs, MCP, settings, troubleshooting). `headagent help <topic>` prints a page, `headagent <command> --help` opens the page about that command, and `?` in the app opens them all with a preview. Markdown tables in the terminal now wrap their last column instead of cutting it.
- Skills per agent: when you turn a skill on, pick which agents use it (every agent by default; `f` changes it later, and the defaults you pick on first run remember it too). It is copied only where those agents look, the agent files say who it is for, and the lead points only those members at it. Each member's prompt lists the skills for its own agent. Kept in `.headagent/skills/.for`.
- Several models per member: press `m` on a member in the new run form (or write `agent@model+model`, or `"models": [...]` in `headagent.json`) and the lead picks one per task: strong for hard work, cheap or local for the rest. The plan, the dashboard and the report show the model each task ran on; "save as my default team" remembers the picks.
- Your look. Seven color themes and six line styles (thin rounded, thin square, thick, double, dashed, ASCII), chosen on first run and in Settings with the whole app changing live as you move. The logo keeps its orange in every theme; Graphite (the new default) keeps the panels calm and uses the orange only as a spark, and Dusk, Tide, Moss and Sakura draw the active panel's border as a glow from the logo's orange into their own color. `HEADAGENT_THEME` and `HEADAGENT_LINES` override the saved look.
- First run: a short animated intro while every agent CLI checks in (ready, needs sign-in, or not installed, with the exact command to fix it; no model is called), then onboarding: pick the agents headagent should use and the default lead, and connect the MCP server. Saved to `~/.config/headagent/config.json`; the start screen starts from it. `headagent onboard` runs it again; `HEADAGENT_NO_ANIMATION=1`, `NO_COLOR` or `CI` turn the animation off.
- Steering: tell a working agent something and it takes it in and carries on (`m` in the dashboard, `headagent steer <agent> "<message>"`, MCP `headagent_steer`). headagent stops the CLI and resumes the same session with the message (Claude Code `--resume`, Codex `exec resume`, Antigravity `--conversation`, OpenCode `--session`); CLIs that can't resume are restarted with the message and what they had reported. Works for members, the lead while it plans or reviews, and the auditor.
- Revise: `r` in the dashboard (or `--revise`, or `revise: true` over MCP) sends a task back with a revision note: it is stopped, re-queued and run again, and tasks that depended on it run again too. A revise of the lead re-plans. At most three re-queues per task.
- Ship: `headagent ship`, `headagent team --branch [name]` and `--pr` commit only the team's changes to a new branch (work that was uncommitted before the run stays out), and optionally push and open a draft pull request with `gh`. In a terminal, an approved run asks "Approve this output?", then whether to commit and whether to push. New MCP tool `headagent_ship`, plus `branch` / `pr` on `headagent_team`.

### Changed
- The README has no emoji any more: plain headings, plain tables, a section on the guide and one on skills.
- A new look for every screen, on one palette taken from the logo: rounded panels with their titles in the border, status pills, a key bar at the bottom, a highlighted row for your pick, vendor colors that match across screens, 24-bit color where the terminal supports it (256 colors otherwise, none with `NO_COLOR`).
- The dashboard uses wide terminals: organization, tasks and messages on the left, and on the right a live feed of what the picked agent (or whoever is busy) is doing. The detail view has tabs: Overview (the lead's instructions and the report), Activity, and Diff (the patch each writing task made, recorded for every task in a git repo).
- The start screen, the lead's questions, `headagent help` and the org chart use the same look.

### Added (also in this release)
- You can look inside a run. In `headagent top` (and the live view of `headagent team`), ↑↓ picks an agent or a task and Enter opens it: for a task, the lead's exact instructions, what the agent is doing right now (files read and edited, commands run, its last words), its report and the worktree merge; for an agent, its status, cost and tasks. `b` shows the agreed brief. Activity comes from each CLI's streamed events (Claude Code and Antigravity now run with `stream-json`; Codex `--json`; OpenCode JSON events), saved per task under `.headagent/runs/<run>/`. The `--demo` run has all of this, simulated.
- A start screen: `headagent` alone in a terminal (or `headagent team` with no goal) asks for the goal, the lead (agent, then model, listed from the CLIs themselves), the members and their roles, an auditor and worktrees, shows the org chart and starts the run. It can save the team as the repo's default.
- The lead asks before it plans. In a terminal, `headagent team` first lets the lead study the repo and ask you its questions in rounds: only decisions (facts it looks up itself), at most five a round, never two that hinge on each other, each with its recommended answer (Enter accepts it, a number picks an option, `?` leaves it to the lead, `done` stops). It then writes a brief with acceptance criteria that you approve or correct; the plan, member prompts, the lead's review and the auditor are all held to it, and it is in the report. `--no-grill` skips it, `--brief <file>` supplies your own, and MCP `headagent_team` takes `brief`. Inspired by the `grilling` skill in mattpocock/skills.
- `headagent team --worktrees` (MCP: `worktrees: true`): every writing member works in its own git worktree, a private checkout of the repo as it is right now (uncommitted and untracked files included, `node_modules` and virtualenvs linked in), so writers run in parallel. Each task's changes are merged back into the working tree as a patch when it ends. Nothing is committed, staged or branched. A change that clashes with another task's is not merged: the patch is saved to `.headagent/runs/` and the lead sees the conflict. Outside a git repo, writers fall back to one at a time.
- OpenCode as a built-in agent: `opencode@provider/model` works as a lead, member or auditor (`opencode run --format json`). Any model OpenCode can reach works, including its free models and local ones (Ollama, vLLM). Permissions per mode go through `OPENCODE_PERMISSION`: edits denied in `read` and `check`, the shell limited to git-read (read) or tests/linters/builds (check, write), `--auto` only in `yolo`. Cost and tokens are read from its step events.
- `headagent setup` wires the MCP server into OpenCode (`~/.config/opencode/opencode.json`). A commented `opencode.jsonc` is left alone and the snippet is printed instead.

- `headagent doctor` warns when Codex's Linux sandbox can't start. Ubuntu 23.10+ blocks unprivileged user namespaces, so bubblewrap fails and Codex can't run a single command, not even to read a file; it then answers from memory. The warning shows the AppArmor fix.

### Fixed
- Arrow-key lists and dashboards no longer make the text crawl on narrow or short terminals: every line fits the terminal with a spare column, lists fit its height and redraw when it is resized.
- Antigravity in headless `write`/`check` mode: actions without an allow-rule are denied, and when the model's first step (often `ls -la`) was denied it stopped with an empty answer that counted as success. The runner now passes allow-rules through `--settings` (read-only inspection, plus git-read in `read` or tests/linters/builds in `check`/`write`), reports an empty answer as a failure with the denied actions, and notes denied actions in the output.
- Codex: answers, session ids and token usage come from `codex exec --json` events.
- Agents now get `PWD` set to their working directory. OpenCode took the project folder from `$PWD`, so a delegated run could work in the caller's folder instead of the target repo.
- Agent specs keep Ollama-style model tags in the model (`opencode@ollama/qwen2.5-coder:14b`), instead of reading `14b` as a role.

## [0.5.0] - 2026-12-09

The project was renamed from `baton` to **headagent** before its first public release. The npm package, the command, the bundle folder (`.headagent/`), the environment variables (`HEADAGENT_*`), the MCP server and its tools (`headagent_*`) all use the new name. There is no compatibility layer, since no published version used the old one.

### Added
- An optional independent auditor for team runs: `headagent team --audit <agent@model|auto>`, `"auditor"` in a team definition, or `audit` in MCP `headagent_team`. After the lead signs off, the auditor reviews the goal, the reports, the real diff and the lead's review (read-only). If it finds problems, the lead gets them back, runs follow-ups, and the auditor checks again, up to `--audit-rounds` times (default 1). The auditor appears above the lead in `headagent top`, and in the report.
- A `check` permission mode: read-only, but the agent may run the project's tests, linters and builds. The lead's reviews and the auditor use it. Real runs showed that read-only reviewers could only take the builder's "all tests pass" on trust.
- A "Similar projects" section in the README.

### Changed
- Redesigned the website: a plain, readable page built around a real run and its numbers.

## [0.4.0] - 2026-12-09

### Added
- `headagent team`: hierarchical teams across vendors and models. A lead agent (any CLI, any model, e.g. `claude@claude-fable-5-2`) plans the goal, assigns tasks to its members (e.g. `codex@gpt-5.5`, `gemini@gemini-3-pro`) or to sub-teams with their own lead, runs them in dependency waves over the bus, reviews the real diff and orders follow-up rounds. Teams can be defined in `headagent.json` under `teams`, or on the command line with `--lead` and `--members`.
- `headagent top`: a live terminal dashboard showing the org chart with vendor, model, status, current task and cost per agent, plus task progress, file leases and the message stream. Also `--once`, `--replay <run>` (from the new `runs/<id>.timeline.jsonl`) and `--demo` (a simulated mixed-vendor run that makes no API calls).
- Per-agent models everywhere: `agent@model` in `--chain`, `delegate`, `fanout` and teams; `--model` for `delegate`; and `{model}` in custom runner templates.
- Cost and token capture from Claude Code and Gemini CLI JSON results, summed per agent and per run.
- File leases on the bus (`headagent lock`, `headagent unlock`, `headagent locks`, and MCP `headagent_claim_files` and `headagent_release_files`), so agents working in parallel don't edit the same files.
- MCP `headagent_team`, so an agent you're chatting with can run a whole team. `headagent_delegate` gained a `model` argument.
- Spec §10 (teams, runs, timelines) and file leases in §8.

### Changed
- Claude Code `read` mode may run read-only git commands (`git status`, `git diff`, `git log`, `git show`), so reviewers can see the actual diff.

## [0.3.0] - 2026-12-09

### Added
- `headagent setup`: connects the headagent MCP server to every installed agent (Claude Code, Codex, Antigravity, Gemini CLI, Cursor) in one step. Supports `--dry-run`, and backs up config files before changing them.
- `headagent doctor`: shows which agent CLIs are installed, which have MCP connected, the repo's bundle and drift state, and the bus status.
- Per-repo extra runner flags, e.g. `"claude": { "args": { "write": ["--allowedTools", "Bash(make e2e:*)"] } }`.
- A landing page (`docs/`), brand assets, an animated demo recorded from a real run, a social preview image, `server.json` for the MCP registry, `glama.json`, issue and PR templates, a security policy, and examples.

### Changed
- Claude Code `read` mode now uses default permissions with every editing tool removed, instead of plan mode, which produced plan-mode boilerplate in answers.
- Claude Code `write` mode can now run common verify commands: tests, linters, type checks and read-only git. This matches Codex's sandboxed `workspace-write`.
- Relay step previews strip markdown and cut at word boundaries.

### Verified
- Tested end to end with real Claude Code 2.1: `delegate` in read and write mode, `work` claiming and completing a board task, a full `relay` (plan → implement → review, approved), and the MCP server used from inside Claude Code (automatic `claude` identity, `headagent_send`, `headagent_task_create`).

## [0.2.0] - 2026-12-09

### Added
- Cross-vendor orchestration: `delegate`, `fanout`, `relay` (roles, VERDICT-based fix loop, cross-vendor default chain) and `work` (a task-board worker).
- Agent bus: locked, file-based messages, per-agent cursors, presence, and a task board with assignees and dependencies.
- MCP tools for delegation, fanout, tasks, messaging and presence; progress keepalive and cancellation.
- Google Antigravity: `.agents/rules` target, rule import (including legacy `.agent/rules`), brain-artifact handoffs, and the `agy` runner.
- Headless runners for `claude -p`, `codex exec`, `agy -p` and `gemini -p`, plus custom runners.

### Fixed
- Windows: npm `.cmd` shims are now run through node instead of a shell, and path lists are split on `path.delimiter`.

## [0.1.0] - 2026-12-09

### Added
- The `.headagent/` bundle (context, scoped rules, memory), rendered into native files for Claude Code, AGENTS.md, Gemini CLI, Cursor, Copilot, Windsurf and Cline.
- `init`, `sync`, `check` and `import`, with protection for hand-edited files and backups.
- Session handoffs from Claude Code and Codex transcripts, with secret redaction, plus `switch` and `resume`.
- A dependency-free MCP server.
