// The guide: what every part of headagent does, in plain words. One page per topic, written as
// markdown. `headagent help <topic>` prints a page in the terminal; `?` in the app opens them all.

export const TOPICS = [
  {
    id: 'start',
    title: 'Getting started',
    summary: 'Install, first run, and the home screen',
    body: `
headagent puts one coding agent in charge of the others. You pick a **lead** (any model, from any vendor) and a **team** (other agent CLIs, other models, even a local model). The lead asks you what it needs to know, plans the work, hands out tasks, reviews every change and runs your tests. You watch it all in your terminal.

It drives the agent CLIs you already have, with your own logins: **Claude Code**, **Codex**, **Antigravity**, **OpenCode** and **Gemini CLI**. There is no server and no API key to set up, and headagent itself has no dependencies.

## Install

\`\`\`
npm install -g headagent        # or: npx -y headagent
headagent                       # opens the app
headagent team --demo           # a simulated run: no agents, no cost
\`\`\`

## The first run

1. **Your agents.** headagent checks every agent CLI on this machine: ready, needs a sign-in (with the exact command to fix it), or not installed. No model is called. You pick which agents headagent should use and which one leads by default.
2. **Your look.** A color theme and a line style. The whole app changes as you move through the list. See \`headagent help look\`.
3. **Your skills.** The skills you want suggested in every project. You can skip this. See \`headagent help skills\`.

Everything is saved in \`~/.config/headagent/config.json\`. \`headagent onboard\` runs it again; Settings (8) changes any part of it.

## The home screen

| Key | What it does |
|---|---|
| c | **Continue**: the conversation you were last in, where you left off |
| 1 | **Start something**: say what you want; one agent does it, or a team if you add helpers |
| 2 | **Watch**: the run in progress, or the latest finished run |
| 3 | **Conversations**: every team run, most recent first: continue one, read the report, see the changes, ship them |
| 4 | **Agents**: each CLI, its version, its models, how to sign in, connecting it over MCP |
| 5 | **Quick task**: one agent, several agents at once, or a relay |
| 6 | **Hand off a session**: continue an unfinished session in another agent |
| 7 | **Rules & skills**: one set of project rules for every agent, and the skills they can use |
| 8 | **Settings**: default agents and lead, look, default skills, animation |
| 9 | **Try the demo** |

Numbers jump, ↑↓ and Enter open, Esc goes back, \`?\` opens this guide, \`q\` quits. Every screen shows its keys at the bottom.
`,
  },
  {
    id: 'team',
    title: 'How a run works',
    summary: 'One maker, or a team: brief, plan, work, review, audit, report',
    body: `
## One maker (the default)

One agent does the whole job itself, in one session, from your own words, just as it would in its own CLI. Nothing is split and nobody rewrites what you asked. When it is done, a **critic** that took no part (a cheaper model: Claude Sonnet when you have Claude Code) opens the result, looks at it once and says what is weak; the maker fixes that in the same session, and the turn ends. A small change (up to 2 files and 30 lines), a question, or a budget that is spent skips the critic.

What you say next goes straight into the same session. Start one from the app (1, with nobody switched on under Helpers) or with \`headagent solo "<what you want>"\` (\`--lead claude@opus\`, \`--audit none\` for no second look, \`--grill\` to be asked first).

Best for an app, a design, or a feature that should feel made by one hand. Use a **team** when the work splits into parts that do not depend on each other, or to mix agents from several vendors.

## A team

A team run turns one goal into finished, reviewed work. Start one from the app (1) or with \`headagent team "<goal>"\`.

## The new run form

Six steps, with the steps and a live org chart on the left. \`1\`–\`6\` jump between them, Tab goes to the next one.

1. **Goal**: what you want, in your own words.
2. **Maker** (or **Lead**, with helpers): the agent and model that does the job, or plans and reviews it. Give it your strongest model. ←→ changes the model.
3. **Helpers** (or **Team**): nobody is on by default, so one maker does it all. Space turns a member on or off, ←→ picks its model, \`m\` gives it several models (the lead then picks one per task; see \`headagent help models\`), \`e\` gives it a role. A role like \`review\` or \`research\` makes a member read-only.
4. **Critic** (or **Auditor**): none, one from another vendor (recommended), or one you pick.
5. **Options**: writers in parallel (git worktrees), whether the lead asks you first, what happens when the run is done (ask me, commit to a branch, branch and draft PR, leave it uncommitted), and the project's skills.
6. **Review**: the whole team on one page. Enter starts. \`s\` saves the team as your default.

## What happens next

1. **The lead asks you first.** It reads the repository, then asks only what it cannot look up: scope, edge cases, interfaces, what "done" means. Each question comes as a card with its recommended answer already picked, so Enter accepts it. You can also write your own answer or let the lead decide. Then it writes a **brief** with acceptance criteria. You accept it, or send it back with a change. Everyone works from that brief.
2. **Plan.** The lead splits the goal into tasks: who does what, read or write, and after which other tasks. It picks a model per task for members that have several, and names a skill when one fits.
3. **Work.** Independent tasks run at the same time. A task gets the results of the tasks it depends on. Without worktrees, one task edits files at a time. With worktrees, every writer works in its own copy of the repository and its changes are merged back when it is done; if two writers change the same lines, the second patch is kept aside and the lead sees the conflict.
4. **Review.** The lead reads every report and the real \`git diff\`, runs the tests, and answers APPROVE or CHANGES. CHANGES comes with follow-up tasks, which run for up to \`--rounds\` more rounds.
5. **Audit.** If you chose an auditor, it checks the goal, the diff and the lead's sign-off. If it finds problems, the lead gets them back and runs another round.
6. **Report.** A full report in \`.headagent/runs/\`: every task, every answer, cost per agent where the CLI reports it.

Nothing is committed unless you say so. See \`headagent help after\` for what you can do once the run ends.

## The same in one line

\`\`\`
headagent team "Add rate limiting to the public API" \\
  --lead claude@claude-fable-5-2 \\
  --members backend=codex@gpt-6-luna,opencode@ollama/qwen3:14b+opencode/glm-5-free \\
  --audit auto --worktrees
\`\`\`

| Flag | What it does |
|---|---|
| \`--lead\`, \`--members\` | \`[name=]agent[@model[+model…]][:role]\` |
| \`--audit <agent@model\\|auto>\` | an independent auditor; \`--audit-rounds\` (default 1) |
| \`--worktrees\` | writers in parallel, each in its own git worktree |
| \`--no-grill\`, \`--brief <file>\` | skip the questions, or bring your own brief |
| \`--branch [name]\`, \`--pr\` | if approved, commit to a new branch; \`--pr\` also pushes and opens a draft PR |
| \`--team <name>\` | a team saved in \`.headagent/headagent.json\` |
| \`--rounds <n>\` | follow-up rounds after the lead's review (default 1) |
| \`--dry-run\`, \`--no-ui\`, \`--timeout <sec>\` | print the org chart only; plain output; per-agent time limit |

Save a team in \`.headagent/headagent.json\` under \`"teams"\` to run it with \`--team <name>\`. A member is \`{ "agent": "opencode", "models": ["…", "…"], "role": "tests" }\`, and a member with its own \`members\` leads a sub-team.
`,
  },
  {
    id: 'models',
    title: 'Models',
    summary: 'Picking models, several per member, local models, step limits',
    body: `
Every agent runs on the model you pick for it. The name goes straight to that CLI's own \`--model\` flag, so anything the CLI accepts works. Leave it out and the CLI uses its default. The form lists the models each CLI reports (Codex, Antigravity and OpenCode list their own; Claude Code shows the current Claude models).

## Several models for one member

A member does not have to be tied to one model. Give it a few and **the lead picks one for each task**: a strong model for the hard or risky change, a cheap, fast or local model for the mechanical work.

- **In the app:** in step 3 of the form, press \`m\` on a member. Its models open below it. Space adds or removes one, \`d\` makes the picked one the default, Enter closes the list. The member shows as \`model +2\`.
- **On the command line:** join them with \`+\`: \`opencode@ollama/qwen3:14b+opencode/glm-5-free\`.
- **In headagent.json:** \`"models": ["ollama/qwen3:14b", "opencode/glm-5-free"]\`.

The first model is the default. The lead sees every member's models, sets \`"model"\` on each task in its plan, and a model the member doesn't have falls back to the default. The plan, the dashboard and the report show which model ran each task. "Save as my default team" remembers your picks.

## Local models

OpenCode runs local models (Ollama, vLLM, LM Studio, any OpenAI-compatible server). Use them as members: the lead plans and reviews, so a small model doing the grunt work is checked by a strong one. Their cost is $0.

## Step and turn limits

Some CLIs stop an agent after a number of tool steps (OpenCode's \`maxSteps\`; Claude Code's turn limit). The model then says something like "maximum steps reached", often in your language. headagent notices that the work is not finished, continues the same session and asks it to finish, up to twice (\`HEADAGENT_MAX_CONTINUES\`). If it still has not finished, the task fails with what the agent said, and the lead gives it to someone else.

An agent that never answers (an unreachable model server, for example) is stopped after the time limit: 15 minutes by default, \`--timeout <sec>\` to change it.
`,
  },
  {
    id: 'after',
    title: 'Conversations and continuing',
    summary: 'Pick up where you left off: the lead remembers',
    body: `
Real work on a project is never one request. You ask for something, look at it, ask for more the next day, fix something by hand in between. So every team run is a **conversation** you can come back to, and the lead remembers it.

## How the lead remembers

- **One session for the whole conversation.** The lead's questions, the plan, every review, every follow-up and your chats with it all continue the same session of its CLI (Claude Code \`--resume\`, Codex \`exec resume\`, OpenCode \`--session\`, Antigravity \`--conversation\`). It doesn't re-read the repository from scratch each time, and it knows why things were decided.
- **It sees what changed in between.** Before each new turn headagent compares the code with how the team left it and tells the lead which files changed since: your own edits, another tool's, a commit. It plans from the code as it is now, not from memory.
- **Your edits stay yours.** What you change by hand between turns is moved out of the team's change, so shipping never commits it as the team's work.
- **It writes the conversation down.** At the end of each turn the lead writes a **recap**: what you asked and what was decided, why, what was tried or rejected, what is open, the files that matter. It goes into \`.headagent/conversations/<id>.md\` with the goal, the brief, every turn and the last review. You can read it, and edit the recap: the lead reads it as you left it.
- **A summary as the safety net.** If the session can't be continued (it expired, the CLI can't resume), the lead starts a new session from its recap and a summary of the conversation: every turn and who did what, its last review, your chats. Nothing is lost, only slower. The conversation screen says which of the two happened.

## Project memory

Some things the lead learns are true for any work on the repository: how the tests run, a convention, a pitfall. It adds those to \`.headagent/memory.md\`, the shared project memory, and every agent of every later conversation reads it: the lead when it plans and reviews, each member with its task. Add your own with \`headagent remember "<fact>"\` or Rules & skills, and edit or delete lines in the file freely. \`headagent sync\` also puts the memory into each agent's own instructions file.

## On another machine, or for a teammate

The lead's CLI session lives on one machine; the conversation file does not. Shipping commits it with the team's change (as "the conversation notes"), so after a \`git pull\` your other computer or a teammate has it. There, \`headagent continue --list\` shows it under "In the repository", and \`headagent continue --run <id> "<what next>"\` (or opening it from Conversations in the app) continues it: the same team, and the lead starts from the recap. To keep conversations to yourself, add \`conversations/\` to \`.headagent/.gitignore\`.

## Continue

- **In the app:** a run opens as its **conversation** with the lead: what the team did, then a chat. \`c\` on the home screen opens the conversation you were last in; Conversations (3) lists them all, most recently active first. Type what's next and press Enter.
- **On the command line:** \`headagent continue "now add rate limits per API key"\` continues the latest conversation; \`--run <id>\` picks another one (also one from the repository, see below), \`--list\` lists them, and \`headagent continue\` alone opens it in the app. After \`headagent team\` in a terminal, headagent asks whether to keep talking to the lead, and opens the conversation.
- **By hand, in the lead's own tool:** \`/open\` in the conversation (or \`o\` in the run's menu) opens the lead's session in its CLI (for example \`claude --resume <id>\`), the very conversation it had. Work there as long as you like; the next message picks up from where you left it.

## The conversation

It reads like a chat in the lead's own CLI. At the top, your goal; then, for every turn, what the team did: the verdict, each task with who did it (✓ done, ✗ failed and why), the files that changed and the lead's review. Your messages and the lead's answers sit in between, in order.

Write to the lead and press Enter. It **decides** what your message needs:

- **A question or a discussion:** it answers, in its own session, so it knows the whole conversation.
- **Work on the code:** it says what it will have the team do, and the team does it right there: plan, work, review, audit. You watch the tasks tick off in the chat (\`/watch\` opens the full dashboard), and the turn's outcome lands in the chat when it is done.

From Claude Code or another agent, the MCP tool \`headagent_continue\` does the same: it sends your message to the lead of a run and returns the answer, or what the team did.

Whatever happened, you can go on: an approved run, a failed one, one the auditor rejected, or one that stopped because the app or terminal running it was closed (it shows as **interrupted**; say "carry on" and the lead hands out what was left).

**Tab** switches how your next message is taken: *the lead decides* (the default), *just talk* (an answer only), or *the team does it* (straight to the team, no chat first). While the team works, what you type goes to the lead, which takes it in without starting over.

| Command | What it does |
|---|---|
| \`/watch\` | the live dashboard |
| \`/changes\` | the team's changes, as one diff |
| \`/review\` | the lead's last review in full |
| \`/report\` | the whole report |
| \`/ship\` | commit the team's changes to a new branch |
| \`/pr\` | commit, push and open a draft PR |
| \`/team\` | talk to one of the members |
| \`/open\` | open the lead's session in its own CLI |
| \`/menu\` | the run's menu (also Esc) |

Type \`/\` to see them as you type. PgUp/PgDn (or ↑↓ with an empty message) scroll; Esc clears what you typed, then goes to the menu.

## The run's menu

Esc in the conversation shows the run as a menu:

| Key | What it does |
|---|---|
| 1 | **What the lead said**: its review, rendered |
| 2 | **Continue the conversation**: back to the chat with the lead |
| 3 | **Talk to the team**: ask any agent about its work, or answer its feedback |
| 4 | **Read the report** |
| 5 | **See the changes**: the team's diff |
| 6 | **Commit to a new branch** |
| 7 | **Commit, push and open a draft PR** |
| 8 | **Open the dashboard** |
| 9 | **Replay it** |
| o | **Open the lead's session** in its own CLI |

## Continue, in detail

Each piece of work the team takes on is a new turn in the same run: the lead plans only what you asked for, the team does it, the lead reviews it again, and the auditor checks again. What you ask is binding: where it disagrees with the brief, it wins. The report lists every turn. You can continue as many times as you like, also after you shipped (the next commit goes to a new branch).

## Talk to the team

Pick an agent and write to it. It continues **the session it worked in**, so it remembers its task, what it read and what it changed. Use it to ask why it did something, or to answer a question it raised. Chats are read-only by default; Tab lets the agent edit files. CLIs that cannot resume a session start fresh with their task and report. Each chat is kept in \`.headagent/runs/<run>/\`.

## Ship

Shipping commits **only the team's changes** to a new branch: anything that was uncommitted before the run stays out. A draft PR needs the \`gh\` CLI. The same from the command line: \`headagent ship [--branch <name>] [--push] [--pr]\`, or \`--branch\` and \`--pr\` on \`headagent team\`.
`,
  },
  {
    id: 'dashboard',
    title: 'The live dashboard',
    summary: 'Watching a run, looking inside, steering',
    body: `
The dashboard shows a run as it happens: the org chart with each agent's status and cost, the tasks, the messages between agents, and on wide terminals a live feed of what the picked agent is doing. Open it from Watch (2), \`headagent top\`, or by starting a run.

| Key | What it does |
|---|---|
| ↑ ↓ | pick an agent or a task |
| Enter | look inside: the lead's exact instructions, live activity (files read and edited, commands run), the report, the diff |
| Tab | switch tabs inside (Overview, Activity, Diff) |
| \`b\` | the brief everyone works from |
| \`m\` | message the picked agent. While it works, this **steers** it; after the run, it **talks** to it |
| \`r\` | send the picked task back with a revision note |
| \`c\` | after the run: continue (ask the lead for more or for changes), and watch the next turn right there |
| \`q\` | back (to the run's result screen, when you came from the app) |

## Steer or revise

**Steering** (\`m\` while an agent works) tells it something without stopping the work: headagent pauses its CLI and resumes the same session with your message, and it carries on. Use it for "also handle the empty case" or "use the existing helper in utils". It works for members, the lead while it plans or reviews, and the auditor.

**Revise** (\`r\`) is for "this is wrong, do it again": the task stops, goes back in the queue with your note, and runs again. Tasks that depended on it run again too. A revise of the lead makes it plan again.

The same from the command line: \`headagent steer <agent> "<message>" [--revise]\`, or over MCP with \`headagent_steer\`.

\`headagent top --replay <run>\` replays a finished run; \`headagent team --demo\` runs a simulated one.
`,
  },
  {
    id: 'skills',
    title: 'Skills',
    summary: 'Teach your agents a job, per project and per agent',
    body: `
A **skill** is a folder with a \`SKILL.md\` that teaches an agent one kind of job: a review checklist, test-first, a debugging routine. It is the open Agent Skills format that Claude Code, Codex and OpenCode read.

Open them from Rules & skills (7) → Skills, or from the Options step of a new run.

## Where skills come from

- **headagent's library** of ten: grill-me, plan-first, tdd, systematic-debugging, code-review, security-review, refactor-safely, commit-and-pr, write-docs, performance-check.
- **Yours**: everything in \`~/.claude/skills\`, \`~/.agents/skills\` and \`~/.codex/skills\` shows up by itself.
- **Anywhere else**: press \`a\` and give a folder, a git URL, or \`owner/repo\` on GitHub. Nothing is run; the files are copied. Press Enter on any skill to read it before you turn it on.

## Turning one on

Space turns a skill on for this project, and headagent asks **which agents use it**: every agent (recommended), or only the ones you tick. \`f\` changes that later. A skill that is on:

- is kept in \`.headagent/skills/<name>/\` (commit it with the project),
- is copied where its agents look: \`.claude/skills/\` for Claude Code, \`.agents/skills/\` for Codex, OpenCode and the others,
- is listed in every agent file (CLAUDE.md, AGENTS.md, GEMINI.md…), with who it is for,
- is named by the lead in its plan when a task fits it, and only for members on the agents it is for. Each member's instructions list the skills for its own agent.

Space again turns it off; headagent removes only the copies it wrote, never one you edited.

## Default skills

The skills you picked on the first run (Settings → Default skills) are suggested in every project. Press \`d\` in a project's Skills to turn them all on, with the agents you chose for each.
`,
  },
  {
    id: 'look',
    title: 'Your look',
    summary: 'Color themes and line styles',
    body: `
Pick a color theme and a line style on the first run or in Settings (8) → Look. As you move through the list, the whole app changes. Enter keeps it, Esc puts the old one back.

**Themes.** The logo keeps its orange in every theme.

- **Graphite** (the default): calm grey panels, orange only as a spark.
- **Ember**: warm, the orange everywhere.
- **Dusk**, **Tide**, **Moss**, **Sakura**: the border of the panel you are in glows from the logo's orange into violet, teal, green or pink.
- **Mono**: black and white; only the logo has color.

**Lines.** Thin rounded, thin square, thick, double, dashed, or plain ASCII for terminals without box-drawing characters.

\`HEADAGENT_THEME\` and \`HEADAGENT_LINES\` override the saved look for one session. \`NO_COLOR\` turns color off.
`,
  },
  {
    id: 'rules',
    title: 'Rules for every agent',
    summary: 'One .headagent/ folder, every agent\'s own file',
    body: `
Every agent reads its own instructions file: CLAUDE.md, AGENTS.md, GEMINI.md, Cursor rules, Copilot instructions, Cline rules. Keeping them in step by hand doesn't last. headagent keeps **one** source in \`.headagent/\` and writes each agent's file from it.

- \`headagent init\` imports the instruction files you already have into \`.headagent/\`.
- \`headagent sync\` writes them all out. A file you edited by hand is left alone, and you are told.
- \`headagent check\` fails if a file drifted from \`.headagent/\` (use it in CI).
- \`headagent import <file>\` pulls a hand edit back into \`.headagent/\`.
- \`headagent remember "<fact>"\` adds to the shared project memory every agent reads.

\`.headagent/\` holds \`context.md\` (always included), \`rules/\` (each rule always on, or for some files only), \`memory.md\` and \`skills/\`. In the app: Rules & skills (7).
`,
  },
  {
    id: 'quick',
    title: 'Quick tasks and relays',
    summary: 'One agent, several at once, or a chain',
    body: `
Not every job needs a whole team. Quick task (5) in the app, or:

- **Ask one agent**: \`headagent delegate <agent[@model]> "<task>"\`. It runs headless and prints the answer. \`--mode\` decides what it may do: \`read\` (look only, the default), \`check\` (look, and run tests and linters), \`write\` (edit files), \`yolo\` (anything).
- **Ask several at once**: \`headagent fanout "<task>" --to codex,antigravity\`. The same task, side by side. Good for a second opinion.
- **A relay**: \`headagent relay "<goal>"\`: plan, implement, cross-review and fix, each step by a different agent. \`--chain claude:plan,codex:implement,antigravity:review\`, \`--rounds 2\`.

In the app each agent works live on screen, side by side when you ask several. Agents (4) → an agent → "Ask it something" does the same for one agent.
`,
  },
  {
    id: 'handoff',
    title: 'Handoffs',
    summary: 'Continue a session in another agent',
    body: `
Ran out of quota in one agent, or want another one to take over? Hand the session off.

- \`headagent switch <agent>\`: summarizes your latest session and opens the other agent with it.
- \`headagent handoff\`: writes the summary (what was asked, what was done, what is left, the files involved). \`--from claude|codex|antigravity\`, \`--session <id>\`, \`--note "…"\`.
- \`headagent resume\`: prints a prompt that continues the latest handoff.
- \`headagent sessions\`, \`headagent handoffs\`: list them.

In the app: Hand off a session (6) lists your recent sessions with their first prompt.
`,
  },
  {
    id: 'mcp',
    title: 'The bus and MCP',
    summary: 'Agents calling each other from inside their own sessions',
    body: `
headagent is also an **MCP server**. Connect it (\`headagent setup\`, or Agents (4) in the app) and an agent you are already working with can call the others itself: "ask Codex to review this", "run a team on this".

The agents share a **bus** in \`.headagent/bus/\`: messages, a task board and file leases, so members working at the same time don't edit the same file.

| Tool | What it does |
|---|---|
| \`headagent_team\` | run a whole team on a goal |
| \`headagent_delegate\`, \`headagent_fanout\` | one agent, or several at once |
| \`headagent_steer\` | tell a working agent something |
| \`headagent_ship\` | commit a finished run to a branch or PR |
| \`headagent_send\`, \`headagent_inbox\` | messages between agents |
| \`headagent_task_*\` | the task board |
| \`headagent_claim_files\`, \`headagent_release_files\` | file leases |
| \`headagent_get_context\`, \`headagent_remember\` | the shared rules and memory |
| \`headagent_write_handoff\`, \`headagent_latest_handoff\` | handoffs |

The bus from the command line: \`headagent agents\`, \`send\`, \`inbox\`, \`tasks\`, \`log\`, \`locks\`. \`headagent mcp --setup\` prints the config to add by hand.
`,
  },
  {
    id: 'config',
    title: 'Settings and environment',
    summary: 'Where things are saved, and the variables',
    body: `
**Your settings** (default agents and lead, your look, default skills, saved member models): \`~/.config/headagent/config.json\` (\`$XDG_CONFIG_HOME\` is respected). **The project's**: \`.headagent/headagent.json\` (teams, custom agents, targets). **Runs**: \`.headagent/runs/\`, one report, timeline and log per agent.

| Variable | What it does |
|---|---|
| \`HEADAGENT_THEME\`, \`HEADAGENT_LINES\` | the look for this session |
| \`HEADAGENT_MAX_CONTINUES\` | how often an agent that hit its step limit is continued (default 2) |
| \`HEADAGENT_MAX_DEPTH\` | how deep agents may delegate to each other (default 2) |
| \`HEADAGENT_ALLOW_YOLO=1\` | lets MCP callers use \`yolo\` mode |
| \`HEADAGENT_NO_ANIMATION=1\` | no intro animation (also off with \`NO_COLOR\` or \`CI\`) |
| \`HEADAGENT_HOME\` | use another home folder for settings and your skills |
| \`NO_COLOR\` | no color |

**Custom agents.** Any CLI can be a team member: add it under \`"agents"\` in \`.headagent/headagent.json\` with its command (\`{prompt}\`, \`{model}\`, \`{mode}\` are filled in) and how to read its output.
`,
  },
  {
    id: 'screen',
    title: 'The screen agent',
    summary: 'An agent that sees the screen and uses the mouse and keyboard',
    body: `
The screen agent looks at your screen and uses the mouse and keyboard, the way you would. Give it a task in words: it takes a screenshot, decides the next few clicks and keystrokes, does them, looks again, and goes on until it is done. Then it reports what it did and what it saw.

Use it to check that a change works in the running app ("open http://localhost:3000, log in as the demo user, the dashboard must show 3 projects"), or for steps in a desktop app or a web page that no CLI can reach.

\`\`\`
headagent screen "open http://localhost:3000 and check the login form shows an error for a wrong password"
headagent screen doctor                     # what this machine needs
headagent screen live on                    # let it really click and type (off until you say so)
\`\`\`

## In a team

It is a member like any other, but only when you name it. Automatic teams, relays and auditors never pick it.

\`\`\`
headagent team "add a dark mode toggle" --members codex@gpt-5.5,ui=screen@anthropic/claude-opus-5-6
\`\`\`

The lead is told what it can do: it gives the screen agent UI checks after the code they check is written. In \`read\` mode the screen agent only looks; in \`check\` and \`write\` mode it clicks and types. It never edits files. Screen tasks run one at a time, because there is one screen.

## Safe by default

- **A dry run until you allow live input.** Until then it plans from one screenshot and reports what it would do. Only you can allow live input: \`headagent screen live on\` (your own config), \`--live\` for one run, or \`HEADAGENT_SCREEN_LIVE=1\`. A repository's \`.headagent/headagent.json\` cannot turn it on.
- **Move the mouse and it stops.** It notices that the pointer is not where it left it and gives the screen back to you. Ctrl+C stops it too. (On Wayland it cannot see the pointer, so only Ctrl+C or the dashboard stops it.)
- **Some steps wait for you.** Sending, buying, deleting, publishing, closing an app, and typing a destructive command (\`rm -rf\`, \`sudo\`, \`git push --force\`…) stop the task with "waiting for a human". In \`yolo\` mode it does them itself. Locking the screen, logging out and Ctrl+Alt+Delete are never sent.
- **Its model sees your screen.** Screenshots go to the model you chose, so use a local model (\`ollama:qwen2.5vl\`) when the screen shows what must not leave your machine. Screenshots are not kept (\`--frames <dir>\` keeps them).

## Its model

Any model that reads images. \`--model\`, or \`headagent screen model <name>\` to set a default:

| Name | Needs |
|---|---|
| \`anthropic:claude-opus-5-6\` | \`ANTHROPIC_API_KEY\` |
| \`openai:gpt-5.5\` | \`OPENAI_API_KEY\` |
| \`gemini:gemini-3-pro\` | \`GEMINI_API_KEY\` |
| \`openrouter:<vendor/model>\` | \`OPENROUTER_API_KEY\` |
| \`ollama:<model>\`, \`lmstudio:<model>\`, \`vllm:<model>\` | a local server, no key |
| \`claude\`, \`codex\` | that agent CLI, signed in: no API key, slower |

With none named it takes the first that works: your default, an API key in the environment, then Claude Code or Codex. In a team, the member's model is the screen agent's model: \`screen@ollama/qwen2.5vl\`.

## One app only, in the background

\`--app <name>\` keeps it inside one app: the model sees only that app's windows (the rest of the screen is blacked out), and gets the app's buttons and fields from its accessibility tree as a numbered list, so it can say \`click #12\` instead of guessing pixels. With \`--input background\` it acts through that tree (set a field, press a button) and never touches your mouse or keyboard, so you can keep working while it does.

\`\`\`
headagent screen "reply 'on my way' to the last message" --app slack --input background
headagent screen apps                       # the windows it can see
headagent screen elements --app firefox     # that app's elements, as the model gets them
\`\`\`

\`--display 2\` picks a monitor. Apps that draw their own controls (games, some Electron and Java apps) have few elements; it falls back to pixels there.

## Fast, and it checks its work

- **It acts while the model is still writing.** Each command runs as soon as its line arrives (\`--no-stream\` turns that off).
- **A second, small model decides the quick questions.** Is this step risky (it waits for you)? Is the task really done (a fresh screenshot is checked before it stops)? By default a fast model of the same vendor (\`anthropic:claude-haiku-5-5\` next to Claude), or rules on your machine (\`local\`). \`--decider <model|local|none>\`, or \`headagent screen decider <model>\` to keep it.
- **Every run is timed.** \`headagent screen replay\` shows how long each step took (capture, encode, first command, the model, the input, waiting for the screen to settle) and which part was the slowest. \`headagent screen traces\` lists the runs; \`headagent screen bench\` measures capture and the model on this machine.

## Say it instead

\`headagent screen --voice\` listens for 8 seconds (\`--seconds\`) and does what you said; \`--voice-file task.wav\` takes a recording. Speech becomes text with whisper.cpp on your machine when it is installed with a model, else OpenAI, Groq or Gemini (\`headagent screen stt <vendor:model>\` to choose).

## The companion app and other clients

\`headagent screen serve\` runs the screen agent as a small server on 127.0.0.1 (HTTP and WebSocket, a token in your config folder). The desktop companion app in \`companion/\` uses it: push to talk, a cursor that shows where it is about to click, a pill that asks before risky steps, Esc twice to stop. Any other client can too: the protocol is in \`spec/screen-protocol.md\`.

## What each system needs

| System | Screen and input | Elements, \`--input background\` |
|---|---|---|
| Linux (X11) | \`xdotool\` and a screenshot tool (\`maim\`, \`scrot\`, ImageMagick or \`gnome-screenshot\`) | \`python3\` with AT-SPI (\`python3-gi\`, \`gir1.2-atspi-2.0\`) |
| Linux (Wayland) | \`ydotool\` with \`ydotoold\` running, and \`grim\`, \`gnome-screenshot\` or \`spectacle\` | the same; apps cannot list other apps' windows there |
| macOS | nothing to install: allow Screen Recording and Accessibility for your terminal | the same Accessibility permission |
| Windows | nothing to install (PowerShell) | nothing (UI Automation) |

\`headagent screen doctor\` says what is missing and how to install it.

## By hand, and from other agents

\`headagent screen look\` saves a screenshot. \`headagent screen act "click 400 300" "type \\"hello\\""\` sends commands through the same safety gate, in that screenshot's pixels. Over MCP, any agent can do the same with \`headagent_screen_look\`, \`headagent_screen_act\` and \`headagent_screen_task\`.
`,
  },
  {
    id: 'trouble',
    title: 'When something goes wrong',
    summary: 'Sign-ins, errors, stuck agents',
    body: `
- **Start with \`headagent doctor\`** (or Agents (4)): what is installed, signed in and connected, and the exact command to fix what isn't.
- **"needs sign-in"**: run the command shown (for example \`claude\`, \`codex login\`, \`opencode auth login\`) once in a normal terminal.
- **A task failed with an API error** ("API key has expired", "quota exceeded"): that comes from the agent's own account, not from headagent. Fix it in that CLI, then Continue (2) on the conversation to have the work done.
- **An agent stopped at its step limit**: headagent continues it by itself; see \`headagent help models\`.
- **An agent never answers**: usually a model server that can't be reached (check your local model is running). It is stopped after 15 minutes; \`--timeout <sec>\` makes that shorter. Steer it (\`m\`) or revise its task (\`r\`) in the dashboard.
- **Clashing changes with worktrees**: the second patch is saved in \`.headagent/runs/\` and the lead sees it in its review.
- **Agent files out of date**: \`headagent sync\`; \`headagent check\` tells you which drifted.

Still stuck? Open an issue: https://github.com/furkanyesildag/headagent/issues
`,
  },
];

for (const t of TOPICS) t.body = t.body.trim();

export const topic = (id) => TOPICS.find((t) => t.id === String(id || '').toLowerCase())
  || TOPICS.find((t) => t.title.toLowerCase().includes(String(id || '').toLowerCase()));
