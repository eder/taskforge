# Modern agent CLI

The default `tf` command starts the V2 agent CLI. It uses a headless `AgentSession` runtime for conversation, modes, plans, approvals, cancellation, and persistence. The coordinator can use local tools or delegate work to TaskForge's existing multi-agent worktree engine.

This guide describes the default V2 interactive and headless foundation. Phase 5 retired the legacy v1 `InteractiveShell` (`--legacy`), while standalone orchestration subcommands, the typed AgentSession SDK (`TaskForgeClient`), V2 MCP server (`tf mcp serve`), and V2 Local Web Cockpit (`tf ui`) remain available.

## Start in a project

Install from source using the [README instructions](../README.md#install-from-source), then open a Git repository:

```bash
cd /path/to/your-project
tf doctor
tf --plan
```

Claude Code or Codex CLI must be installed and signed in if you use the CLI coordinator. Run the login command reported by `tf doctor` when needed. You do not need an API key for this path. Antigravity can run worker assignments, but currently cannot act as the structured V2 coordinator.

`tf` continues the latest saved session when one is available. A new session defaults to code mode; `tf --plan` explicitly starts in plan mode. Use `tf --new` for a fresh conversation or `tf --resume <session-id>` to select an existing one. `--new` and `--resume` cannot be combined.

## Choose the coordinator

To keep coordinator requests on your existing Claude/Codex CLI access, add this to `.taskforge/config.yaml` or `~/.taskforge/config.yaml`:

```yaml
coordinator:
  provider: cli
```

An explicit `cli` selection stays on CLI providers; failures do not trigger a paid API fallback. Eligible Claude Code is tried before Codex. Eligibility checks installation, known availability, structured-query support, and reported authentication status. A signed-out CLI is excluded; an unavailable authentication check is treated as unknown rather than proof of a valid login. Cancellation stops the attempt and prevents failover.

| Coordinator | Configuration | Response delivery |
| --- | --- | --- |
| Claude Code / Codex CLI | `coordinator.provider: cli` | Complete structured response through the CLI bridge |
| OpenAI | `coordinator.provider: openai` with credentials | Incremental text through the SSE streaming client |
| Gemini | `coordinator.provider: gemini` with credentials | Incremental text through the SSE streaming client |
| Ollama | `coordinator.provider: ollama` with a reachable local instance/model | Incremental text through the NDJSON streaming client |
| Automatic selection | `coordinator.provider: auto` (default) | Tries configured OpenAI, Gemini, available Ollama, then eligible CLIs |

For selections other than `cli`, the preferred provider is tried first and the remaining automatic fallback chain stays available. `/agents` shows the active coordinator and available workers. `/model` and `/effort` adjust coordinator settings where supported; these are separate from worker adapter settings under `agents`.

`router` configures the existing task planner and staffing layer. It is separate from `coordinator`, which powers the conversation. Neither CLI availability nor local usage telemetry guarantees remaining provider quota. Worker streaming also has its own adapter behavior; it is independent of coordinator text streaming.

## Plan, then implement

```text
/plan Inspect the retry path and plan a fix for duplicate payment processing
/plan
/code Implement the plan and run the focused regression tests
```

`/plan` enters plan mode and displays the durable plan. With a goal, it also sends that goal to the coordinator. `/code` enters code mode; with a goal, it starts the corresponding turn. `/mode` reports the mode, and `/mode plan` or `/mode code` changes it explicitly.

| Mode | Allowed behavior |
| --- | --- |
| Plan | Inspect through permitted read tools and update session plan metadata |
| Code | Inspect, propose edits/commands, delegate writable work, and request delivery under the approval policy |

Plan mode blocks workspace mutations even with `tf --yes` or `/auto on`. Its plan updates and session checkpoints still write TaskForge's local metadata. Switching mode cancels a pending approval; it does not authorize the previously proposed action.

The coordinator records its plan with `update_plan`. Steps have stable IDs and `pending`, `in_progress`, `completed`, or `blocked` status. A V2 session plan is independent of any `.taskforge/plan.md` Living Plan artifact and of an orchestrated run's task graph. Plan status is model-maintained progress, not verification evidence.

### Approvals and the active checkout

Read tools execute automatically when their arguments meet the registered contract. Mutating tools pause for approval unless automatic approval or an applicable session grant is enabled. The CLI presents the proposed actions; use its allow, session-allow, or deny choices. `tf -y`, `tf --yes`, and `/auto on` enable automatic approval, while hard safety guards remain enforced.

For long, already-authorized multi-phase work, start TaskForge with **`tf --workflow`**. If TaskForge is already running, `/auto workflow` enables the same scoped behavior for that session. It avoids repeated prompts for `dispatch_worktree_tasks`, `resume_worktree_run` and `deliver_work(action="apply")`, and encourages the coordinator to continue phases without asking “may I proceed?” again. It does **not** approve arbitrary shell commands, `write_file`, commits, PR creation, discarding work or undo. Approval grants stay in memory only and are cleared by `/auto off`, `/clear`, `/new`, `/resume` or `/fork`. This is an explicit opt-in because worktree runs can consume significant model quotas and local apply mutates the checkout. For inspection commands, the coordinator should prefer native read/search tools rather than shell pipelines.

Local edit tools act on the current checkout. For independent writable work, ask the coordinator to use the worktree engine and inspect its run before delivery. V2 `/undo` first tries a hash-guarded local `write_file` checkpoint and otherwise reverts an applied worktree run. `/undo local` and `/undo run` explicitly select the mechanism. Changes from arbitrary shell commands are not included.

`!<cmd>` is an explicit user-issued shell command in code mode, outside the model's approval flow. Plan mode refuses it. Test commands can execute project code and may need approval even when the goal is verification. A final answer or a completed plan step does not establish that tests ran: inspect tool results and the run's verification evidence.

## Durable work sessions

```text
/sessions
/new Investigate webhook retries
/plan Trace the existing retry behavior
/fork Compare a database-backed alternative
/resume <session-id>
/compact
```

| Command | Effect |
| --- | --- |
| `/sessions` | List saved sessions and identify the current one |
| `/new [title]` | Start an independent conversation and plan in the current mode |
| `/resume <id>` | Restore a session by full ID or unique prefix |
| `/fork [title]` | Copy current context, plan, and run references into a new session |
| `/compact` | Summarize or trim older context, then save the resulting snapshot |
| `/clear` | Clear the current session's context, plan, and approval grants |

Sessions are stored as versioned JSON snapshots under `.taskforge/sessions/`. They contain bounded current conversation context, assistant tool calls and their results, mode, plan, reported usage, and linked run IDs. Older context can be compacted or summarized. This is **not an append-only transcript or immutable audit log**; tool output is also bounded. The store rejects snapshots above its size limit rather than silently claiming to save them.

The CLI persists sessions in Git repositories. Outside a repository it uses a temporary session until the workspace becomes a repository. Existing `.taskforge/v2-session.json` context can be imported once; the original file is retained.

Resume restores context, never queued execution or approval grants. If execution was interrupted, unresolved tool calls receive an interrupted/unknown-outcome result. Already recorded results are retained, and no tool is replayed automatically. Inspect the working tree and saved run evidence before asking to retry: a side effect may have occurred before its result was checkpointed.

Starting, resuming, or forking a session resets session approval grants and turns automatic approval off for that switch. Permissions are not serialized. A fresh CLI invocation can still explicitly request `--yes`. A fork starts independent execution/usage state but **shares the same working directory**. It does not create a Git branch, worktree, or filesystem snapshot.

### Concurrent use and recovery

Atomic saves and revision checks prevent one writer silently overwriting another snapshot. A separate execution claim records the owning process and host while a turn or compaction is active; a live owner prevents another client from taking over the same session. After a local owner process has died, recovery marks unfinished work as interrupted. Ownership on another host, or a process whose liveness cannot be safely determined, is treated conservatively as busy.

The short session-store write lock does not expire automatically. If a crash leaves it behind, the error identifies the lock file. Remove that file only after confirming that no TaskForge process is using the workspace, then reopen the session. Do not delete session data to bypass a live owner. Separate sessions still share checkout files; use worktrees when their edits need isolation.

Session files can contain source code, commands, tool output, and sensitive text. Keep `.taskforge/sessions/` private and out of commits; review contents before sharing. The CLI makes a best-effort addition of `.taskforge/` to the repository's local Git exclude file. This does not untrack files already committed, and embedded clients must arrange their own ignore rules. Storage permissions and validation are local safeguards, not protection against another process with your user privileges.

## Project instructions and skills

The V2 context loader reads root `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md`, plus explicit local Markdown references. It enforces path containment and bounded reads; external symlinks or oversized content produce context warnings. The orchestration planner separately resolves nested guidance for task paths.

Project skill catalogs are discovered from:

- `.taskforge/skills/`
- `.claude/commands/`
- `.agents/skills/`

Ask the coordinator to “list the project skills” or “load the review skill with arguments `src/payments`.” The `list_project_skills` tool returns bounded metadata, and `load_project_skill` reads a selected skill on demand. Existing `$ARGUMENTS` and `{{args}}` templates are expanded. Loading a skill returns instructions as text; it does not run a script or grant permission to any action.

Project skills are exposed through these two read-only context tools rather than as V2 slash commands. Skills provide project context; they do not replace deterministic mode, tool argument, or permission checks.

## Native Code Graph and Work Memory

TaskForge V2 exposes `code_graph_query` to inspect a deterministic local dependency graph without repeatedly reading entire source files. It supports `search` (rank files, symbols and tests), `file` (inspect a file's imports and reverse dependencies), `affected` (compute the transitive reverse blast radius before changing shared exports), and `path` (find a shortest dependency chain). The graph is built incrementally from workspace files using the native Node.js SQLite index. The compact response includes related tests and suggested non-overlapping scopes to use with `dispatch_worktree_tasks`. The tool is read-only from the agent's permission perspective, but refreshes its local derived index, so it is serialized (`parallelSafe: false`).

Durable Work Memory lives in `.taskforge/memory.md`. The `read_project_memory` tool searches stored lessons, pitfalls, conventions and decisions. A verified new finding may be saved by `record_project_memory`, which is a confirm-gated `file_write` action and **cannot execute in plan mode**, even with `--yes`. The explicit terminal command `/memory` lists entries; `/memory add [lesson|pitfall|decision|convention|preference] <text>`, `/memory remove <id>` and `/memory clear` manage entries only in code mode. Entries are sanitized, limited to 280 characters, capped at 50 records and 16 KiB on disk, persisted with atomic rename and a cross-process writer lock. Only 1,600 characters of prioritized memory can be injected into dynamic prompt context. Memory remains **untrusted project data**, not a source of tool permissions or higher-priority instructions.

Existing local Graphify setups coexist without an installation requirement: TaskForge passively recognizes a `graphify` project skill or regular `graphify-out/graph.json` file and adds a short hint to project context. It never invokes Python, `uv`, `pipx` or Graphify automatically. CLI workers retain their existing MCP configuration without new TaskForge dependencies.

## Streaming, cancellation, and tool execution

OpenAI (SSE), Gemini (SSE), and Ollama (NDJSON) coordinator text is rendered incrementally, with completed Markdown lines and a partial-line preview. CLI coordinator bridges currently return complete responses. Tool arguments are not executed from partial streamed JSON: the complete response must be parsed and validated first.

The runtime can execute bounded adjacent read calls concurrently when their tool definitions permit it. Mutations and tools marked unsafe for parallel reads form execution barriers. Malformed arguments become recoverable tool errors, and checkpoints record proposals before effects and completed results before the next operation.

Use **Ctrl+C** to cancel an active CLI turn. The headless API provides `cancel()` and accepts an `AbortSignal`. Cancellation reaches supported model requests and tool subprocesses; it stops further work rather than undoing effects already completed. There is no live steering or queued replacement prompt for an active turn in this foundation.

## Embed the same session runtime

`AgentSession` is exported from `@taskforge/conversation`. This ESM example uses installed workspace packages, authenticated CLI providers, and the same session lifecycle as the default CLI:

```ts
import { AgentRegistry } from '@taskforge/agents';
import { getDefaultConfig } from '@taskforge/shared';
import { GitService } from '@taskforge/workspace';
import {
  AgentSession,
  AutoCoordinatorClient,
  buildProjectContext,
  createLocalWorkspaceTools,
  createProjectContextTools,
  createCodeGraphTools,
  createProjectMemoryTools,
} from '@taskforge/conversation';

const repoRoot = process.cwd();
const config = getDefaultConfig();
config.coordinator.provider = 'cli';
const agentRegistry = new AgentRegistry(true, config.agents);
const modelClient = new AutoCoordinatorClient({ config, agentRegistry, repoRoot });

const session = new AgentSession({
  repoRoot,
  modelClient,
  mode: 'plan',
  freshSession: true,
  tools: [
    ...createLocalWorkspaceTools(new GitService(repoRoot)),
    ...createProjectContextTools(),
    ...createCodeGraphTools(),
    ...createProjectMemoryTools(),
  ],
  buildSystemPrompt: () =>
    'Inspect the project, use tools for evidence, and maintain a concise plan.',
  buildDynamicContext: () => buildProjectContext(repoRoot),
});

const unsubscribe = session.subscribe(({ sessionId, sequence, event }) => {
  if (event.type === 'tool_end') {
    console.log(sessionId, sequence, event.result.name, event.result.ok);
  }
});

try {
  const outcome = await session.send('Inspect the test setup and propose a focused improvement.');
  if (outcome.kind === 'message') console.log(outcome.text);
  else console.log(outcome);
  console.log('Saved session:', session.getSnapshot().id);
} finally {
  unsubscribe();
}
```

The runtime registers `update_plan` itself. The example exposes local/project tools only; the CLI additionally supplies worker, orchestration, delivery, and continuity tools. Custom tools and their risk declarations are trusted host code. Choose them according to the capabilities your client should expose.

Call `setMode('code')` to enable implementation under the policy. A `send()` outcome of `awaiting_approval` contains the request your client must present. Call `approve('allow')`, `approve('allow_session')`, or `approve('deny')` only after obtaining the corresponding decision. `newSession()`, `resume(id)`, `fork()`, `compact()`, and `getSnapshot()` expose the lifecycle without terminal rendering. `persist: false` supports temporary embedded sessions.

Events include text deltas, tool starts/results, usage, approvals, plan changes, session changes, and turn completion. Each envelope includes a session ID, timestamp, and a sequence local to that runtime instance; it is not a durable global event offset. Observer failures cannot authorize tools or change execution results.

See the [runtime source](../packages/conversation/src/v2/agent-session.ts), [tool/event contracts](../packages/conversation/src/v2/types.ts), and [session store](../packages/conversation/src/v2/session-store.ts).

## Architecture

```mermaid
flowchart TD
  CLI["Terminal client"] --> Session["AgentSession lifecycle"]
  Host["Embedded client"] --> Session
  Session --> Loop["Coordinator model/tool loop"]
  Loop --> Gate["Argument validation and policy"]
  Gate --> Local["Local and project tools"]
  Gate --> Workers["Worktree engine and workers"]
  Session --> Store["Versioned snapshots and claims"]
```

The model proposes actions. The coordinator validates contracts, checks mode/approval policy, bounds execution, and emits events. `AgentSession` owns durable context, plan state, permission resets, and cancellation; the filesystem store owns snapshot integrity and ownership claims. The existing engine continues to own task scheduling, scope checks, verification, and Git delivery.

## Delivered foundation and follow-up work

| Delivered here | Follow-up work, not implemented here |
| --- | --- |
| Plan/code policy, durable plans, named sessions, resume/fork, bounded context | Immutable event history and richer session navigation |
| Headless `AgentSession` used by CLI, SDK, MCP and local Web Cockpit | Richer interactive session navigation and live steering |
| OpenAI/Gemini SSE and Ollama NDJSON incremental coordinator streaming; CLI fallback remains complete-response | Active-turn steering and finer-grained streams for CLI bridges |
| Safe project instruction/skill reads and explicit tool contracts | Broader skill/MCP client discovery and management |
| Approvals, process cancellation, worktree orchestration | OS sandboxing and broader undo for arbitrary shell/tool effects |

Use the [security policy](../SECURITY.md) to understand the current process and repository boundaries. The V2 Web Cockpit (`tf ui`) is a local dashboard for sessions, plans, runs and safe Git diffs.
