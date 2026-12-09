# Contributing to TaskForge

Thanks for helping! Issues and pull requests are welcome. Participation in this project is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Design boundary (read this first)

> AI interprets, proposes, negotiates and reasons. Deterministic software controls authoritative state, process lifecycles, permissions, concurrency, Git state, verification and repository integrity.

Changes to the control plane must keep that boundary intact. Model output may *propose*; it must never be the authority for permissions, Git operations, verification results or task state.

## Setup

Requirements: Node.js 22+, Git, pnpm 12+ (`corepack enable`).

```bash
git clone https://github.com/eder/taskforge.git
cd taskforge
corepack enable
pnpm install
pnpm build

# Optional: link the `tf` CLI globally while developing (do not use `npm link`)
pnpm --dir apps/cli link --global
# Or run directly without linking:
pnpm tf -- --version
```

Run the same checks as CI before opening a PR:

```bash
pnpm typecheck
pnpm lint
pnpm test
```

Tests are hermetic: `tests/setup/hermetic.ts` hides installed agent CLIs and API keys and uses a throwaway `HOME`, so results do not depend on your machine. Opt-in suites that need real agents run only with `TASKFORGE_TEST_REAL_AGENTS=1` (or `TASKFORGE_TEST_CLAUDE=1`, `TASKFORGE_TEST_CODEX=1`, `TASKFORGE_TEST_AGY=1`). See `docs/pilot.md` for validating with real agents.

## Repository layout

- `apps/cli` — the `tf` CLI entry point (`bin.ts`, `cli.ts`, `setup.ts`, `selftest.ts`).
- `packages/conversation` — headless V2 `AgentSession` runtime, `CoordinatorAgent` & `PolicyGate`, interactive V2 agent CLI (`AgenticShell` + `V2TerminalUI`), versioned session store (`.taskforge/sessions/`), local edit checkpoints (`/undo local`), native Code Graph (`code_graph_query`), durable Work Memory (`.taskforge/memory.md`, `/memory`), on-demand project skills (`list_project_skills`, `load_project_skill`), Local Web Cockpit (`tf ui`), MCP Server (`tf mcp serve`), and TypeScript SDK (`TaskForgeClient`).
- `packages/agents` — coding-agent adapters (`claude`, `codex`, `agy`, `ollama`, and opt-in extended adapters).
- `packages/workspace` — Git service, isolated worktree manager, per-worktree port allocator (`WorktreePortAllocator`), and offline SQLite BM25 + dependency graph indexer (`RepositoryIndexer`).
- `packages/collaboration` — multi-agent team execution, hybrid file mix, and `PeerMailbox` + advisory file locks.
- `packages/*` — control-plane packages (`planner`, `router`, `scheduler`, `negotiation`, `verification`, `integration`, `git-workflow`, `persistence`, `telemetry`, `shared`, `core`, `execution`, `plugins`). Each has its own `src/` and `tests/`.
- `tests/` — end-to-end and scenario-matrix suites.
- `docs/` — V2 user guides (`modern-agent-cli.md`, `usage.md`, `platform-integrations.md`, `pilot.md`, `release-criteria-1.0.md`) and architecture specifications (`architecture-v2-diagnosis.md`, `spec-v2-code-graph-and-work-memory.md`).

## Pull requests

- Keep PRs focused; one logical change per PR. Always target `main` directly (avoid stacked feature PRs).
- Add or update tests with the change. Bug fixes should include a regression test.
- Use [Conventional Commits](https://www.conventionalcommits.org/) in the style already used in the history (`feat(scheduler): ...`, `fix(router): ...`, `test(...)`, `docs(...)`).
- When adding a public slash command, update `SLASH_COMMANDS` in `packages/conversation/src/slash-menu.ts` and the command table in `README.md`.
- When adding configuration, CLI subcommands, coordinator tools, or platform surfaces, update the relevant guide in `docs/` (`docs/modern-agent-cli.md`, `docs/usage.md`, `docs/platform-integrations.md`) and `SECURITY.md` if new trust boundaries are introduced.
- Add an entry under **Unreleased** in `CHANGELOG.md` for user-visible changes.
- Keep CI green on Node.js 22 and 24.

## Reporting bugs and security issues

Use the issue templates for bugs and feature requests. For vulnerabilities, follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue.

## Releasing (maintainers)

All packages share one version.

```bash
node scripts/set-version.mjs 1.0.0     # or: pnpm version:set 1.0.0
# update CHANGELOG.md (move "Unreleased" under the new version)
pnpm release:verify                     # versions, license, files, workspace deps
git commit -am "chore(release): v1.0.0"
# merge to main, then:
git tag v1.0.0 && git push origin v1.0.0
```

Pushing the tag runs `.github/workflows/release.yml`: it verifies the tag matches the package version, runs build, typecheck, lint and tests, packs every package, publishes to npm with provenance, and creates the GitHub Release. Running the workflow manually performs a dry run only.

One-time setup: the `@taskforge` npm scope must be owned by the publishing account/organization, and an automation token must be stored as the `NPM_TOKEN` repository secret.
