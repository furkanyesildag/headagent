<div align="center">

<a href="https://furkanyesildag.github.io/headagent/"><img src="https://furkanyesildag.github.io/headagent/assets/banner.png" alt="headagent: your AI coding agents, working as one team. You ask the lead for rate limiting and a retry banner; the lead (Claude Fable 5.2) hands the work to Codex, Antigravity, a local OpenCode model and a Claude reviewer, a Codex auditor agrees, and the run is approved for $1.24" width="100%"></a>

**Your AI coding agents, working as one team.**<br>
Talk to one lead and it runs Claude Code, Codex, Antigravity and OpenCode for you: the lead (say Claude Fable 5.2) asks you what it needs to know, plans the work and assigns it to GPT, Gemini, other Claude models or a free local model, and an optional auditor from another vendor checks the lead. They message each other, share a task board, review each other's work and hand off unfinished sessions. You watch the whole team live in your terminal, and when it is done you keep talking to the lead.<br>
Local-first · zero dependencies · MCP server included · MIT

**New: [the screen agent](#screen-agent-talk-it-clicks).** Hold <kbd>Ctrl</kbd>+<kbd>Space</kbd> and say it: it looks at your screen, clicks and types, and asks before anything risky. It runs on your Claude Code or Codex sign-in, no API key.

[![npm version](https://img.shields.io/npm/v/headagent?color=cb3837&label=npm)](https://www.npmjs.com/package/headagent)
[![npm downloads](https://img.shields.io/npm/dm/headagent?color=cb3837)](https://www.npmjs.com/package/headagent)
[![CI](https://github.com/furkanyesildag/headagent/actions/workflows/ci.yml/badge.svg)](https://github.com/furkanyesildag/headagent/actions/workflows/ci.yml)
![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen)
![node ≥ 18](https://img.shields.io/badge/node-%E2%89%A518-blue)
[![MCP server](https://img.shields.io/badge/MCP-server-8A2BE2)](https://glama.ai/mcp/servers/furkanyesildag/headagent)
![Linux · macOS · Windows](https://img.shields.io/badge/os-linux%20%C2%B7%20macos%20%C2%B7%20windows-informational)
[![license: MIT](https://img.shields.io/badge/license-MIT-black)](https://github.com/furkanyesildag/headagent/blob/main/LICENSE)

```bash
npm install -g headagent
```

[Install](#install) · [Quick start](#quick-start) · [Guide](#the-guide) · [Teams](#teams-one-lead-any-models) · [Screen agent](#screen-agent-talk-it-clicks) · [Conversations](#conversations-pick-up-where-you-left-off) · [Skills](#skills) · [Orchestration](#orchestration-agents-working-together) · [Agent bus](#the-agent-bus) · [Handoffs](#handoffs) · [Shared context](#one-context-every-agent) · [MCP](#mcp-server) · [Safety](#safety-model) · [Examples](https://github.com/furkanyesildag/headagent/tree/main/examples) · [Spec](https://github.com/furkanyesildag/headagent/blob/main/spec/HEADAGENT-SPEC.md) · [Website](https://furkanyesildag.github.io/headagent/)

<img src="https://furkanyesildag.github.io/headagent/assets/promo.gif" alt="A 46-second tour of headagent: the intro while Claude Code, Codex, Antigravity and OpenCode check in; the home menu; setting up a team (Claude Fable leads Codex, Antigravity and a local OpenCode model, with a Codex auditor); the lead's questions with recommended answers; the live dashboard; messaging a working agent; a task's instructions and activity; approving and shipping to a branch" width="100%">

<sub>Every screen is headagent's own; the team run in the middle is the <b>simulated</b> demo (<code>headagent team --demo</code>, no API calls), so you can try it before installing anything. Real runs with real numbers are in <a href="#verified-with-real-agents">Verified with real agents</a>. <a href="https://furkanyesildag.github.io/headagent/assets/promo.mp4">MP4</a></sub>

</div>

---

## Why headagent?

You already pay for more than one coding agent. Each is better at something, and each lives on its own island:

- **Separate context.** `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules`, `.agents/rules`, Copilot instructions… the same rules copy-pasted into files that slowly drift apart.
- **No way to talk.** Claude can't ask Codex to implement something. Antigravity can't review Claude's diff. Nobody knows who's editing `auth.ts`.
- **Nobody is in charge.** Each vendor's sub-agents are that vendor's models only. You can't put Claude in charge of GPT and Gemini, and you can't see who is doing what.
- **Work dies with the session.** Rate limit at 80%? Context compacted? The plan, the half-done todo list and the failing test live in a transcript only one tool can read.

Vendors have promised interoperable agent context, but there's no spec yet. **headagent is the small, boring, working layer you can use today**, and its format is an [open draft spec](https://github.com/furkanyesildag/headagent/blob/main/spec/HEADAGENT-SPEC.md).

## What you get

| | | |
|---|---|---|
| **The app** | `headagent` | Press a number: start a team (a full-screen form with a live org chart, the lead's questions as cards, the brief, the dashboard, then commit or PR from the result screen; afterwards ask for changes or talk to any agent about its work), watch it, look back at runs, check which agents are ready. First run shows which CLIs are signed in and sets your defaults. |
| **Teams** | `team` · `top` | A lead agent on any model asks you first, splits the goal, assigns tasks to members on other vendors and models (sub-teams too), reviews the result and orders follow-ups. You watch it live. |
| **Continue** | `continue` · `c` | Every run is a conversation you come back to. The lead keeps one session for all of it, is told what changed in the code since, and can be opened in its own CLI to carry on by hand. |
| **Models** | `agent@a+b` · `m` | Give a member several models and the lead picks one per task: a strong model for the hard change, a cheap or local one for the rest. Agents that stop at their step limit are continued automatically. |
| **The guide** | `help <topic>` · `?` | Every feature explained, one page per topic, in your terminal and inside the app. |
| **Steer** | `m` · `r` · `steer` | Tell a working agent something mid-task (it resumes its own session with your message), or send a task back for a revision. |
| **Ship** | `ship` · `--pr` | Commit only the team's changes to a new branch, push, open a draft PR. |
| **Screen agent** | `screen` · companion app | Hold Ctrl+Space and say it: it looks at your screen, clicks and types, and asks before anything risky. Runs on your Claude Code or Codex sign-in (no API key), and your agents can use the screen over MCP. |
| **Orchestrate** | `relay` · `delegate` · `fanout` · `work` | Plan with one agent, build with another, review with a third. Fan a question out to all of them. Turn any CLI into a worker. |
| **Talk** | the agent bus | Agents message each other, share a task board with assignments and dependencies, and lease files so parallel edits never collide. All over MCP, from inside their normal sessions. |
| **Hand off** | `switch` · `handoff` · `resume` | Move an unfinished session to another agent with goal, plan, files, failing commands and git state. |
| **Share context** | `init` · `sync` · `remember` | One `.headagent/` folder → every agent's *native* rule format, with shared memory. |
| **Skills** | Rules & skills | Turn skills on per project: ten of headagent's own (code review, test-first, systematic debugging, grill-me…), the ones in your `~/.claude/skills` and `~/.agents/skills`, or any folder or git repo. They land in `.claude/skills` and `.agents/skills`, every agent file lists them, and the lead tells members which to follow. Each skill can be for every agent or just the ones you pick. |
| **Your look** | Settings | Seven color themes (some glow from the logo's orange into their own color) and six line styles, picked with a live preview on first run. |

## Install

headagent is a single npm package with no dependencies. You need **Node.js 18 or newer** and at least one agent CLI you are signed in to: [Claude Code](https://docs.claude.com/en/docs/claude-code), [Codex CLI](https://github.com/openai/codex), [Antigravity](https://antigravity.google/) (`agy`) or [OpenCode](https://opencode.ai/). headagent drives them with your own logins, so it needs no API key of its own.

```bash
npm install -g headagent     # install the headagent command
headagent --version          # check it
headagent team --demo        # watch a simulated team, no agents or API calls needed
```

Prefer not to install globally? Every command also runs through npx: `npx -y headagent <command>`. The MCP snippets below use npx, so agents always get the current version.

| To | Run |
|---|---|
| Update | `npm install -g headagent@latest` |
| See what changed | [CHANGELOG.md](https://github.com/furkanyesildag/headagent/blob/main/CHANGELOG.md) |
| Uninstall | `npm uninstall -g headagent` (your `.headagent/` folders and agent configs stay; `headagent setup` keeps backups of every config it edited) |

## Quick start

```bash
headagent setup                      # connect headagent's MCP server to every agent on this machine (backs up configs)
headagent doctor                     # what's installed, what's connected, what to fix

cd your-repo
headagent init                       # import CLAUDE.md, AGENTS.md, Cursor/Copilot/Windsurf/Antigravity rules → .headagent/

headagent                            # the app: 1 start something · 2 watch · 3 runs · 4 agents · 5 quick task · 6 hand off · 7 rules · 8 settings · 9 demo

# or all in one line:
headagent solo "Build the onboarding: three screens and an empty state"   # one agent does it all, a second one looks once
headagent team "Add rate limiting with tests and docs" \
  --lead claude@claude-fable-5-2 \
  --members backend=codex@gpt-6-luna,frontend=antigravity@gemini-4-hydrogen-medium,docs=opencode@ollama/qwen2.5-coder:14b \
  --audit auto --worktrees --branch
headagent top                        # live org chart, tasks, messages and cost (in any terminal)
headagent team --demo                # see the dashboard with a simulated team, no agents needed

headagent relay "Add a /health endpoint with tests"          # plan → implement → cross-review
headagent fanout "Is there a race in src/queue.ts?" --to claude,codex,antigravity
headagent continue "now add rate limits per API key"   # the same lead and team, and the lead remembers
headagent switch codex               # hit your Claude limit? continue in Codex, with full context
```

After `headagent setup`, every agent is on the bus, so you can simply ask one to coordinate the others ([lead-agent prompt](https://github.com/furkanyesildag/headagent/blob/main/examples/lead-agent-prompt.md)).

### The guide

Every feature has a page in the built-in guide. Press `?` anywhere in the app, or print a page in your terminal:

```bash
headagent help             # every command, and the list of pages
headagent help team        # how a team run works: the form, the brief, plan, work, review, audit
headagent help models      # picking models, several per member, local models, step limits
headagent help after       # conversations: continue where you left off, talk to the team, ship
headagent help dashboard   # watching, looking inside, steering and revising
headagent help skills      # skills per project and per agent
headagent team --help      # any command's --help opens its page
```

The other pages: `start`, `look`, `rules`, `quick`, `handoff`, `mcp`, `config`, `trouble`.

### Verified with real agents

This isn't a mock-up. Each of these was run end to end against the real CLIs: **Claude Code 2.1**, **Codex CLI 0.175**, **Antigravity CLI 1.5** (Gemini 4 Hydrogen) and **OpenCode 1.18**:

| Scenario | Result |
|---|---|
| `headagent team` with lead **claude-fable-5-2**, members **claude-sonnet-5-6** (builder) and **claude-haiku-5-5** (tester, reviewer) | lead planned 3 tasks, members built + tested + documented, lead asked for 1 fix, then **approved** · 2 rounds · 2 min 37 s · $1.50 · 16/16 tests pass |
| `headagent team --audit claude@claude-fable-5-2` (lead sonnet, builder haiku) | auditor approved, but flagged that nobody except the builder had run the tests, and that `wordCount(null)` returned 1 · $0.46. That led to the `check` mode. |
| the next run, on that `null` finding, with `check` mode | the auditor ran `npm test` itself (28/28), confirmed the new tests would have failed before the fix, and approved · $0.34 |
| **Mixed team:** lead **claude-fable-5-2**, builder and auditor on **OpenCode** with a free local model (`inkling/inkling-2-mini` on vLLM), tester **claude-haiku-5-5** | the local builder got stuck in a loop and said so in its report; the lead caught it in review, gave the implementation to the Haiku tester, which wrote it (9/9 tests pass); the OpenCode builder wrote the README; the OpenCode auditor ran the tests itself and approved · $1.29, of which $1.27 the lead, $0.01 Haiku, $0 the local model |
| `headagent team --worktrees`, lead **claude-sonnet-5-6**, two **claude-haiku-5-5** writers | both writers started at once, each in its own git worktree (new helper + tests each); their changes merged back cleanly, then a third task wired them together · lead approved · 26/26 tests · $0.21 · no worktree left behind, nothing committed |
| **Four vendors, one team:** lead **claude-fable-5-2**; library on **Antigravity** (`gemini-4-hydrogen-medium`), CLI on **Codex** (`gpt-6-luna`), docs on **OpenCode** (local model); `--worktrees`; auditor **Codex** | all three writers delivered in round 1 and their worktrees merged cleanly (56/56 tests). The Codex auditor then rejected the result: inside its sandbox the CLI's spawn tests fail with `EPERM`, because Codex's sandbox blocks the sockets Node uses for child-process pipes. The lead had called that environmental; the auditor didn't buy it. Since then, reviewers and auditors are told to report their own sandbox limits instead of counting them as defects · $1.78 |
| An earlier four-vendor run | Antigravity returned empty answers: headless `agy` denies any command without an allow-rule, and its first step is usually `ls -la`. The lead noticed and gave the work to Codex; headagent now passes allow-rules and treats an empty answer as a failure · approved after one audit round · $2.26 |
| Codex and Antigravity alone, `read` mode, asked to create a file | both answered the question and refused the write |
| OpenCode alone, `read` mode, asked to create a file | answered the question; the file was not created (edits denied, shell limited to git-read) |
| `headagent delegate claude "...is there a bug?"` (read) | found the bug; no files changed |
| `headagent delegate claude "fix it + add tests"` (write) | fixed it, wrote tests, ran `node --test` |
| `headagent work --as claude` on a board task | claimed it, did it, reported back to the creator's inbox |
| `headagent relay` plan → implement → review | **approved** in 66 s (the demo at the top) |
| Claude Code using headagent **over MCP** | joined the bus as `claude` automatically, messaged Codex, created a task for it |

<img src="https://furkanyesildag.github.io/headagent/assets/team-real.svg" alt="headagent top replaying a real four-vendor run: Claude Fable 5.2 leads Codex, Antigravity and OpenCode in worktrees, with a Codex auditor" width="100%">

<sub>A real four-vendor run (the earlier one in the table), replayed with <code>headagent top --replay</code> from its recorded timeline: Claude leads Codex, Antigravity and OpenCode, each writer in its own worktree, Codex audits.</sub>

<img src="https://furkanyesildag.github.io/headagent/assets/team-opencode.svg" alt="headagent top replaying the mixed run: Claude Fable 5.2 lead, OpenCode builder and auditor on a local model, Claude Haiku tester" width="100%">

<sub>The mixed run: Claude leads, OpenCode works on a free local model. Replayed from its timeline.</sub>

The Gemini CLI runner follows its official headless docs but hasn't been run for real: Gemini CLI no longer signs in personal Google accounts, so use Antigravity (`agy`) for Gemini models, or Gemini CLI with an API key. If your CLI version behaves differently, override its runner ([custom runners](#custom-runners)) and please [open an issue](https://github.com/furkanyesildag/headagent/issues/new?template=agent_support.yml).

**Codex on Linux:** its sandbox needs unprivileged user namespaces. Ubuntu 23.10+ blocks them, and then Codex can't run any command, not even to read a file. `headagent doctor` detects this and shows the AppArmor fix. Inside its sandbox, Codex also can't open sockets, so tests that spawn child processes with pipes fail there with `EPERM`.

## Supported agents

| Agent | Context file headagent writes | Scoped rules | Handoff *from* (reads its sessions) | Headless runner (relay/delegate/work) | MCP bus |
|---|---|---|---|---|---|
| **Claude Code** | `CLAUDE.md` | inlined | transcripts | `claude -p` | yes |
| **Codex CLI** | `AGENTS.md` | inlined | rollouts | `codex exec` | yes |
| **Google Antigravity** (IDE + `agy`) | `AGENTS.md` / `GEMINI.md` + `.agents/rules/` | `trigger: glob / model_decision` | brain artifacts (`task.md`, plan, walkthrough) | `agy -p` | yes |
| **Gemini CLI** | `GEMINI.md` | inlined | — | `gemini -p` | yes |
| **OpenCode** (any provider, incl. free and local models) | `AGENTS.md` | inlined | — | `opencode run` | yes |
| **GitHub Copilot** (CLI + VS Code) | `.github/copilot-instructions.md` + `AGENTS.md` | `applyTo` | — | `copilot -p` | yes |
| **Cursor** | `.cursor/rules/*.mdc` | `globs` | — | its CLI is now Grok Build ↓ | yes |
| **Grok Build** | `AGENTS.md` | inlined | — | `grok -p` | yes |
| **Qwen Code** | `AGENTS.md` | inlined | — | `qwen -p` | yes |
| **Kiro CLI** | `AGENTS.md` | inlined | — | `kiro-cli chat --no-interactive` | yes |
| **Cline CLI** | `AGENTS.md` | inlined | — | `cline --json` | yes |
| **Goose** | `AGENTS.md` | inlined | — | `goose run -t` (write tasks only) | yes |
| **Screen agent** (built in) | — | — | — | `headagent screen` (sees the screen, uses mouse and keyboard; [below](#screen-agent-talk-it-clicks)) | — |
| **Windsurf** | `.windsurf/rules/*.md` | `trigger` | — | — | yes |
| Amp, Junie, Jules, Zed, Aider… | `AGENTS.md` | inlined | — | via [custom runner](#custom-runners) | yes |

The runners for Copilot CLI, Grok Build, Qwen Code, Kiro, Cline and Goose follow each CLI's published headless docs. CI does not run them against the real CLIs, so if a flag changes, override it with a [custom runner](#custom-runners) and please open an issue. Grok Build, Kiro, Cline and Goose have no per-command allow-list in headless mode, so for them **write mode approves every tool** (the same as yolo). Use `--worktrees` to keep their changes in a separate checkout. Goose has no read-only headless mode, so it only gets write tasks, and the lead's read tasks go to another member.

**OpenRouter, Ollama and other model providers.** Any provider an agent's CLI supports works as a team member. With OpenCode: `opencode@openrouter/anthropic/claude-sonnet-5-6` (set `OPENROUTER_API_KEY`), `opencode@ollama/qwen2.5-coder:14b` locally. Goose, Cline and Qwen Code have their own OpenRouter providers too; set them up in that CLI and pass the model with `@model`.

## One maker, one critic: the default

`headagent solo "<what you want>"` (and the app, unless you add helpers) gives the whole job to **one agent in one session, in your own words**, the way you would in its own CLI. No lead rewrites the request and nothing is split. When it is done, a second agent that took no part (a cheaper model) opens the result, looks at it **once** and says what is weak; the maker fixes that in the same session. Small changes and questions skip the second look, `--audit none` turns it off, and what you say next continues the same session.

Use it for an app, a design or a feature that should feel made by one hand. Use a team for work that splits into independent parts, or to mix agents from several vendors.

## Teams: one lead, any models

`headagent team` builds an org. **One lead agent on any model plans the goal.** It splits the goal into tasks and assigns each one to the member best suited for it. Members can be other vendors, other models, or a sub-team with its own lead.

```bash
headagent team "Add rate limiting to the public API and a retry banner in the web app" \
  --lead claude@claude-fable-5-2 \
  --members backend=codex@gpt-6-luna,frontend=antigravity@gemini-4-hydrogen-medium,review=claude@claude-sonnet-5-6:review
```

Members are written as `[name=]agent[@model][:role]`. Roles like `review`, `audit`, `research` or `plan` make a member read-only. Models go straight to each CLI's own `--model` flag, so anything that CLI accepts works. Leave a model out to use the CLI's default.

**A member can have several models.** Join them with `+` (`opencode@ollama/qwen3:14b+opencode/glm-5-free`), list them as `"models": [...]` in `headagent.json`, or press `m` on a member in the app's new run form. The lead then picks one per task: a strong model for the hard change, a cheap or local one for the mechanical work. The plan, the dashboard and the report show which model ran each task.

How a run goes:

0. **Brief.** In a terminal, the lead first studies the repo and asks *you* what it can't find out itself: scope, edge cases, interfaces, what "done" means. It asks in rounds, each question with its own recommended answer (Enter accepts it), and only questions that don't hinge on another open one. Facts it looks up itself. Then it writes a brief with acceptance criteria, which you approve or correct. The plan, the members, the lead's review and the auditor all work from that brief. `--no-grill` skips this; `--brief <file>` brings your own. (The round-by-round interview is inspired by the `grilling` skill in [mattpocock/skills](https://github.com/mattpocock/skills).)
1. **Plan.** The lead studies the repo (read-only) and returns a task plan: who does what, in which mode, and after which other tasks.
2. **Execute.** Tasks run in waves on the shared bus. Independent tasks run in parallel and each member gets the results of the tasks it depends on. By default only one task edits files at a time. With `--worktrees`, every writing member gets its own git worktree (a private checkout of the repo as it is right now, uncommitted changes included), so writers run in parallel too; when a task finishes, its changes are merged back into your working tree. Nothing is committed or staged. If two tasks change the same lines, the second one is not merged: its patch is saved under `.headagent/runs/` and the lead sees the conflict in its review. Members can message each other and lease files while they work.
3. **Review.** The lead reads the results and the real `git diff`, then answers `VERDICT: APPROVE` or `CHANGES` with follow-up tasks. Follow-ups run for up to `--rounds` extra rounds (default 1).
4. **Audit (optional).** With `--audit codex@gpt-6-luna` (or `--audit auto`, which picks a different vendor than the lead), an independent auditor reviews the goal, the members' reports, the real diff and the lead's sign-off. If it answers `CHANGES`, its findings go back to the lead, which plans and runs follow-ups. Then the auditor checks again, up to `--audit-rounds` times (default 1). If it still disagrees, the run ends as `audit-rejected` and the findings are in the report.
5. **Report.** You get a full report in `.headagent/runs/`, with cost per agent where the CLI reports it (Claude Code) and tokens for the others.

**What agents may do.** When an agent needs something beyond tests, builds and file edits (another command, an app such as Safari, a web page), the run asks you. A Claude Code member waits for your answer instead of being refused: the dashboard shows the question on top (`y` allow, `a` always allow that kind of command for the rest of the run, `n` no), and so does the conversation (`/allow`, `/always`, `/deny`). With full access (`--access full`, or "What agents may do" in the run form, also changeable mid-run with `/models`) nothing is asked: writers run with their CLI's full autonomy. `--access safe` refuses everything outside the usual permissions without asking, which is the default when nobody watches the run. Codex and the other CLIs cannot ask while they work; give them full access if they need more.

**Approve the plan first.** With `--approve-plan` (or "I approve the plan" in the app's run form), nobody works until you approve the lead's plan. Press `a` on the dashboard to approve or `e` to tell the lead what to change, and it writes the plan again. From another terminal, use `headagent approve` (or `--change "…"`, or `--cancel`). Without a dashboard, the plan is printed and Enter approves it.

**Quality gates.** `--gate "npm test"`, or `"gates": ["npm test", "npm run lint"]` in `.headagent/headagent.json`, makes every writing task pass those commands where it worked: in its worktree before the merge, or in the main tree. If a gate fails, the member gets the output and fixes the code. If it still fails (`HEADAGENT_GATE_RETRIES`, default 1), the task fails, and the lead sees why. Read tasks are not gated. An Xcode project gets a gate by itself when you set none (on a Mac with Xcode): every writing task must leave the app building, and compiler errors go back to the member. `"gates": []` or `HEADAGENT_AUTO_GATES=0` turns that off.

**Members remember.** A member's next task continues the session of its last one, across review rounds and follow-ups, so it knows what it built and why. This needs a CLI that can resume a session; in worktrees, or for a member that takes tasks side by side, it gets its own earlier reports instead. `HEADAGENT_MEMBER_SESSIONS=0` starts every task fresh. When all members run on the same CLI, the lead gives one member a whole piece of work rather than splitting it.

**Cap the cost.** `--budget 5` (or `budget_usd` in the MCP tool) stops a run from starting new tasks once it has cost $5. Running tasks finish, the rest are skipped with the reason, and the lead reviews what got done. The cap counts the costs the CLIs report (Claude Code, OpenCode, Gemini CLI); CLIs that only report tokens are not counted. `headagent continue "…" --budget 10` raises the cap for the next turn.

Keep your org in `.headagent/headagent.json` and run it with `headagent team "<goal>"` (or `--team <name>`):

```json
{
  "teams": {
    "default": {
      "lead": "claude@claude-fable-5-2",
      "auditor": "codex@gpt-6-luna",
      "members": [
        "backend=codex@gpt-6-luna:API and database",
        { "name": "frontend", "agent": "antigravity", "model": "gemini-4-hydrogen-medium", "role": "leads the UI sub-team",
          "members": ["ui=opencode@ollama/qwen2.5-coder:14b", "a11y=claude@claude-haiku-5-5:accessibility audit"] },
        "review=claude@claude-sonnet-5-6:security review"
      ]
    }
  }
}
```

A member with its own `members` is a **sub-team**. It plans and reviews its part exactly the way the top lead does.

### `headagent top`: watch the org work

<img src="https://furkanyesildag.github.io/headagent/assets/team-demo.svg" alt="headagent top: the org chart of an AI team on the left, tasks and messages below it, and on the right what the picked agent is doing right now" width="100%">

```bash
headagent top                 # live: org chart, status, current task, progress, file leases, messages, cost
headagent top --replay <run>  # replay a finished run from .headagent/runs/<run>.timeline.jsonl
headagent top --once          # one frame, for scripts and CI logs
```

**Look inside.** Use ↑↓ to pick an agent or a task and press Enter: you see the exact instructions the lead gave it, what it is doing right now (files read and edited, commands run), its report and how its worktree merged. `b` shows the brief you agreed on with the lead. `Esc` goes back.

**Steer and revise.** Press `m` on a working agent and type: headagent stops its CLI and resumes the same session with your message (Claude Code `--resume`, Codex `exec resume`, Antigravity `--conversation`, OpenCode `--session`), so it takes it in and carries on. Press `r` on any task to send it back with a revision note: it is re-queued and runs again, and tasks that depended on it run again too. Both also work as commands (`headagent steer <agent> "<message>" [--revise]`) and as the MCP tool `headagent_steer`, so a lead agent you're chatting with can do it for you.

### `headagent ship`: from a run to a pull request

```bash
headagent team "<goal>" --branch       # commit an approved run to headagent/<goal> and switch to it
headagent team "<goal>" --pr           # …and push it and open a draft pull request (gh)
headagent ship [--run <id>] [--pr]     # ship a finished run later
```

Only the team's changes go into the commit. headagent snapshots your working tree when the run starts, so anything you had uncommitted before stays out of the commit (and stays uncommitted); if the team touched the same lines, it refuses instead of mixing them. The commit is yours (your git identity), and its message has the goal, the brief's acceptance criteria, who did what on which vendor and model, the lead's and the auditor's verdicts and the cost. In a terminal, after an approved run, headagent asks before it commits, and asks again before it pushes.

`headagent team` shows the dashboard by itself when run in a terminal. Press `q` to hide it; the team keeps working. `headagent top` in a second terminal shows any activity on the bus, including agents coordinating each other over MCP. The lead can also be an agent you're chatting with: ask Claude Code to *"use headagent_team to have Codex build it and Gemini test it"*.

## Screen agent: talk, it clicks

https://github.com/user-attachments/assets/1450d658-76cd-46e3-ab86-6e3d9db108b2

<sub>The companion in this video (the cursor, its trail and click rings, the captions and the confirmation pill) is the app's real overlay, sent the same messages the app sends it during a task; the desktop under it is a made-up one and no model was called (<code>companion/scripts/video.mjs</code>). Not playing here? <a href="https://furkanyesildag.github.io/headagent/assets/screen-agent.gif">GIF</a> · <a href="https://furkanyesildag.github.io/headagent/assets/screen-agent.mp4">MP4</a></sub>

Some work only shows on a screen: the page your team just changed, a desktop app, a settings dialog, an email that still has to go out. **Hold <kbd>Ctrl</kbd>+<kbd>Space</kbd> and say it.** headagent's screen agent looks at the screen, shows you where it is about to act with a small companion cursor, clicks and types, looks again, and tells you what it did. Anything that sends, buys or deletes waits for your OK. It runs on Linux, macOS and Windows.

### No API key: it uses the agents you already have

The screen agent works like the rest of headagent: through the agent CLIs you are already signed in to.

- **Your sign-in looks at the screen.** Point it at `claude` or `codex` and every screenshot goes to the Claude Code or Codex you already use, on your own plan. Nothing to buy, no key to paste.
- **Your agents use the screen themselves.** After `headagent setup`, Claude Code, Codex and the other agents get three MCP tools: `headagent_screen_look` (a screenshot, plus an app's buttons and fields), `headagent_screen_act` (clicks and keystrokes through the same safety gate) and `headagent_screen_task` (hand over a whole task). So in any chat you can say *“open localhost:3000 and check the dashboard shows 3 projects”* and it does.
- **Want it faster?** Give it an API model instead (`anthropic:claude-opus-5-6`, `openai:gpt-5.5`, `gemini:gemini-3-pro`, `openrouter:…`), or keep everything on your machine with `ollama:` or `lmstudio:`.

```bash
headagent setup                              # wire headagent into Claude Code, Codex, … (once; backs up their config first)
headagent screen model claude                # the screen agent uses your Claude Code sign-in (or: codex)
headagent screen doctor                      # what this machine needs (xdotool on X11; nothing to install on macOS and Windows)
headagent screen "open http://localhost:3000, log in as demo/demo and check the dashboard lists 3 projects"
headagent screen live on                     # until you do this, every run is a dry run: it says what it would do
```

### The companion app

<img src="https://furkanyesildag.github.io/headagent/assets/companion-setup.jpg" alt="The companion's setup: a welcome screen (Talk. It clicks.) with a short film of the cursor flying to Send and asking first; the model step with Claude Code and Codex, installed and connected over MCP, no API key; and a dry run on the real screen with a radar and its steps" width="100%">

A tray / menu-bar app for macOS, Windows and Linux, in [`companion/`](companion/):

- **Push to talk.** Hold <kbd>Ctrl</kbd>+<kbd>Space</kbd>, talk, let go. The microphone is on only while you talk.
- **A companion cursor** on top of everything. It ripples while it listens, shimmers while it thinks, flies to each target with a trail, turns amber when it waits for you and lands when it is done. On macOS and Windows it is kept out of the agent's own screenshots.
- **Confirmation pills.** *“Send the email to Dana? · cancels in 30 s”* with **Cancel** and **Now**, right next to the button. No answer means cancelled.
- **You stay in charge.** Press <kbd>Esc</kbd> twice to stop everything; touch the mouse while it drives and it hands the screen back.
- **A setup that does the work.** It checks what your system is missing (on macOS it opens the right System Settings pane), shows whether Claude Code and Codex are installed and connected over MCP (and connects them in one click), and ends with a dry run on your real screen. API keys, if you want them, go to your system's keychain, never to a plain file.

```bash
cd companion && npm install && npm start     # from a clone of this repo; it starts `headagent screen serve` for you
```

The companion is a client of `headagent screen serve`, a local HTTP + WebSocket server with a token ([protocol](spec/screen-protocol.md)), so you can build your own: a phone remote, a Stream Deck button, a different overlay.

### On a team

Put it on a team and the lead gives it the UI checks, after the code they check is written:

```bash
headagent team "add a dark mode toggle to settings" --members codex@gpt-5.5,ui=screen@claude
```

### Safe by default

- **Dry runs until you say so.** Live input is off until *you* turn it on (`headagent screen live on`, `--live`, `HEADAGENT_SCREEN_LIVE=1`, or the companion's switch). A repository's config cannot turn it on.
- **Risky steps wait for you.** Sends, deletes, purchases, closing apps and destructive commands typed into a terminal ask first (`yolo` mode excepted). Locking the screen, logging out and Ctrl+Alt+Delete are never sent. `read` mode only looks.
- **You can always take over.** Move the mouse and it stops; <kbd>Esc</kbd> twice stops everything. One screen task runs at a time.

### Under the hood

- **One app, in the background.** `--app slack` shows the model only that app (the rest of the screen is blacked out) and its buttons and fields from the accessibility tree, so it says `click #12` instead of guessing pixels. `--input background` acts through that tree, without your mouse: keep working while it does.
- **Fast, and it checks its work.** Commands run as the model's lines stream in. A small second model (`anthropic:claude-haiku-5-5` next to Claude, or offline rules) asks “is this step risky?” before a step and “is it really done?” on a fresh screenshot before the run stops. `headagent screen replay` shows where each step's time went.
- **Voice in the terminal too.** `headagent screen --voice`: whisper.cpp on your machine, or OpenAI, Groq or Gemini.
- **Coordinates that land.** Screenshots are sized so the model takes them as they are, so its clicks land where it meant.
- **Zero dependencies here too.** Capture and input go through what the OS has (`screencapture` and Quartz events on macOS, PowerShell and `user32` on Windows, `xdotool` or `ydotool` on Linux), and the PNG work is plain JavaScript.

More: `headagent help screen`. The macOS and Windows drivers, accessibility trees and background input follow Apple's and Microsoft's documented APIs and are covered by tests of the scripts they generate, not yet by runs on real machines in CI.

## Conversations: pick up where you left off

Work on a project is never one request, so every team run is a conversation you can come back to, and it reads like one.

- **When a run ends, you see what was done.** The run opens as a chat with the lead: your goal, then the verdict, every task with who did it and how it went, the files that changed and the lead's review.
- **Then you just keep talking.** Type what's next, as you would in the lead's own CLI. The lead decides: a question gets an answer, and work on the code goes to the team, which does it right there (plan, work, review, audit) while you watch the tasks tick off. Tab makes it *just talk* or *straight to the team*; `/changes`, `/ship`, `/pr`, `/team` and `/watch` are a slash away.
- **The lead keeps one session for all of it.** Its questions, the plan, every review, every follow-up and your chats with it continue the same session of its CLI (Claude Code `--resume`, Codex `exec resume`, OpenCode `--session`, Antigravity `--conversation`). It doesn't re-read the repository each turn, and it remembers why things were decided. In a real run with Claude as the lead, the plan, the review and the next turn's plan and review were all one session.
- **It sees what changed in between.** Before each new turn, headagent tells the lead which files changed since the team's last turn: your own edits, another tool's, a commit.
- **Your edits stay yours.** What you change by hand between turns never ships as the team's work.
- **It writes the conversation down.** After each turn the lead writes a recap (what was decided and why, what was rejected, what is open, the files that matter) to `.headagent/conversations/<id>.md`, with every turn and its last review. Edit the recap if you like: the lead reads it as you left it.
- **A summary is the safety net.** If the session can't be continued, the lead starts a new one from its recap and a summary of the conversation.
- **What it learns about the repository stays.** Durable facts (how the tests run, a convention, a pitfall) go into the project memory, `.headagent/memory.md`, and every agent of every later conversation reads them.
- **On another machine, or for a teammate.** Shipping commits the conversation file with the team's change. After a `git pull`, `headagent continue --list` shows it and `headagent continue --run <id> "..."` continues it there, with the same team and the lead starting from the recap.

```bash
headagent continue "now add rate limits per API key"   # continue the latest conversation
headagent continue --list                              # all of them, most recently active first
headagent continue --run <id> "fix the flaky test"     # a specific one, also one that came with git pull
```

In the app, `c` on the home screen opens the conversation you were last in, and Conversations (3) lists them all; after `headagent team` in a terminal, headagent offers to open it. `/open` in a conversation opens the lead's session in its own CLI (for example `claude --resume <id>`), so you can carry on by hand; your next message picks up from there.

## Skills

A skill is a folder with a `SKILL.md` that teaches an agent one kind of job (the open Agent Skills format that Claude Code, Codex and OpenCode read). Open Rules & skills → Skills in the app, or the Options step of a new run.

- **Where they come from:** headagent's own ten (grill-me, plan-first, tdd, systematic-debugging, code-review, security-review, refactor-safely, commit-and-pr, write-docs, performance-check), everything in your `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`, or any folder or git repository (`a`; files are copied, nothing runs, and you can read each one first).
- **Per project, per agent:** space turns a skill on and asks which agents use it: every agent, or only the ones you tick. It is kept in `.headagent/skills/`, copied where those agents look (`.claude/skills/` for Claude Code, `.agents/skills/` for the others) and listed in every agent file with who it is for.
- **Used by the team:** a run also finds skills checked in anywhere in the repo and yours in `~/.claude/skills` and `~/.agents/skills`. Claude Code members get every one in their own Skill tool (as `repo:<name>`, through a plugin that lives only for the session), the other CLIs the SKILL.md path. The plan names each skill a task should follow, and only members on the agents it is for are pointed at it.
- **Defaults:** the skills you pick on the first run are suggested in every project (`d` turns them on).

## Orchestration: agents working together

### `headagent relay`: a pipeline across vendors

```bash
headagent relay "Migrate the date utils to Temporal" \
  --chain claude:plan,codex:implement,codex:test,antigravity:review --rounds 2
```

Roles: `plan` (read-only), `implement`, `test`, `fix`, `docs` (write), `review` (read-only, must answer `VERDICT: APPROVE | CHANGES`). Every step sees the full relay log so far. If the last reviewer requests changes, the last implementer fixes and the reviewer re-reviews, up to `--rounds` times. Without `--chain`, headagent builds one from what's installed and **always tries to have a different vendor review than the one that wrote the code**.

<details><summary>A real relay run (recording)</summary>

<img src="https://furkanyesildag.github.io/headagent/assets/demo.svg" alt="Terminal recording of headagent relay: Claude Code plans, implements and reviews a change; the review approves" width="100%">

Claude Code wrote the plan (20 s), implemented it and ran the 11 tests (29 s), and reviewed the result (17 s, APPROVE).
</details>

### `headagent delegate`: one agent, one task, one answer

```bash
headagent delegate codex "Implement pagination for GET /orders per docs/api.md" --mode write
headagent delegate antigravity "Review the uncommitted diff for security issues"
```

### `headagent fanout`: second opinions in parallel

```bash
headagent fanout "Propose a caching strategy for the product catalog" --to claude,codex,antigravity,opencode
```

### Agents orchestrating agents (MCP)

The same powers are MCP tools, so an agent can run the team itself. Ask Claude Code:

> *"Split the checkout feature into tasks. Have Codex build the API, Antigravity build the UI, then ask both for a review of each other's part."*

```mermaid
sequenceDiagram
    participant U as You
    participant C as Claude Code (lead)
    participant B as headagent bus (.headagent/bus)
    participant X as Codex (worker)
    participant A as Antigravity
    U->>C: Build checkout, split the work
    C->>B: headagent_task_create "API" → codex
    C->>B: headagent_task_create "UI" → antigravity (after T1)
    X->>B: headagent_task_claim → T1
    X-->>B: headagent_task_complete T1 (+ result)
    B-->>C: inbox: "T1 done by codex"
    A->>B: headagent_task_claim → T2 (sees T1's result)
    C->>A: headagent_delegate antigravity "review codex's API diff"
    A-->>C: VERDICT: APPROVE
```

### `headagent work`: turn any CLI into a teammate

```bash
headagent work --as codex --loop          # executes every task assigned to codex, forever
headagent work --as antigravity --loop    # in another terminal
headagent task add "Write e2e tests for checkout" --to antigravity --after T2
headagent tasks
```

## The agent bus

A tiny file-based message board and task board in `.headagent/bus/` (git-ignored). No daemon, no port, no account: every agent's MCP server and the CLI read and write the same files with a cross-process lock.

```bash
headagent send codex "I'm refactoring src/auth, don't touch it for 20 min"
headagent inbox --as codex
headagent log -f                       # watch the team talk, live
headagent lock src/auth.ts --as claude # lease files; agents use headagent_claim_files / headagent_release_files
headagent locks                        # who is editing what right now
```

Each agent appears on the bus under its own name automatically (detected from its MCP client; override with `HEADAGENT_AGENT=name`). Agents can long-poll (`headagent_inbox` with `wait_seconds`) to wait for each other's replies.

## Handoffs

```bash
headagent switch codex          # summarize your latest session (any agent) and launch Codex with it
headagent handoff               # just write .headagent/handoffs/<time>-<agent>-<title>.md
codex "$(headagent resume)"     # paste-able continuation prompt for any tool
```

A handoff contains the **goal**, follow-up requests, the agent's **final todo list**, **files touched** (and whether they're still uncommitted), **recent commands with failures flagged**, `git status`, and the agent's last words. Sources:

- **Claude Code**: `~/.claude/projects/**.jsonl` (respects `CLAUDE_CONFIG_DIR`)
- **Codex**: `~/.codex/sessions/**/rollout-*.jsonl` (respects `CODEX_HOME`)
- **Antigravity**: `~/.gemini/antigravity{,-cli}/brain/<id>/{task.md,implementation_plan.md,walkthrough.md}`, matched to your repo via the `file://` links in those artifacts

To never lose a session to a limit or compaction, add a Claude Code hook (`.claude/settings.json`):

```json
{ "hooks": {
    "PreCompact": [{ "hooks": [{ "type": "command", "command": "headagent handoff --from claude --short" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "headagent handoff --from claude" }] }] } }
```

## One context, every agent

```
.headagent/
├── headagent.json      # spec version, targets, teams, optional custom runners
├── context.md      # instructions every agent gets
├── rules/*.md      # scoped rules: globs / always / "apply when relevant"
├── memory.md       # shared facts: `headagent remember "…"` or the headagent_remember tool
├── handoffs/       # ┐
├── bus/            # ├ runtime state, git-ignored
└── runs/           # ┘ relay/team reports + run timelines
```

`headagent sync` renders native formats (Cursor gets real `globs`, Copilot real `applyTo`, Antigravity and Windsurf real `trigger:` rules) and **never overwrites a file you wrote or hand-edited** (it tells you; `headagent import` pulls your edits back; originals go to `.headagent/backup/`). Antigravity already reads `AGENTS.md`, so headagent doesn't duplicate your context into `.agents/rules/`. Put `headagent check` in CI to fail on drift.

## MCP server

```bash
headagent setup           # does all of this for you: detects installed agents and edits their configs (with backups)
headagent mcp --setup     # or print the snippets and add them by hand
```

<details open><summary><b>Claude Code</b></summary>

```bash
claude mcp add headagent -- npx -y headagent mcp
```
</details>
<details><summary><b>Codex</b>: <code>~/.codex/config.toml</code></summary>

```toml
[mcp_servers.headagent]
command = "npx"
args = ["-y", "headagent", "mcp"]
tool_timeout_sec = 1800   # delegation can take minutes
```
</details>
<details><summary><b>Antigravity</b>: <code>~/.gemini/config/mcp_config.json</code> or <code>.agents/mcp_config.json</code></summary>

```json
{ "mcpServers": { "headagent": { "command": "npx", "args": ["-y", "headagent", "mcp"] } } }
```
</details>
<details><summary><b>Gemini CLI</b>: <code>~/.gemini/settings.json</code> · <b>Cursor</b>: <code>.cursor/mcp.json</code></summary>

```json
{ "mcpServers": { "headagent": { "command": "npx", "args": ["-y", "headagent", "mcp"] } } }
```
</details>
<details><summary><b>GitHub Copilot CLI</b>: <code>~/.copilot/mcp-config.json</code> · <b>Qwen Code</b>: <code>~/.qwen/settings.json</code></summary>

```json
{ "mcpServers": { "headagent": { "type": "local", "command": "npx", "args": ["-y", "headagent", "mcp"], "tools": ["*"] } } }
```
Qwen Code takes the same entry without `type` and `tools`.
</details>
<details><summary><b>Grok Build</b>: <code>~/.grok/config.toml</code></summary>

```toml
[mcp_servers.headagent]
command = "npx"
args = ["-y", "headagent", "mcp"]
tool_timeout_sec = 1800
```
Grok Build also reads Claude Code's `~/.claude.json` and `.cursor/mcp.json`. Kiro, Cline and Goose: add the same command with `kiro-cli mcp add`, `cline mcp add headagent -- npx -y headagent mcp` or `goose configure`.
</details>
<details><summary><b>OpenCode</b>: <code>~/.config/opencode/opencode.json</code></summary>

```json
{ "mcp": { "headagent": { "type": "local", "command": ["npx", "-y", "headagent", "mcp"], "enabled": true } } }
```
`headagent setup` writes this for you. If your config is `opencode.jsonc` (with comments), it prints the snippet instead of rewriting the file.
</details>

| Tool | Use it to |
|---|---|
| `headagent_team` | run a whole team: lead + members on any vendors and models, plan → execute → review, optional `audit` |
| `headagent_continue` | continue a run as a conversation with its lead: it answers, or the team does the work you ask for |
| `headagent_delegate` | run another agent (optionally on a specific `model`) on a subtask and get its answer |
| `headagent_fanout` | ask several agents the same thing in parallel (`"codex@gpt-5.5"` works too) |
| `headagent_claim_files` · `headagent_release_files` | lease files before editing so parallel agents never collide |
| `headagent_task_create` · `_list` · `_claim` · `_complete` | split work on the shared board, with assignees and dependencies |
| `headagent_send` · `headagent_inbox` | message teammates; long-poll for replies |
| `headagent_agents` | see who's online and which CLIs can be delegated to |
| `headagent_latest_handoff` · `headagent_read_session` · `headagent_write_handoff` | pick up / leave unfinished work |
| `headagent_get_context` · `headagent_remember` | shared instructions and memory |
| `headagent_screen_look` · `headagent_screen_act` · `headagent_screen_task` | see the screen, click and type through the safety gate, or hand a whole task to the screen agent |

Resources: `headagent://context`, `headagent://handoff/latest`, `headagent://tasks`.

## Safety model

| Mode | Meaning | Claude Code | Codex | Antigravity | Gemini CLI | OpenCode |
|---|---|---|---|---|---|---|
| `read` *(default)* | inspect & answer only | edit tools removed (`--disallowedTools Edit,Write,…`) | `--sandbox read-only` | `--mode plan` | `--approval-mode default` | edits denied, shell limited to `git status/diff/log/show` |
| `check` | inspect + run tests/linters/builds, never edit (team reviews and audits) | edit tools removed + test/lint/build commands allowed | `--sandbox read-only` | `--mode plan` | `--approval-mode default` | edits denied, shell limited to tests/linters/builds + git read |
| `write` | edit files, run tests/linters | `acceptEdits` + test/lint/git-read commands | `--sandbox workspace-write` | `--mode accept-edits` | `auto_edit` | edits allowed, shell limited to tests/linters/builds + git read |
| `yolo` | anything, no approvals | `bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` | `--mode auto` | `yolo` | `--auto` |

- `yolo` **cannot be requested by an agent over MCP** unless you start the server with `HEADAGENT_ALLOW_YOLO=1`.
- **No infinite agent loops:** delegation depth is tracked across processes (`HEADAGENT_DEPTH`, max 2 by default, `HEADAGENT_MAX_DEPTH` to change).
- Timeouts on every run (`--timeout`, default 15 min); runs are logged on the bus and in `.headagent/runs/`.
- In a team, the lead and the auditor never edit files. The lead plans in `read` mode and reviews in `check` mode, and so does the auditor: they can run your tests and linters, so they don't have to take a member's "all tests pass" on trust. Read-only members only get read tasks, and only one task edits files at a time.
- Handoffs redact API keys, tokens, DB passwords, JWTs and private keys, and stay git-ignored.
- 100 % local: headagent makes **no network calls** and uses **no LLM** of its own. Agents run with your own logins. The one exception is the [screen agent](#screen-agent-talk-it-clicks) when you give it an API model: then its screenshots go to that API. With `ollama:`, `lmstudio:` or `vllm:` they stay on your machine.
- The screen agent's mouse and keyboard input is off until you turn it on on your machine; a repository cannot turn it on.

### Custom runners

CLI flags drift. Override or add any agent in `.headagent/headagent.json`. This is also how you plug in Cursor's CLI, OpenCode, Aider or an internal tool, or give a built-in runner extra flags (see [examples/custom-runners.json](https://github.com/furkanyesildag/headagent/blob/main/examples/custom-runners.json)):

```json
{
  "agents": {
    "cursor": { "command": ["cursor-agent", "-p", "{prompt}", "--output-format", "json"], "output": "json:result" },
    "aider":  { "command": ["aider", "--yes-always", "--message", "{prompt}"], "output": "text" },
    "claude": { "args": { "write": ["--allowedTools", "Bash(make e2e:*)"] } }
  }
}
```

## Similar projects

headagent isn't the only way to get agents working together. Here is how it relates to the projects it gets compared with most:

- **[Claude Code agent teams](https://code.claude.com/docs/en/agent-teams).** A lead with teammates, a shared task list and a mailbox, but Claude models only. In headagent the lead and every member can be any vendor's CLI, teams nest, and an auditor from another vendor can check the lead.
- **[awslabs/cli-agent-orchestrator](https://github.com/awslabs/cli-agent-orchestrator).** A supervisor/worker setup across many CLIs, built on Python and tmux. headagent is a single zero-dependency npm binary, with file leases, an org-chart view, handoffs and rules sync.
- **[OrchestratorInc/agent-orchestrator](https://github.com/OrchestratorInc/agent-orchestrator)** and **[vibe-kanban](https://github.com/BloopAI/vibe-kanban).** GUI and Kanban workflows where a person or a main agent dispatches tasks into PRs. headagent is terminal-native and local, and its agents talk to each other directly.
- **[PAL `clink`](https://github.com/BeehiveInnovations/pal-mcp-server)** and **[codex-plugin-cc](https://github.com/openai/codex-plugin-cc).** One agent consults another. headagent runs a persistent team with a task board, waves and review rounds.
- **[ruler](https://github.com/intellectronica/ruler)** and **[rulesync](https://github.com/dyoshikawa/rulesync).** Dedicated, mature rules-sync tools. headagent's `sync` covers the same ground for the agents it orchestrates.

## How is this different from…

| | headagent | Symlinking `AGENTS.md` | Rules-sync tools | One vendor's sub-agents |
|---|:-:|:-:|:-:|:-:|
| Native formats per agent (globs/applyTo/trigger) | yes | no | yes | — |
| Hand-edit protection + import back | yes | — | varies | — |
| Cross-vendor handoff of a live session | yes | no | no | no |
| Agents message each other / shared task board | yes | no | no | same vendor only |
| Cross-vendor delegation, review loops | yes | no | no | no |
| A lead on one vendor managing models from others | yes | no | no | no |
| Live org-chart dashboard, cost per agent | yes | no | no | partly |
| Dependencies | 0 | 0 | varies | — |

## FAQ

**Does headagent need API keys?** No. It drives the CLIs you already have, with your existing logins and subscriptions.

**Will two agents edit the same files at once?** Not by default. `team` runs one writing task at a time (readers run in parallel), `relay` is sequential, and `fanout` defaults to read-only. Agents working side by side in their own terminals lease files with `headagent_claim_files`, and `headagent locks` shows who holds what.

**Which models can I use?** Any model the agent's CLI accepts. headagent passes it through to `--model`. Examples: `claude@claude-fable-5-2`, `claude@claude-sonnet-5-6`, `codex@gpt-6-luna`, `antigravity@gemini-4-hydrogen-medium`, `opencode@ollama/qwen2.5-coder:14b`, `opencode@openrouter/anthropic/claude-sonnet-5-6`, `copilot@gpt-6-luna`, `qwen@qwen3-coder-plus`. `codex debug models`, `agy models` and `opencode models` list the current names, and the start screen (`headagent`) shows them for you.

**How stable are the transcript formats and CLI flags?** Claude Code and Codex flags follow their official headless docs; Antigravity CLI details come from its CLI reference and community guides and are newer. The formats are undocumented and change. Parsers are tolerant, runners are overridable, and a broken format is a one-fixture PR. Please open an issue.

**Windows?** Supported by design (no shell, no POSIX-only calls); the CI matrix covers Linux, macOS and Windows on Node 18/20/22.

## Roadmap

- [ ] Session readers for Cursor and OpenCode
- [x] OpenCode runner (free and local models as team members)
- [x] Copilot CLI, Grok Build, Qwen Code, Kiro, Cline and Goose runners
- [x] Git-worktree isolation for parallel `write` workers (`--worktrees`)
- [ ] `headagent watch`: continuous handoff snapshots
- [x] Live terminal dashboard (`headagent top`)
- [x] Hierarchical cross-vendor teams with per-agent models (`headagent team`)
- [x] Independent auditor that reviews the lead (`--audit`)
- [ ] Align `spec/` with the interoperable-context standard once it exists

## Contributing

PRs welcome, especially new targets, transcript readers and runners. `npm test` (no install step; there are no dependencies). See [CONTRIBUTING.md](https://github.com/furkanyesildag/headagent/blob/main/CONTRIBUTING.md). The repo dogfoods itself: its own `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` are generated from `.headagent/`.

If headagent saved you from re-explaining a task to yet another agent, a star helps others find it.

[![Star History Chart](https://api.star-history.com/svg?repos=furkanyesildag/headagent&type=Date)](https://star-history.com/#furkanyesildag/headagent&Date)

## License

[MIT](https://github.com/furkanyesildag/headagent/blob/main/LICENSE)
