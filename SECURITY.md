# Security Policy

TaskForge orchestrates coding agents that read, write and execute code in your repositories, so security reports are taken seriously.

## Supported versions

TaskForge is pre-1.0. Security fixes are applied to the latest released version and to `main`.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Use GitHub's private vulnerability reporting:
<https://github.com/eder/taskforge/security/advisories/new>

Include, where possible:

- the affected version or commit;
- a description of the impact (what an attacker or a misbehaving agent can do);
- minimal steps to reproduce;
- any suggested fix.

This is a volunteer-maintained open-source project. Reports are acknowledged on a best-effort basis; please allow a reasonable time for triage and a fix before any public disclosure. Reporters who follow this process are credited in the release notes unless they prefer to remain anonymous.

## Security model and known limitations

This page is summarised for new users in the README's [Safety](README.md#safety-read-this-first) section, in `tf setup`, and in a notice shown once on first launch.

Be aware of what TaskForge does and does not enforce:

- **Agents run as your user.** There is no OS-level sandbox. An agent shares your `HOME`, so it can read files your user can read (for example `~/.ssh`, `~/.aws`, shell history). TaskForge limits *what it forwards* and *what it integrates*, not what the agent process can touch. For untrusted repositories or high-risk work, run TaskForge inside a container or VM.
- **Container mode (recommended for untrusted code).** `scripts/tf-container.sh` runs TaskForge, and therefore every agent it starts in parallel, inside one container built from the `Dockerfile`. Agents see the mounted repository and the variables you pass, not your host `HOME`. It does **not** restrict network access, and it does not protect the mounted repository: an agent can still modify the repository it works on, including `.git/hooks`, which run on your host the next time you use Git there. Review hooks (or run on a clone) when the work is untrusted. `tf doctor` reports whether you are isolated.
- **Repository boundaries and read-only execution.** Native file tools validate both lexical paths and existing symlink ancestors, including new files, and reject Git metadata access. Provider CLIs still have no OS-level sandbox. Read-only CLI executions never reset, clean, or commit the user's checkout. Detected changes to Git-backed repository state fail the assignment and remain available for inspection; pre-existing staged, unstaged, and untracked work is preserved. Writable tasks fail (and are retried or blocked) if they change files outside their `allowedScope` (`verification.enforceScope`, on by default). Writes by a provider outside its worktree are not prevented or detected.
- **Coordinator shell permissions.** Only a small validated executable/argument grammar is automatically treated as read-only, and those commands run without a shell. Shell composition, unsupported arguments, and mutating Git commands require approval. Coordinator Git inspections disable pagers, filesystem monitors, external diffs, text conversion, and configured content filters, and treat refs as data. They show submodule commit changes without entering submodule working trees. Filtered files are inspected as their physical bytes, so their status/diff may differ from a normal Git command with filters enabled.
- **V2 plan/code modes are tool boundaries.** Plan mode permits validated inspection and session plan updates while refusing workspace edits, mutating shell tools, delegated writes, and delivery. Automatic approval does not override that mode. Code mode permits actions under the tool approval policy. Session metadata still persists in plan mode; this is not a filesystem sandbox. Embedded `AgentSession` clients share these controls, but the tools and risk declarations supplied by the host are trusted code.
- **Provider permission prompts are the provider's.** Agents run non-interactively with their provider's own permission handling. TaskForge's permission policy governs requests that reach it; it cannot veto an action a provider CLI performs on its own.
- **Credentials are forwarded per provider.** Each agent receives only its own provider's variables (for example `ANTHROPIC_API_KEY` for Claude Code, `OPENAI_API_KEY` for Codex). TaskForge's own router key (`TASKFORGE_OPENAI_API_KEY`) is never forwarded, and neither is `SSH_AUTH_SOCK` unless you opt in with `agents.<id>.passEnv`.
- **Orchestrated delivery requires approval** unless you set `delivery.mode: auto_apply` *and* `permissions.git.merge_main: allow`. Approved local file/shell tools and Direct Mode edits operate on the active checkout.
- **Legacy Direct Mode edits run in your working tree (with checkpoints).** In `tf --legacy`, Direct Mode edits modify the active working tree after creating an automatic rollback checkpoint (`/checkpoints`, `/undo`). Git-backed checkpoints validate physical file bytes, symlink targets, and executable modes. If Git filters, encodings, or line-ending conversion prevent a faithful snapshot, the edit is refused before applying changes. Unsupported checkpoint types, including submodule gitlinks, are also refused. A failed restore retains its recovery ref instead of discarding evidence. V2 local tools do not have this per-edit rollback; V2 `/undo` reverses an applied orchestrated run. Use worktrees for isolated assignments and a container or VM for process isolation.
- **Project configuration hooks execute local shell commands.** `hooks.afterDirectEdit`, `hooks.onRunComplete`, and `hooks.onAttentionRequired` in `.taskforge/config.yaml` run via your local shell (`sh -lc`). **Always inspect `.taskforge/config.yaml`** before launching `tf` inside a repository cloned from an untrusted third party.
- **Local Web Cockpit (`tf ui` / `/ui`) is localhost-only.** It binds strictly to `127.0.0.1`, validates the expected Host and browser Origin, and requires a random per-session token for action requests. Actions accept JSON objects only, with a 64 KiB body limit. These protections prevent unrelated websites from invoking local actions; they do not authenticate other processes already running as your user. Never proxy or bind it to `0.0.0.0` or a public network interface.
- **MCP Server (`tf mcp serve`) trusts its connected stdio client.** Any IDE or desktop client connected to `tf mcp serve` can invoke TaskForge tools (`taskforge_run_direct`, `taskforge_council`, `taskforge_blueprint`, `taskforge_memory`, `taskforge_checkpoints`) inside the configured repository.
- **Local Daemon & Scheduled Automations (`tf daemon`, `tf schedule`) run unattended.** Commands stored in `.taskforge/schedules.json` execute periodically without interactive confirmation; keep scheduled commands read-only or scoped to trusted repositories. SQLite claims allow at most one live scheduled executor per repository/job across local daemon processes. Claims from dead processes can be recovered, so a command may be replayed after a crash; execution is not exactly-once.
- **Local Voice Input (`/voice`) and Ollama (`@ollama`).** Default backends stay strictly local (`sox` + `whisper`/`whisper-cli`, `http://127.0.0.1:11434`). If you override `TASKFORGE_VOICE_CMD` or `OLLAMA_HOST`, verify that the target command/endpoint is trusted.

