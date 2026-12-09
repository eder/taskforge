# TaskForge V2 Usage Guide

TaskForge opens a V2 agent session when you run tf inside a repository. Its headless AgentSession runtime coordinates models, tools, plans, permissions, durable conversations and worker runs. No V1 slash commands are supported.

See [Modern Agent CLI](modern-agent-cli.md) for the full session contract and [V2 Platform Integrations](platform-integrations.md) for MCP, SDK and Web Cockpit.

## 1. Install and check the repository

Requirements: Node.js 22+, pnpm, Git, and at least one configured coordinator or coding-worker provider.

    pnpm install --frozen-lockfile
    pnpm build
    pnpm typecheck
    pnpm lint
    pnpm test
    node apps/cli/dist/bin.js selftest --fake

Launch the terminal app:

    tf

To start a new durable V2 session:

    tf --new

To begin safely in read-only planning mode:

    tf --plan

To resume a saved conversation:

    tf --resume ses-<id>

## 2. Work with the coordinator

The V2 prompt follows your natural language objective. The coordinator can inspect files, propose a plan, explain which packages and tests are affected, and execute changes after permissions are granted.

Example conversation:

    /plan Find the source of duplicate payment retries and define the safety tests.
    /code Implement the plan and verify idempotency.
    /sessions
    /fork Alternative approach
    /resume ses-<id>

For long Phase 1 → Phase 2 → Phase 3 tasks, launch `tf --workflow` (or enable `/auto workflow` in an existing code-mode session): the coordinator can dispatch/resume worktree runs and locally apply their results without repeated permission prompts. Direct `write_file`, shell commands, PR publication, discard and undo still require explicit approval. `/auto off` disables workflow autonomy. The scoped grant ends when the session is cleared, switched, resumed or forked; it is not serialized. This saves confirmation steps but can still consume worker quotas.

Plan mode permits repository inspection and update_plan session metadata. It blocks file writes, mutating shell commands, writable worktree delegation and delivery, even with autoapproval enabled. Code mode permits implementation only under PolicyGate controls.

Supported V2 slash commands include /help, /plan, /code, /mode, /sessions, /new, /resume, /fork, /agents, /health, /dash, /model, /effort, /cost, /runs, /recover, /auto, /undo, /compact, /clear, /memory and /exit.

The /memory command reads durable project lessons; in code mode use /memory add, /memory remove and /memory clear to manage them. Model-proposed changes to project memory use the confirm-gated record_project_memory tool.

## 3. Repository awareness

TaskForge can resolve local AGENTS.md, CLAUDE.md and GEMINI.md instructions, and list/load repository skills on demand. These are project context, not permission grants.

The native code_graph_query tool supports four actions:

- search: rank files, symbols and related tests.
- affected: identify reverse dependency blast radius before shared-interface changes.
- file: inspect imports, reexports, symbols and tests.
- path: trace a shortest import/reexport path between files.

The index is local SQLite, with bounded context, incremental refresh and workspace path checks. Local Graphify files can be discovered passively without invoking Graphify or Python.

## 4. Parallel workers and worktrees

For independent changes, the coordinator can propose nonoverlapping work scopes and dispatch isolated worktree tasks. The scheduler owns task identity, dependencies, concurrency, scope enforcement, verification, review and Git delivery. The coordinator should use the Code Graph to find affected tests and packages before delegation.

A worktree starts from a Git commit: uncommitted files in your current checkout are not silently imported into other worktrees. Check baseline health and preserve your own pending changes.

Inspect and resume orchestrated runs using the supported standalone tf subcommands:

    tf runs
    tf resume <run-id>

Run IDs are not V2 session IDs: tf --resume <session-id> resumes a conversation, while tf resume <run-id> resumes a worktree run.

## 5. Verification and delivery

Before reporting success, inspect real tool output, run focused checks and verify the final working state. A step marked complete in update_plan is not test evidence.

Recommended project checks:

    pnpm build
    pnpm typecheck
    pnpm lint
    pnpm test

Use the existing TaskForge delivery tools to inspect candidate diffs, verify checkpoints and apply or open a pull request. Do not treat generated model content as proof of integration.

The V2 `/undo` command first restores the latest local `write_file` checkpoint if its on-disk content still matches the recorded postimage. `/undo local` explicitly selects local undo; `/undo run` selects the last applied worktree run. If the file changed after TaskForge wrote it, undo refuses to overwrite those newer changes. This is a lightweight per-file checkpoint, not an OS-level snapshot or rollback of arbitrary shell commands.

## 6. Persistent sessions and recovery

Durable session snapshots are stored under .taskforge/sessions/ with bounded user and assistant messages, tool calls and results, usage, plan steps and linked run IDs. /sessions lists available sessions; /resume restores context without replaying tool calls; /fork starts an independent conversation; /compact reduces accumulated history; /clear resets the active conversation.

Session approvals are never inherited when resuming or forking. Concurrent execution of the same session is protected by ownership claims and revision checks. Sessions are not an immutable audit log and may contain sensitive source material; do not commit or publish them.

## 7. Headless integration surfaces

The same AgentSession runtime is available through the typed TypeScript SDK, MCP and local Web Cockpit:

    tf mcp serve
    tf ui --port 4310

The MCP tools include taskforge_status, taskforge_sessions, taskforge_plan, taskforge_code_graph, taskforge_memory, taskforge_runs and taskforge_ask. The ask tool defaults to read-only planning.

The Cockpit serves localhost-only SSE views for V2 sessions, plan steps, tool events, runs, token usage and safely inspected Git diffs. The SDK exposes structured send/approve/subscribe operations without requiring terminal ANSI parsing.

See [V2 Platform Integrations](platform-integrations.md) for current contracts.

## 8. Troubleshooting

If a provider is unavailable, run /health and inspect available coordinator and worker readiness. Do not claim work was performed when a model or worker did not run.

If a code change cannot be verified, preserve the evidence and report the exact failing command; do not merge simply because the plan is completed.

If a session is busy, cancel the current turn before switching to a new session or mode. A resumed session does not replay uncertain commands.

If the derived repository graph appears stale, rerun a code_graph_query search; the indexer refreshes the cache before queries. If the graph database is corrupt, rebuild the derived index only after checking that the path is the local TaskForge cache.

If Git status or diff cannot be read safely because of repository configuration, TaskForge refuses the read rather than running executable Git hooks or external diff commands.

## Further reading

- [Modern Agent CLI](modern-agent-cli.md)
- [V2 Platform Integrations](platform-integrations.md)
- [Code Graph and Work Memory specification](spec-v2-code-graph-and-work-memory.md)
