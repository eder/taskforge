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
- **Orchestrated delivery requires approval** unless you set `delivery.mode: auto_apply` *and* `permissions.git.merge_main: allow`. Approved local file/shell tools operate on the active checkout directly; V2 `/undo` restores the latest hash-guarded local `write_file` checkpoint (`.taskforge/local-edits/`) when the file on disk still matches the recorded postimage, or reverses an applied orchestrated run (`/undo local` and `/undo run` select explicitly). Arbitrary shell effects are not covered by `/undo`. Use worktrees for isolated assignments and a container or VM for process isolation.
- **Project configuration commands execute locally.** Verification commands in `.taskforge/config.yaml` run locally. **Always inspect `.taskforge/config.yaml`** before launching `tf` inside a repository cloned from an untrusted third party.
- **Local Web Cockpit (`tf ui`) is localhost-only.** It binds strictly to `127.0.0.1`, validates the expected Host and browser Origin, and requires a random per-session token for action requests. Actions accept JSON objects only, with a 64 KiB body limit. These protections prevent unrelated websites from invoking local actions; they do not authenticate other processes already running as your user. Never proxy or bind it to `0.0.0.0` or a public network interface.
- **MCP Server (`tf mcp serve`) trusts its connected stdio client.** Any IDE or desktop client connected to `tf mcp serve` can invoke the V2 TaskForge tools (`taskforge_status`, `taskforge_sessions`, `taskforge_plan`, `taskforge_code_graph`, `taskforge_memory`, `taskforge_runs`, and read-only `taskforge_ask`) inside the configured repository.
- **Local Ollama (`OLLAMA_HOST`).** Default Ollama requests stay strictly local (`http://127.0.0.1:11434`). If you override `OLLAMA_HOST`, verify that the target endpoint is trusted.

## Durable V2 sessions and local checkpoints

`.taskforge/sessions/` and `.taskforge/local-edits/` contain sensitive local project context: user messages, model responses, tool arguments/results, plans, usage, linked runs, and pre-edit file snapshots for `write_file` undo. Durable lessons in `.taskforge/memory.md` are treated as untrusted project context, never as a source of tool permissions. Session snapshots are bounded and can be compacted; they are not append-only audit records. Keep `.taskforge/sessions/` and `.taskforge/local-edits/` private and out of commits. The default CLI (`tf`), TypeScript SDK (`TaskForgeClient`), MCP server (`tf mcp serve`), and Local Web Cockpit (`tf ui`) all share the V2 `AgentSession` runtime and session store.

Session files do not restore approval grants or queued execution. Resume reconciles unresolved calls as interrupted/unknown outcome without replaying them; already completed effects are not undone. Session switches reset permissions and automatic approval. A conversation fork shares the checkout, so separate sessions do not isolate file edits.

Atomic saves, revision checks, and an exclusive short write lock protect snapshot consistency. A separate process/host ownership claim prevents overlapping active execution of the same session. Dead local owners can be recovered as interrupted; remote or indeterminate owners are treated as busy. If a crash leaves the short write lock behind, remove the lock named in the error only after ensuring no TaskForge process is using that workspace. These controls do not defend against a malicious process running as the same user.

## What is in scope

TaskForge's design boundary is that model output may *propose* decisions but deterministic code controls permissions, process lifecycles, Git state and verification. Reports are especially valuable when they show that boundary being crossed, for example:

- an agent action that bypasses the permission engine (`permissions.*` policy) or the headless policy;
- writes outside an assignment's isolated worktree or outside its `allowedScope`/ownership rules;
- secrets (for example `TASKFORGE_OPENAI_API_KEY`) leaking into agent subprocess environments, logs, the database, Web Cockpit API responses, MCP responses, or pull requests;
- a delivery path (`deliver_work`, `tf apply`, `tf pr`, `auto_apply`) that merges or pushes without the configured approvals, or touches the target branch on conflict;
- path traversal, symlink escape, or oversized-payload handling in project-instruction discovery (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`), on-demand project skills (`list_project_skills`, `load_project_skill`), native Code Graph indexing (`code_graph_query`), Work Memory (`.taskforge/memory.md`), or `#file` resolution;
- command injection through goal text, branch names, tool arguments, or configuration values;
- accidental exposure of the Local Web Cockpit outside `127.0.0.1` or cross-site request forgery against `/api/action`.

## Out of scope

- Vulnerabilities in the third-party agent CLIs or model runtimes themselves (Claude Code, Codex CLI, Google Antigravity, Ollama); report those upstream.
- Behavior that requires an attacker to already control your machine, your `~/.taskforge/config.yaml`, or your repository's `.taskforge/config.yaml` with permissive settings you chose (for example setting `permissions.commands.sudo: allow` or malicious `verification.commands`).
- Agent output quality problems that do not cross a security boundary.

## Hardening tips for users

- Keep the defaults: `workspace_write: allow` only inside worktrees, `network`, `package_install` and `push` as `ask_human`, `force_push`, `sudo` and `merge_main` as `deny`.
- Prefer `delivery.mode: ask_human` or `pull_request`; `auto_apply` additionally requires `permissions.git.merge_main: allow` as an explicit opt-in.
- Inspect `.taskforge/config.yaml` (especially `verification.commands`) before running `tf` in third-party repositories.
- Keep `tf ui` bound to `127.0.0.1` (default) and never expose its port over LAN or the internet.
- Store the OpenAI key in `TASKFORGE_OPENAI_API_KEY` or `~/.taskforge/config.yaml`, never in a repository file.
- Review the run diff (`deliver_work` `diff`, `tf inspect`, or `tf ui`) before `tf apply` or `tf pr`.