## Durable V2 sessions

`.taskforge/sessions/` contains sensitive local project context: user messages, model responses, tool arguments/results, plans, usage, and linked runs. Snapshots are bounded and can be compacted; they are not append-only audit records. Keep them private and out of commits. The existing SDK/MCP and Web Cockpit are separate interfaces, not additional clients of this session runtime.

Session files do not restore approval grants or queued execution. Resume reconciles unresolved calls as interrupted/unknown outcome without replaying them; already completed effects are not undone. Session switches reset permissions and automatic approval. A conversation fork shares the checkout, so separate sessions do not isolate file edits.

Atomic saves, revision checks, and an exclusive short write lock protect snapshot consistency. A separate process/host ownership claim prevents overlapping active execution of the same session. Dead local owners can be recovered as interrupted; remote or indeterminate owners are treated as busy. If a crash leaves the short write lock behind, remove the lock named in the error only after ensuring no TaskForge process is using that workspace. These controls do not defend against a malicious process running as the same user.

## What is in scope

TaskForge's design boundary is that model output may *propose* decisions but deterministic code controls permissions, process lifecycles, Git state and verification. Reports are especially valuable when they show that boundary being crossed, for example:

- an agent action that bypasses the permission engine (`permissions.*` policy) or the headless policy;
- writes outside an assignment's isolated worktree or outside its `allowedScope`/ownership rules;
- secrets (for example `TASKFORGE_OPENAI_API_KEY`) leaking into agent subprocess environments, logs, the database, Web Cockpit API responses, MCP responses, or pull requests;
- a delivery path (`/apply`, `/pr`, `auto_apply`) that merges or pushes without the configured approvals, or touches the target branch on conflict;
- path traversal or oversized-payload handling in project-instruction discovery (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`), `/skills` loading, or `#file`/`#image` resolution;
- command injection through goal text, branch names, schedule specs, or configuration values;
- accidental exposure of the Local Web Cockpit outside `127.0.0.1` or cross-site request forgery against `/api/action`.

## Out of scope

- Vulnerabilities in the third-party agent CLIs or model runtimes themselves (Claude Code, Codex CLI, Google Antigravity, Ollama, Whisper); report those upstream.
- Behavior that requires an attacker to already control your machine, your `~/.taskforge/config.yaml`, or your repository's `.taskforge/config.yaml` with permissive settings you chose (for example setting `permissions.commands.sudo: allow` or malicious `hooks.*` commands).
- Agent output quality problems that do not cross a security boundary.

## Hardening tips for users

- Keep the defaults: `workspace_write: allow` only inside worktrees, `network`, `package_install` and `push` as `ask_human`, `force_push`, `sudo` and `merge_main` as `deny`.
- Prefer `delivery.mode: ask_human` or `pull_request`; `auto_apply` additionally requires `permissions.git.merge_main: allow` as an explicit opt-in.
- Inspect `.taskforge/config.yaml` (especially `hooks.*` and `verification.commands`) and `.taskforge/schedules.json` before running `tf` in third-party repositories.
- Keep `tf ui` bound to `127.0.0.1` (default) and never expose its port over LAN or the internet.
- Store the OpenAI key in `TASKFORGE_OPENAI_API_KEY` or `~/.taskforge/config.yaml`, never in a repository file.
- Review `/diff` (or `tf ui`) before `/apply` or `/pr`.
