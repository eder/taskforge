# TaskForge

<p align="center">
  <strong>One terminal. Multiple coding agents. One controlled engineering workflow.</strong>
</p>

<p align="center">
  Open-source local-first agent runtime with planning and coding modes, durable work sessions, and a multi-agent engine for isolated worktrees, verification, and Git delivery.
</p>

<p align="center">
  <a href="https://github.com/eder/taskforge/actions/workflows/ci.yml"><img src="https://github.com/eder/taskforge/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="Node.js >= 22"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-blue.svg" alt="TypeScript"></a>
</p>

TaskForge does not try to be another coding model. It sits above the coding-agent CLIs you already use and turns them into a supervised engineering workflow.

The default `tf` command opens the **V2 agent CLI**. Its coordinator can inspect the repository, maintain a plan, propose local edits, or delegate work to the existing multi-agent worktree engine. Session state and permissions are controlled by the same headless `AgentSession` runtime that embedded clients can use.

The earlier Direct Mode, pipelines, Debate Councils, and Living Plans remain available through **`tf --legacy`**. Their slash commands and rollback behavior belong to that interface; they are documented separately below.

> [!WARNING]
> **TaskForge is experimental (beta).** Use it on a test repository, or inside a container or VM, until you trust it.
> The agents run as your user with **no sandbox**: they can read anything you can read (for example `~/.ssh`, `~/.aws`, your shell history). Orchestrated changes are delivered through explicit tools or commands such as `tf apply` and `tf pr`; approved local tools and legacy Direct Mode edits can modify the active working tree. See [Safety](#safety-read-this-first) and [SECURITY.md](SECURITY.md).

## Quick start

### Requirements

- **Node.js 22+** (`node -v`)
- **Git** (`git --version`)
- **pnpm 12+** (run `corepack enable` to activate the pinned version automatically)
- **Claude Code or Codex CLI** installed and authenticated for a coordinator that uses your existing CLI access, with no API key required:
  - [Claude Code](https://docs.anthropic.com/en/docs/agents-and-tools/claude-code/overview) — `claude`
  - [OpenAI Codex CLI](https://github.com/openai/codex) — `codex`
- **Optional providers:** [Google Antigravity](https://antigravity.google/) (`agy`) can execute worker assignments, but does not provide the V2 structured coordinator bridge. [Ollama](https://ollama.com/) can serve a local coordinator or coding worker when configured. OpenAI and Gemini API coordinators are also supported.

> [!TIP]
> **No API key required for the CLI coordinator.** Set `coordinator.provider: cli` to use eligible Claude Code/Codex CLI sessions exclusively. This setting never falls back to a paid API. The default `auto` selection can use configured API providers or a local Ollama instance before trying the CLI bridge. See the [provider guide](docs/modern-agent-cli.md#choose-the-coordinator).

### Install from source

> TaskForge `1.0.0-rc.1` is currently installed from source (or via Docker container mode). Do **not** use `npm link apps/cli`—npm cannot resolve pnpm `workspace:*` dependencies.

```bash
git clone https://github.com/eder/taskforge.git
cd taskforge
corepack enable
pnpm install
pnpm build

# Link `tf` globally with pnpm:
pnpm --dir apps/cli link --global

# Verify the binary is on your PATH:
tf --version
```

If `tf` is still not found after `pnpm link --global` (for example if pnpm's global bin directory is not on your `PATH`), create a direct symlink instead:

```bash
chmod +x apps/cli/dist/bin.js
sudo ln -sf "$(pwd)/apps/cli/dist/bin.js" /usr/local/bin/tf
```

*(Prefer running isolated? Build and launch with Docker instead: `docker build -t taskforge .` then run `scripts/tf-container.sh` from your target repository.)*

### First 5 minutes

Enter any Git repository and verify your environment:

```bash
cd /path/to/your-project
tf setup       # guided first-time checks: environment, optional .taskforge/config.yaml, smoke test
tf selftest    # optional: proves edit → verify → integrate → apply → undo on a throwaway repo
tf --plan      # open the default agent CLI in inspection/planning mode
```

Inside the default agent CLI:

```text
/agents
/plan Inspect the authentication flow and plan a fix for expired sessions
/code Implement the plan and run the relevant tests
/sessions
/fork Try a smaller implementation
/new Review the payment retry path
/resume <session-id-from-/sessions>
```

Plan mode permits inspection and plan updates. Code mode permits implementation subject to tool approvals. Read the proposed command or edit before approving it; local tools act on the current checkout. A conversation fork copies context and the plan into another session **in the same working directory**.

Use `tf --resume <session-id>` to reopen a saved session directly, or `tf --new` to start a new one. Without either flag, `tf` continues the latest saved session when available; a new session defaults to code mode. The [modern agent CLI guide](docs/modern-agent-cli.md) covers permissions, persistence, skills, streaming, and the headless API.

<details>
<summary><strong>Install troubleshooting</strong></summary>

- **`tf: command not found`**: Run `pnpm bin -g` and ensure that folder is in your shell `PATH`, or use the `ln -sf "$(pwd)/apps/cli/dist/bin.js" /usr/local/bin/tf` symlink shown above.
- **Wrong `pnpm` version**: Run `corepack enable` (ships with Node.js 22+) so pnpm matches `packageManager` in `package.json`.
- **Agent reported as signed out**: Run `tf doctor` to see the exact login command (for example `claude auth login` or `codex login`).
- **Running without linking globally**: From the TaskForge clone directory, you can always execute `pnpm tf -- --version`.

</details>

## Safety: read this first

- **No sandbox.** Agents are the CLIs you already have (`claude`, `codex`, `agy`) running as your user. TaskForge limits what it forwards to them and what it integrates; it does not stop an agent process from reading files your user can read, and writes outside its worktree are not prevented or detected. Use a test repository, or run TaskForge inside a container or VM, especially with code you did not write.
- **Container mode.** `docker build -t taskforge .` then, from the project to work on, `scripts/tf-container.sh` runs TaskForge and all its parallel agents in one container that cannot see your host `HOME`. Pass provider keys as `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`; sign-ins done with the host CLIs are not available inside. It does not limit network access or protect the mounted repository (see [SECURITY.md](SECURITY.md)). The image includes Claude Code and Codex; add Antigravity in a derived image.
- **Plan mode is enforced at the tool boundary.** `tf --plan` or `/plan <goal>` allows inspection and session plan updates while blocking workspace edits, mutating shell commands, delegated writes, and delivery. `/code` enables implementation under the approval policy. `--yes` and `/auto on` do not override plan mode.
- **Orchestrated delivery is explicit.** Orchestrated work happens in isolated Git worktrees and an integration branch. Inspect and deliver it through the V2 coordinator's tools, standalone `tf apply` / `tf pr`, or legacy `/diff` / `/apply` / `/pr`. Approved local tools and legacy Direct Mode edits can modify your active working tree. V2 `/undo` reverses an applied run; it does not roll back arbitrary local edits.
- **Orchestrated runs have a reported-token budget by default.** The default `economy` profile uses one agent per task and stops starting new tasks after 1,000,000 reported tokens (`standard`: 2,000,000; `thorough`: 4,000,000; `execution.tokenBudget: 0` disables that cap). This is an orchestration limit, not a provider billing limit or a global coordinator spending ceiling.
- **Saved sessions contain local project data.** `.taskforge/sessions/` holds conversation context, tool arguments/results, and plans. Keep it private. Resume restores context without replaying tools; approval grants are not restored. See the [session guide](docs/modern-agent-cli.md#durable-work-sessions).

### Known limits

- Release candidate (`1.0.0-rc.1`): interfaces and configuration may still evolve before `1.0.0` GA.
- Tested on macOS and in CI on Linux (Node 22 and 24). Windows is not supported or tested.
- V2 coordinator text streams incrementally through the OpenAI client. Gemini, Ollama, and CLI bridges currently return complete coordinator responses; worker output has separate streaming support.
- Session snapshots retain bounded current context, including the current tool-call/result history. Compaction can replace older context with a summary; snapshots are not an append-only audit log.
- The legacy shell's conversational shortcuts and deterministic fallback classifier recognize English and Portuguese phrases. Use its documented slash commands for unambiguous control. These legacy dispatch rules do not describe the V2 coordinator.
- `tf doctor` (and the agent list at startup) asks Claude Code (`claude auth status`) and Codex (`codex login status`) whether they are signed in, with no model call, and shows a signed-out agent as not ready with the command to sign in. Antigravity has no status command, so it is reported as installed only, and a quota that has not failed yet cannot be known without a real call: quota is shown from failures TaskForge has already seen.
- Verification only helps if the project has check commands. `tf setup` / `tf init --check` configure and test them; a change that passed with no checks run is reported as **not verified**.

## What happens after a prompt

1. `AgentSession` restores the selected conversation and plan, then supplies the active mode and bounded repository context to the coordinator.
2. The model returns text or proposes tools. Deterministic validation checks their arguments, permissions, and execution limits before they run.
3. The coordinator can inspect local files, update the plan, request a local edit, or delegate a scoped task graph to the multi-agent worktree engine. Only delegated orchestration creates task worktrees.
4. Tool proposals and completed results are checkpointed into the session. Verification and delivery remain explicit tool operations; a final model reply alone is not evidence that tests ran.

The worktree engine still owns task scheduling, provider processes, scope checks, recovery, verification, and integration. The session runtime supplies a common lifecycle for terminal and embedded clients.

## Why TaskForge

One coding agent is easy to operate. Several coding agents working against the same real repository create a different problem:

- Which agent should own each task?
- Should the work be split, reviewed, or kept with one agent?
- How do agents work concurrently without corrupting the same checkout?
- What happens when an attempt fails verification?
- What happens when a provider becomes unavailable?
- How do you preserve failure evidence instead of restarting blindly?
- How do you know a successful process actually completed the engineering task?
- How do you inspect changes before they reach your branch?

Without a control plane, the human becomes the control plane.

TaskForge is designed to remove that coordination overhead while preserving explicit control where it matters.

## Product capabilities

The default V2 agent CLI provides plan/code modes, durable sessions, a structured tool loop, bounded project instructions and skill loading, and access to local tools and the worktree engine. Its terminal-independent API is `AgentSession`.

The following broader workflows are retained through the **legacy shell (`tf --legacy`) and standalone commands**. Their slash syntax is not the default V2 command catalog.

| Capability | What TaskForge does |
| --- | --- |
| Smart Auto-Dispatch & Direct Mode | Fast conversational prompts (`auto`, `@claude`, `@codex`, `@agy`, `@ollama`, `@all`, `@smart`) with live streaming, `#file` & `#image` attachments, SQLite sessions, and instant `/undo` checkpoints |
| Multi-Agent Pipelines & TDD | Chain agents inline (`@a -> @b` implement→review, `@a <-> @b` debate, `@a @b --edit` competitive worktrees with hybrid per-file `mix`, `/tdd` adversarial Red→Green) |
| 3-Round Debate Council | `/council` runs independent proposals, dedicated per-solution cross-critiques, refinements, Round 4+ follow-ups, `.taskforge/councils/*.md` transcripts, and 1-Enter handoff |
| Living Plan & Wave Execution | Domain-agnostic `.taskforge/plan.md` (`/blueprint`) with greenfield detection, deterministic Wave 2 parallel fan-out, and seamless wave transitions |
| Natural-language orchestration | Turns an engineering goal into structured tasks, dependencies, contracts, and acceptance criteria |
| Repository instructions & Memory | Discovers `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, unified `/skills`, and durable cross-agent `.taskforge/memory.md` |
| Isolated parallel worktrees | Runs writable tasks in separate Git worktrees with collision-free per-worktree port blocks (`.taskforge.env`) and a Peer Mailbox + advisory file locks |
| Live supervision & Local Web Cockpit | Streams activity in one terminal (`tf --legacy`, `tf dash --stream`) or in the strictly-local `127.0.0.1` Web Cockpit (`tf ui` / `/ui`) |
| Completion Gate & Verification | Separates “process exited” from “task complete”; runs tests, lint, typecheck, baseline diffing, review, and optional dual review |
| Progressive recovery | Reuses failure evidence and candidate branches before reassigning to another healthy agent |
| GitHub Autopilot & Explicit delivery | `/fix-ci`, `/review-pr`, `/issue`, plus controlled `/diff`, `/apply`, `/pr`, `/undo`, and `/discard` |
| IDE, Automation & SDK | Stdio MCP server (`tf mcp serve`), local daemon & scheduler (`tf daemon`, `tf schedule`), lifecycle hooks & desktop notifications, `/voice`, `/multirepo`, and TypeScript `TaskForgeClient` SDK |

## Direct Mode, Pipelines & Debate Council

Launch **`tf --legacy`** for these workflows. Its **`auto`** mode routes quick questions and single-agent work directly while keeping full multi-agent execution available through the prefixes below:

```text
# Direct addressing with #file autocomplete and #image attachments
@codex fix the retry bug in #src/client.ts
@claude inspect the layout issue shown in #screenshots/header.png
@all compare Redis vs Postgres advisory locks for job deduplication

# Multi-agent pipelines & competitive edits
@codex -> @claude implement webhook signature verification and review edge cases
@claude <-> @codex debate whether to split billing into a separate worker
@claude @codex --edit refactor #src/parser.ts   # compare diffs, or mix fileA:#1 fileB:#2
/tdd @claude -> @codex enforce 100 req/min rate limiting on /api/*

# 3-round Multi-Agent Solution Debate Council
/council migrate our single-tenant Postgres schema to multi-tenant isolation

# Instant safety net, model tuning & cross-agent memory
/model codex o3 high
/memory add Always use pnpm and strict TypeScript
/undo                         # instant Direct Mode checkpoint rollback
```

See [docs/direct-mode-and-workflows.md](docs/direct-mode-and-workflows.md) for the complete guide (including `/skills`, `/compact`, `&` background jobs, `/voice`, and GitHub Autopilot `/fix-ci`, `/review-pr`, `/issue`).

## Living Plan & Phased Wave Execution

In **`tf --legacy`**, use `/blueprint` (alias `/waves`) to create and evolve a Git-trackable `.taskforge/plan.md` for greenfield builds or multi-module milestones. This is separate from a V2 session's durable plan:

```text
/blueprint Build a multi-tenant invoicing API with Stripe webhooks and PDF export
/blueprint refine Add a dedicated audit-log slice to Wave 2
/blueprint next    # Wave 1 foundation → auto-apply + re-scan → Wave 2 parallel fan-out → Wave 3 integration
```

Parallel worktrees automatically receive collision-free port blocks in `.taskforge.env` (`PORT`, `TASKFORGE_API_PORT`, `TASKFORGE_DB_PORT`) and coordinate via a file-backed Peer Mailbox (`.taskforge/mailbox/`). See [docs/living-plan-and-waves.md](docs/living-plan-and-waves.md).

## Web Cockpit, MCP Server, Daemon & TypeScript SDK

TaskForge extends beyond the terminal while staying strictly local-first:

- **Local Web Cockpit (`127.0.0.1`):** run `tf ui` (or `/ui` in the legacy REPL) for live SSE status, visual diffs, Living Plan wave tracking, Debate Council transcripts, and memory management. It is the existing dashboard, not a visual `AgentSession` client.
- **MCP Server for IDEs:** run `tf mcp serve` to expose `taskforge_council`, `taskforge_blueprint`, `taskforge_memory`, `taskforge_run_direct`, `taskforge_checkpoints`, and `taskforge_status` to Cursor, VS Code, Claude Desktop, or Antigravity.
- **Daemon & Recurring Schedules:** automate periodic audits or CI checks with `tf schedule add 6h "@codex audit security"` and `tf daemon start --ui-port 4310`.
- **Headless agent runtime:** use `AgentSession` for the default CLI's session, mode, approval, event, and cancellation lifecycle; supply the tools your embedded client should expose. See the [working example](docs/modern-agent-cli.md#embed-the-same-session-runtime).
- **Existing TypeScript SDK and MCP:** `TaskForgeClient` and `tf mcp serve` retain their earlier interfaces; they have not been migrated to `AgentSession`.
- **Multi-Repo & Local Ollama:** coordinate sibling repos with legacy `/multirepo` and run local models with legacy `@ollama`.

See [docs/platform-integrations.md](docs/platform-integrations.md) for copy-pasteable MCP configs, SDK snippets, Ollama setup, and lifecycle hooks.

## Repository instructions are part of the plan

TaskForge treats repository-authored guidance as project context, not incidental prose.

Supported instruction entry points currently include:

```text
AGENTS.md
CLAUDE.md
GEMINI.md
```

The V2 context loader reads these root files and explicit local Markdown references with containment and size limits. It lists project skill metadata and loads a selected skill on demand. The orchestration planner also resolves applicable nested instruction files for task paths.

This is important for repositories that encode rules such as:

- directory ownership;
- architecture constraints;
- required verification commands;
- provider-specific guidance;
- “do not modify” areas;
- project-specific workflow rules.

More-specific path instructions refine root-level guidance.

## Recovery is evidence-driven

TaskForge does not want a failed task to become an infinite retry loop or a blind restart.

For the standard recoverable task path, the default recovery budget is:

```text
first failed attempt
      ↓
same agent repairs with concrete failure evidence
      ↓
second failed attempt
      ↓
reassign to another healthy agent with accumulated context
      ↓
recovery budget exhausted
      ↓
task becomes BLOCKED
      ↓
delivery stays disabled
```

When verification fails, the next attempt can receive the failing command, exit code, output, and candidate commit instead of starting from an empty description.

The default recovery budget is controlled by:

```yaml
verification:
  maxReworkCycles: 2
```

## Git and delivery model

TaskForge's **orchestrated assignments** keep execution away from your primary working tree. V2 local edits and legacy Direct Mode operate on the active checkout instead.

Writable assignments run in isolated worktrees under:

```text
.taskforge/worktrees/
```

Successful task commits are integrated into a run-specific branch. Delivery is a separate step.

```text
agent worktree
     ↓
completion gate
     ↓
verification
     ↓
task integration
     ↓
run branch
     ↓
/diff → /apply or /pr
```

A completed run does not silently merge itself into `main`.

## Legacy orchestrated workflow

Start the retained legacy interface for this walkthrough:

```bash
tf --legacy
```

Typical interaction:

```text
> analyze the payment retry path and fix duplicate processing

✦ Plan Proposal
  TASK-01  investigate retry/idempotency boundary
  TASK-02  implement fix and regression coverage
  TASK-03  review verification evidence

> yes
```

While agents work, TaskForge remains the cockpit. You can inspect tasks, stream output, focus an agent, answer interactions, or cancel/reassign work.

When the run is complete:

```text
/diff
/pr
```

For a detailed walkthrough, see [docs/usage.md](docs/usage.md).

## Interactive command reference

### Default agent CLI (`tf`)

| Command | Purpose |
| --- | --- |
| `/help` | Show the V2 command menu |
| `/plan [goal]` | Enter plan mode; show the saved plan or inspect and plan a goal |
| `/code [goal]` | Enter code mode; optionally start implementation |
| `/mode [plan\|code]` | Show or change the session mode |
| `/sessions` | List saved work sessions |
| `/new [title]` | Start an independent conversation and plan |
| `/resume <id>` | Resume a saved session; a unique ID prefix is accepted |
| `/fork [title]` | Copy this conversation and plan into a new session in the same checkout |
| `/agents` | Inspect coordinator and worker availability |
| `/model [model]` | Show or switch the coordinator model where the provider supports it |
| `/effort <low\|medium\|high>` | Set coordinator reasoning effort where supported |
| `/cost` | Show reported coordinator/worker usage and available estimates |
| `/runs` | List recent worktree runs |
| `/recover` | Inspect saved project context from TaskForge and supported agent histories |
| `/auto [on\|off]` | Toggle automatic approval; plan mode and hard guards still apply |
| `/undo` | Revert the latest applied TaskForge run; requires code mode |
| `/compact` | Compact older coordinator context and save the new snapshot |
| `/clear` | Reset this session's context, plan, and approval grants |
| `/exit` | Exit the CLI |
| `!<cmd>` | Run a command directly in code mode; outside the model's tool approval flow |

### Retained legacy shell (`tf --legacy`)

The complete legacy public catalog remains listed below and is checked against the legacy CLI command menu by the test suite. Similar command names can have different semantics: legacy `/resume` unpauses execution, while V2 `/resume <id>` loads a saved conversation.

| Command | Purpose |
| --- | --- |
| `/help` | Display the complete command reference |
| `/health` | Inspect Router, agents, provider quota, and local database health |
| `/plan` | Inspect the current proposed or active plan |
| `/blueprint` | Create, inspect, refine, or advance a domain-agnostic Living Plan (`.taskforge/plan.md`) across execution waves (`/blueprint [goal\|next\|refine <text>\|reset]`) |
| `/council` | Convene a 3-round Multi-Agent Solution Debate Council (`/council [@a @b] <problem>`): independent proposals, dedicated per-solution cross-critiques, proponent refinements, interactive follow-up rounds, and 1-Enter handoff |
| `/tdd` | Adversarial Multi-Agent TDD loop (`/tdd [@tester -> @implementer] <spec>`): Agent A writes failing tests (Red), Agent B implements until passing (Green) |
| `/memory` | View or manage durable cross-agent project memory (`.taskforge/memory.md`) shared by all agents (`/memory [add <text>\|remove <#>\|clear]`) |
| `/compact` | Compact older Direct Mode conversation turns into a dense rolling summary without losing key decisions |
| `/skills` | List reusable project skills discovered across `.taskforge/skills/`, `.claude/commands/`, and `.agents/skills/` |
| `/skill` | Run a reusable project skill with any agent (`/skill <name> [@codex\|@agy\|@claude\|@all] [args]`, or directly `/<name> [args]`) |
| `/bg` | List or inspect asynchronous background jobs started with `& <command>` |
| `/fix-ci` | Fetch failing GitHub Actions CI logs via `gh` and dispatch a targeted fix |
| `/review-pr` | Run an independent multi-agent review on a GitHub Pull Request (`/review-pr [#number]`) with 1-Enter comment posting |
| `/issue` | Fetch a GitHub Issue (`/issue <#number>`) into Orchestrated Planning, `/blueprint`, or `/council` |
| `/ui` | Start or stop the strictly-local Web Cockpit (`127.0.0.1`) with live SSE updates, visual diff viewer, Living Plan tracker, and Debate Council browser (also `tf ui`) |
| `/schedule` | Manage recurring scheduled automations (`/schedule [list\|add <interval> <cmd>\|remove <id>\|run <id>]`, also `tf schedule` & `tf daemon`) |
| `/voice` | Capture and transcribe local voice prompts via `sox` + `whisper` / `TASKFORGE_VOICE_CMD` (`/voice [seconds]`) |
| `/multirepo` | Coordinate linked sibling repositories (`/multirepo [status\|init <paths...>\|branch <name>]`) |
| `/runs` | List past execution runs and delivery status |
| `/inspect` | Inspect run → task → assignment history; accepts an optional run id |
| `/tasks` | Show task and assignment status; accepts an optional task id |
| `/status` | Open the full TUI dashboard |
| `/agents` | Show detected agent harnesses and availability; `/agents reset <id>` forgets a recorded failure (also `tf agents reset <id>`) |
| `/use` | Switch direct chat target (`/use <claude\|codex\|agy\|all\|auto>`); you can also use `@claude`, `@codex`, `@agy`, `@all`, `@codex -> @agy` (implement→review handoff), `@codex <-> @agy` (2-round debate), `#file` autocomplete, or `!cmd` |
| `/model` | Show or set per-agent model and reasoning effort (`/model <agent> <model> [effort]`, `/model <agent> effort <level>`, `/model <agent> reset`); saved to `.taskforge/config.yaml` and active immediately |
| `/checkpoints` | List automatic Direct Mode working-tree checkpoints available for instant `/undo` |
| `/stream` | Enter live output; accepts an optional task id |
| `/focus` | Focus one active agent by index, for example `/focus 2` |
| `/back` | Leave agent Focus Mode |
| `/raw` | Show persisted raw provider output; accepts an optional agent index |
| `/pending` | Show interactions waiting for human approval |
| `/approve` | Approve the current plan or a pending interaction |
| `/deny` | Deny a pending interaction |
| `/reject` | Reject the current plan with optional feedback |
| `/constraint` | Add a constraint to the current plan |
| `/reassign` | Reassign work to another healthy agent |
| `/cancel` | Cancel the active run or one active assignment |
| `/pause` | Pause orchestrator execution |
| `/unpause` | Continue a paused execution (`/resume` still works; it is not the same as `tf resume`) |
| `/fix` | Repair what blocked a run (link a missing `.env`, start the database service) and continue it; pressing Enter accepts the suggestion |
| `/retry` | Continue a failed, cancelled or interrupted run (same as `tf resume`); pressing Enter accepts the suggested retry |
| `/clear` | Start fresh: earlier runs stop being used as context for new requests |
| `/cost` | Show token usage and cost telemetry |
| `/stats` | Show execution and orchestration efficiency metrics |
| `/diff` | Inspect changes from a completed run; accepts an optional run id |
| `/undo` | Undo the last Direct Mode edit (instant checkpoint restore) or the last applied orchestrated run with a revert commit |
| `/answer` | Answer a question an agent is waiting on (`/answer [request-id] <text>`); `/approve` and `/deny` stay for permissions |
| `/workflow` | Show or set the Git workflow (`trunk`, `github-flow`, `gitflow`, `current-branch`); saved to `.taskforge/config.yaml` with its comments kept |
| `/apply` | Apply a completed run to its target branch |
| `/pr` | Create a pull request for a completed run |
| `/discard` | Keep the integration branch without applying delivery |
| `/clean` | Clean temporary worktrees and branches |
| `/exit` | Exit the interactive session |

Type `/` inside the REPL to open the interactive command menu.

## Headless usage

The standalone commands below operate on orchestration runs. `tf resume run-<id>` recovers a run; `tf --resume <session-id>` opens a V2 conversation. For an embedded agent loop, use the [headless `AgentSession` example](docs/modern-agent-cli.md#embed-the-same-session-runtime).

```bash
# Full orchestration pipeline
tf run "Fix memory leak in websocket reconnection"

# Headless execution
tf exec "Add regression coverage for checkout retries" --yes --concurrency 2

# Import a GitHub issue
tf issue 123

# Continue an interrupted, cancelled or failed run
tf resume run-<id>

# Inspect previous runs
tf runs
tf inspect run-<id>
tf inspect run-<id> --json

# Delivery
tf apply run-<id>
tf pr create run-<id> --base main

# Optional per-project config (shows the file before writing it)
tf init

# Local Web Cockpit, IDE MCP server, daemon & scheduled automations
tf ui --port 4310
tf mcp serve
tf schedule add 6h "@codex audit recent commits for security regressions"
tf daemon start --ui-port 4310

# Local offline BM25 repository index & insights
tf index "payment retry"
tf insights

# Diagnostics and cleanup
tf doctor
tf health
tf clean
```

See [docs/usage.md](docs/usage.md#headless-and-automation) for the operational differences between interactive and headless execution.

## Configuration

TaskForge resolves project configuration from:

```text
.taskforge/config.yaml
```

and global configuration from:

```text
~/.taskforge/config.yaml
```

A coordinator using only authenticated Claude/Codex CLI access can be selected independently from the orchestration router:

```yaml
coordinator:
  provider: cli
```

The V2 coordinator defaults to `auto`, which tries configured OpenAI, Gemini, available Ollama, and eligible CLI clients. An explicit `cli` selection stays on CLI providers even if they fail. `router` configures the existing task planner/staffing layer; it is separate from the conversational coordinator. See [provider capabilities](docs/modern-agent-cli.md#choose-the-coordinator).

A project configuration for the orchestration engine can include:

```yaml
router:
  provider: openai
  model: gpt-4o-mini
  fallback: static

execution:
  maxParallelTasks: 3
  defaultTimeoutMinutes: 30

collaboration:
  maxAgentsPerTask: 3

agents:
  claude:
    enabled: true
    model: claude-sonnet-4-6
    effort: high
  codex:
    enabled: true
    maxParallel: 2
    model: o3
    effort: high
  agy:
    enabled: true
  ollama:
    enabled: true
    model: qwen2.5-coder:latest

verification:
  tests: true
  lint: true
  typecheck: true
  review: true
  maxReworkCycles: 2

hooks:
  afterDirectEdit: "pnpm prettier --write $(git diff --name-only)"
  onRunComplete: "echo 'Run finished'"
  timeoutSeconds: 30

notifications:
  enabled: true
  sound: false
```

### Optional OpenAI router

The orchestration engine can use an OpenAI-backed planner/router for decomposition and staffing decisions.

```bash
export TASKFORGE_OPENAI_API_KEY="..."
```

The planner can use its deterministic/static fallback when a key is unavailable. The V2 conversation still needs an available coordinator: a configured model endpoint or a supported Claude/Codex CLI session.

Run:

```bash
tf doctor
```

to inspect your local setup.

### Optional OpenAI-compatible gateway (FreeLLMAPI)

TaskForge can send OpenAI-compatible requests to a configured gateway. The shared endpoint/key settings below are used by the orchestration router and, when selected, the OpenAI coordinator. Worker CLI configuration remains separate.

After installing and configuring [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi), set its unified API key in your shell:

```bash
export TASKFORGE_OPENAI_API_KEY="<your FreeLLMAPI unified API key>"
```

Then add this to `.taskforge/config.yaml` or `~/.taskforge/config.yaml`:

```yaml
coordinator:
  provider: openai
  model: auto
router:
  provider: openai
  baseUrl: http://localhost:3001/v1
  model: auto
```

The endpoint is also configurable with `TASKFORGE_OPENAI_BASE_URL` (higher priority than `router.baseUrl`). The gateway must support the requested OpenAI-style `/v1/chat/completions` features: tool calls for the V2 coordinator, JSON-schema structured responses for the router, and `/v1/models` for health checks. A model/profile such as `auto` is interpreted by the gateway. To keep conversation requests on Claude/Codex CLI access while configuring an orchestration router, use `coordinator.provider: cli` instead.

**Credential safety:** For non-default endpoints, TaskForge requires an explicitly configured key (`TASKFORGE_OPENAI_API_KEY` or `router.apiKey`). It will **not** forward an unrelated global `OPENAI_API_KEY` automatically. Keep keys outside committed project config whenever possible; use a local or HTTPS endpoint you trust.

**Agent processes are separate:** These settings do not configure the underlying Claude Code/Codex/Antigravity CLIs. Configure each compatible CLI separately if it should use a gateway, then confirm compatibility with its TaskForge adapter. Coordinator provider fallback and the planner's deterministic fallback are separate mechanisms.

## Architecture

TaskForge is a TypeScript monorepo. The default CLI wraps a headless session runtime; the multi-agent engine remains a tool-backed execution option.

```mermaid
flowchart TD
  CLI["Agent CLI"] --> Session["AgentSession"]
  Embedded["Embedded client"] --> Session
  Session --> Coordinator["Coordinator and tool validation"]
  Coordinator --> Policy["Mode and approval policy"]
  Policy --> Local["Local workspace tools"]
  Policy --> Engine["Planner, scheduler and worktrees"]
  Engine --> Checks["Verification and delivery"]
  Session --> Store["Session snapshots"]
```

The architectural rule is:

> AI interprets, proposes, negotiates, and reasons. Deterministic software controls authoritative state, process lifecycles, permissions, concurrency, Git state, verification, and repository integrity.

For deeper implementation notes, see:

- [Modern agent CLI and headless session runtime](docs/modern-agent-cli.md)
- [Architecture phases 0–5](docs/architecture-phases-0-5.md)
- [Architecture phases 6–13](docs/architecture-phases-6-13.md)
- [Architecture phases 14–22](docs/architecture-phases-14-22.md)
- [Git branch lifecycle and hardening](docs/git-branch-lifecycle-and-hardening.md)
- [Interaction Gateway specification](docs/spec-v2-interaction-gateway.md)

## When TaskForge is a good fit

Choose the interface that matches the work:

- **Daily inspection and implementation (`tf`):** use explicit plan/code modes, resumable sessions, local tools, and project skills. Embed the same lifecycle with `AgentSession` when building another client.
- **Direct pipelines and architecture councils (`tf --legacy`):** use `@codex -> @claude`, `/council`, and the earlier checkpointed Direct Mode workflow.
- **Large features and greenfield builds (`tf --legacy`):** evolve `.taskforge/plan.md` with `/blueprint` and fan out independent modules into worktrees.
- **Verification and controlled delivery:** use the worktree engine from the V2 coordinator, the legacy shell, or standalone commands to run checks, recover bounded failures, and review integration before delivery.

## Current status

TaskForge is currently **v1.0.0-rc.1 (release candidate)** and undergoing real-agent pilot validation (see [docs/release-criteria-1.0.md](docs/release-criteria-1.0.md) and [docs/pilot.md](docs/pilot.md)). Until `1.0.0` is published to npm, install from source or Docker as shown in [Quick start](#quick-start).

It is already dogfooded on real repositories, but users should expect interfaces and configuration to evolve while the control plane is hardened.

Current emphasis:

- a shared terminal/headless agent lifecycle with durable sessions;
- explicit planning and implementation modes;
- repository-aware planning;
- reliable multi-agent execution;
- live operator visibility;
- bounded recovery with evidence;
- completion and verification correctness;
- predictable Git delivery.

CI targets Node.js 22 and Node.js 24.

The new foundation does not yet include a visual `AgentSession` application, OS sandboxing, per-edit rollback for V2 local tools, or live steering of an active turn. The existing Web Cockpit and legacy SDK/MCP remain separate surfaces. See [delivered capabilities and follow-up work](docs/modern-agent-cli.md#delivered-foundation-and-follow-up-work).

## Documentation

- [Modern agent CLI](docs/modern-agent-cli.md) — default `tf`, plan/code modes, durable sessions, provider capabilities, skills, and headless `AgentSession`
- [Legacy Direct Mode, Pipelines & Debate Council](docs/direct-mode-and-workflows.md) — `tf --legacy`, `@agent`, pipelines, `/council`, checkpoints, memory, background jobs, and GitHub workflows
- [Legacy Living Plan & Wave Execution](docs/living-plan-and-waves.md) — `.taskforge/plan.md`, `/blueprint`, greenfield detection, deterministic Wave 2 fan-out, per-worktree `.taskforge.env` ports, Peer Mailbox & file locks
- [Platform Integrations](docs/platform-integrations.md) — `tf ui` Local Web Cockpit, `tf mcp serve` (Cursor / VS Code / Claude Desktop), `tf daemon` & `tf schedule`, `TaskForgeClient` TypeScript SDK, `@ollama`, lifecycle hooks, `/multirepo`
- [Legacy orchestration usage guide](docs/usage.md) — retained shell and standalone workflow from setup to PR delivery
- [Pilot checklist (validate with real agents)](docs/pilot.md)
- [Release criteria for 1.0](docs/release-criteria-1.0.md)
- [Architecture phases 0–5](docs/architecture-phases-0-5.md)
- [Architecture phases 6–13](docs/architecture-phases-6-13.md)
- [Architecture phases 14–22](docs/architecture-phases-14-22.md)
- [Git branch lifecycle and hardening](docs/git-branch-lifecycle-and-hardening.md)
- [Interaction Gateway specification](docs/spec-v2-interaction-gateway.md)
- [Product engineering spec v2](taskforge-complete-product-engineering-spec-v2.md)
- [Changelog](CHANGELOG.md)

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

The full CI suite must remain green on Node.js 22 and Node.js 24.

## Contributing

Issues and pull requests are welcome. Please review:

- [CONTRIBUTING.md](CONTRIBUTING.md) — local setup, architecture boundaries, PR checklist, and release process
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — community standards
- [SECURITY.md](SECURITY.md) — security model and private vulnerability reporting

For changes to the control plane, keep the core design boundary intact: model output may propose or interpret decisions, but authoritative execution state, permissions, Git behavior, verification, and repository integrity should remain deterministic.

When adding a public slash command, update the README command reference as well; CI verifies that the public command catalog stays documented.

## License

TaskForge is released under the [MIT License](LICENSE).
