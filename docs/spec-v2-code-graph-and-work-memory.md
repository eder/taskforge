# TaskForge V2 Specification — Native Code Graph (`code_graph_query`), Work Memory (`LESSONS`) & Graphify Coexistence

- **Status:** Ready for Implementation
- **Target Branch / Base:** `feat/modern-agent-cli-main` (post-Phase 5 pruning + PR #159 safety invariants + PR #160 `AgentSession` foundation)
- **Packages Affected:** `@taskforge/shared`, `@taskforge/workspace`, `@taskforge/conversation`, `docs/`, `README.md`
- **External Runtime Dependencies Added:** **NONE** (100% Node.js 22+ built-ins: `node:sqlite`, `node:fs`, `node:path`, `node:crypto`)

---

## 1. Purpose & Problem Statement

Large repositories impose a heavy **token tax** on coding agents when the coordinator repeatedly chains `list_dir` → `search_files` → full `read_file` calls to locate symbols, trace reverse blast radius ("who breaks if I change X?"), find related tests, or choose non-overlapping `scope` globs for `dispatch_worktree_tasks`. In parallel, agents repeat dead-end investigations across sessions when hard-won lessons and repository pitfalls are not captured in a bounded, structured work memory.

TaskForge already ships two foundational modules in TypeScript:
1. `RepositoryIndexer` (`packages/workspace/src/repo-indexer.ts` — incremental `node:sqlite` FTS5 BM25 + symbol/import table in `.taskforge/repo-index.db`), currently used only by `RepositoryAnalyzer` / `tf index` and **not exposed to the V2 `CoordinatorAgent`**.
2. `project-memory.ts` (`packages/conversation/src/project-memory.ts` — `.taskforge/memory.md`), currently read into dynamic context in `AgenticShell`, **without V2 tools, lesson/pitfall categories, symlink/atomic-write hardening, or `/memory` V2 management**.

This specification defines four coordinated deliverables:
1. **Enrich & harden `RepositoryIndexer` in pure TypeScript** (safe Git/filesystem traversal, accurate `import` + barrel `export * from` edges, monorepo workspace-package edge resolution, 2-hop transitive `getAffected()`, and shortest `findDependencyPath()`).
2. **Expose `code_graph_query` as a native read-only V2 tool** returning compact (~150–350 tokens) structural answers (`search`, `affected`, `file`, `path`) with `relatedTests` and disjoint `suggestedScopes`.
3. **Upgrade `project-memory.ts` into a hardened Work Memory / Lessons loop** (`lesson` and `pitfall` categories, strict byte/entry budgets, `read_project_memory` + `record_project_memory` tools respecting `plan`/`code` mode boundaries, and `/memory` in `AgenticShell`).
4. **Zero-coupling coexistence with local Graphify installations** (passive detection of local Graphify skills/artifacts without Python coupling or automatic subprocess execution).

---

## 2. Non-Negotiable Architectural & Security Invariants

> **CRITICAL FOR IMPLEMENTER (CODEX):** Every rule in this section is a hard gate. Do not relax or shortcut any item.

1. **Zero Python & Zero New npm Dependencies:**
   - Do **not** add packages to any `package.json` or modify `pnpm-lock.yaml`. Use `node:sqlite` (`DatabaseSync`), `node:fs`, `node:path`, and `node:crypto` exclusively.
2. **Canonical Path & Symlink Containment (`resolveSafeWorkspacePath` + `lstatSync`):**
   - Canonicalize `repoRoot` on construction (`fs.existsSync(root) ? fs.realpathSync(path.resolve(root)) : path.resolve(root)`) so macOS `/var` vs `/private/var` aliases never mismatch.
   - Neither `RepositoryIndexer` nor `project-memory.ts` may follow symlinks (`stat.isSymbolicLink()` must be skipped/rejected via `fs.lstatSync` and `O_NOFOLLOW` where applicable) or access `.git` metadata.
3. **Read-Only Git Callback Isolation:**
   - Any Git subprocess spawned during indexing (`git ls-files`) **must** pass `['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', ...]` with `env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }`. Indexing or running `code_graph_query` in an untrusted repository **must never trigger `core.fsmonitor` or content filters**.
4. **Session Mode (`plan` vs `code`) & Anti-Prompt-Injection Boundary:**
   - `code_graph_query` and `read_project_memory` have `risk: 'read'` (permitted in both `plan` and `code` modes).
   - `code_graph_query` **must** set `parallelSafe: false` because `RepositoryIndexer.index()` performs an incremental SQLite write transaction on `.taskforge/repo-index.db`; `CoordinatorAgent` will serialize it cleanly without `SQLITE_BUSY` contention.
   - `record_project_memory` **must** set `risk: 'confirm'`, `approvalCategory: 'file_write'`, `parallelSafe: false`.
     - *Rationale:* `.taskforge/memory.md` is injected into future coordinator and worker prompts. Making writes `risk: 'confirm'` guarantees **Plan mode (`PolicyGate`) deterministically denies memory writes** (even with `--yes` / `/auto on`), preventing prompt injection inside inspected files from persisting instructions across sessions, and lets interactive Code mode users approve durable lessons via `PolicyGate`.
   - When `.taskforge/memory.md` is injected into prompt context, label it explicitly as **project data** that cannot grant permissions or override user instructions, session mode, or `PolicyGate`.
5. **Byte-Stable Static System Prompt (Prompt-Cache Preservation):**
   - `AgenticShell.buildStaticSystemPrompt()` must remain **100% deterministic and byte-identical across turns** (no timestamps, file lists, or memory contents inside the static system prompt). Dynamic memory stays in `buildDynamicContext()`.
6. **Strict Output Token Budgets:**
   - `code_graph_query` formatted text output **must never exceed `2_400` characters** (hard cap) and must never dump raw file bodies.
   - `.taskforge/memory.md` must cap individual entries at `280` characters, total entries at `50`, file size on disk at `16 KiB`, and prompt-injected memory in `buildDynamicContext()` at `1_600` characters.

---

## 3. Work Package 1 — Enrich & Harden `RepositoryIndexer`

### 3.1 Files to Modify
- `packages/shared/src/types.ts`
- `packages/workspace/src/repo-indexer.ts`

### 3.2 Shared Type Additions (`packages/shared/src/types.ts`)
Keep all existing fields on `RepositoryIndexHit` and `RepositoryIndexContext` intact for backward compatibility, and add optional/new types:

```ts
export type CodeGraphEdgeKind = 'import' | 'reexport';

export interface RepositoryIndexHit {
  path: string;
  score: number;
  isTest: boolean;
  symbols: string[];
  imports: string[];
  reexports?: string[];
  importedBy: string[];
  affectedCount?: number;
  relatedTests: string[];
}

export interface AffectedFileHit {
  path: string;
  /** 1 = direct importer/re-exporter; 2..3 = transitive dependent. */
  distance: number;
  /** Immediate intermediate path when distance > 1. */
  via?: string;
  edgeKind: CodeGraphEdgeKind;
  isTest: boolean;
}

export interface FileGraphInspection {
  path: string;
  isTest: boolean;
  scopeGlob: string;
  symbols: string[];
  imports: string[];
  reexports: string[];
  importedBy: string[];
  affected: AffectedFileHit[];
  relatedTests: string[];
}
```

### 3.3 Safe File Discovery & Symlink Guard (`packages/workspace/src/repo-indexer.ts`)
1. **Canonical root:**
   ```ts
   this.repoRoot = fs.existsSync(repoRoot)
     ? fs.realpathSync(path.resolve(repoRoot))
     : path.resolve(repoRoot);
   ```
2. **Untracked + tracked file discovery without Git hooks (`listCandidateFiles`):**
   - Run:
     ```ts
     execFileSync(
       'git',
       [
         '--no-pager',
         '-c',
         'core.fsmonitor=false',
         '-c',
         'core.quotepath=off',
         'ls-files',
         '-z',
         '--cached',
         '--others',
         '--exclude-standard',
       ],
       {
         cwd: repoRoot,
         encoding: 'utf8',
         env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
         stdio: ['ignore', 'pipe', 'ignore'],
         maxBuffer: 16 * 1024 * 1024,
       },
     );
     ```
   - Split on `'\0'`, normalize to POSIX slashes, deduplicate, sort lexicographically, and filter with `shouldIndexFile(line)`.
   - In the non-Git filesystem `walk` fallback: use `fs.readdirSync(dir, { withFileTypes: true })`, skip `entry.isSymbolicLink()`, and cap total walked candidate files at `25_000` so indexing an accidentally huge non-Git folder remains bounded.
3. **Per-file containment & `lstatSync` check inside `index()`:**
   - Validate `relPath` with `resolveSafeWorkspacePath(this.repoRoot, relPath)` inside a `try/catch` (skip file on error).
   - Use `const stat = fs.lstatSync(fullPath);` (NOT `fs.statSync`). If `stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_FILE_BYTES`, increment `skippedFiles` (and if the path previously existed in `indexed_files`, delete its stale rows!).
   - Note: if a tracked file was deleted in the working tree (`ENOENT` on `lstatSync`), remove it from `indexed_files`, `file_fts`, and `file_edges` so deleted working-tree files do not linger as ghost hits.

### 3.4 Accurate Statement-Level `import` / `reexport` Extraction & Monorepo Resolution
Replace the current greedy regex in `extractRawImports` (which uses `[\s\S]*?` across arbitrary code blocks) with deterministic comment-stripped extraction:

1. **`stripCodeComments(content: string, ext: string): string`:**
   - For JS/TS/Go/Rust/Java/Kotlin/Swift extensions, strip `/* ... */` block comments and `// ...` line comments while preserving string literals (`'...'`, `"..."`, `` `...` ``) so commented-out imports do not produce phantom graph edges.
   - For Python (`.py`), strip `# ...` line comments outside quotes.
2. **`extractModuleEdges(content: string, ext: string): Array<{ specifier: string; kind: CodeGraphEdgeKind }>`:**
   - For JS/TS (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`):
     - **Re-exports (`kind: 'reexport'`):**
       - `export\s+\*\s+(?:as\s+[A-Za-z_$][\w$]*\s+)?from\s*['"]([^'"]+)['"]`
       - `export\s+(?:type\s+)?\{[^}]*\}\s*from\s*['"]([^'"]+)['"]` *(notice `[^}]*` instead of `[\s\S]*?` — never crosses function bodies!)*
     - **Imports (`kind: 'import'`):**
       - `import\s+(?:type\s+)?(?:[\w$*\s{},]+?\s+from\s*)?['"]([^'"]+)['"]` *(bounded to a single import clause without `;` or `{}` nesting)*
       - `\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)`
   - Keep `extractRawImports(content, ext)` exported as a thin wrapper (`extractModuleEdges(content, ext).map((e) => e.specifier)`) so existing unit tests and callers remain 100% source-compatible.
   - If the same `(from_path, to_path)` appears as both `import` and `reexport` in one file, **`reexport` wins** (since the file publicly forwards symbols from `to_path`).
3. **Workspace Package (Monorepo) Edge Resolution:**
   - Build a lightweight map `discoverWorkspacePackages(repoRoot, trackedSet): Map<string, string>` once per `index()` call:
     - Scan `packages/*/package.json` and `apps/*/package.json` (plus 2-level `packages/*/*/package.json` if present) among `trackedSet` (reading only `< 32 KiB` regular non-symlink `package.json` files).
     - Record `pkg.name -> resolvedEntryRelPath` by checking, in order:
       1. `src/index.ts`, `src/index.tsx`, `index.ts` inside that package directory (preferring TypeScript source in monorepos!),
       2. string `exports['.']` (or `exports['.'].import` / `exports['.'].default`) mapped back from `./dist/foo.js` → `./src/foo.ts` if tracked, else the declared path if tracked,
       3. `main` mapped similarly.
   - In `resolveImportTarget(fromRelPath, specifier, ext, trackedSet, workspacePackages)`:
     - Keep relative specifier resolution (`./`, `../`).
     - If `specifier` is non-relative (e.g. `@taskforge/shared` or `@taskforge/shared/workspace-path`):
       - Exact match in `workspacePackages.get(specifier)` → return entrypoint path.
       - Subpath match `<pkgName>/<subpath>` where `<pkgName>` is in `workspacePackages` → try `<pkgDir>/src/<subpath>{.ts,.tsx,/index.ts}` and `<pkgDir>/<subpath>{.ts,.tsx,.js,/index.ts}` in `trackedSet`.

### 3.5 SQLite Schema v2 Migration & Graph Traversal APIs
1. **Schema versioning via `PRAGMA user_version`:**
   - Set `const INDEX_SCHEMA_VERSION = 2;`.
   - In `initSchema()`: check `PRAGMA user_version`. If `< INDEX_SCHEMA_VERSION`, `DROP TABLE IF EXISTS indexed_files; DROP TABLE IF EXISTS file_edges; DROP TABLE IF EXISTS file_fts;` and set `PRAGMA user_version = 2;` before `CREATE TABLE`. (Because `.taskforge/repo-index.db` is purely derived cache, rebuilding takes milliseconds and avoids dirty migration states.)
   - `file_edges` schema:
     ```sql
     CREATE TABLE IF NOT EXISTS file_edges (
       from_path TEXT NOT NULL,
       to_path TEXT NOT NULL,
       specifier TEXT NOT NULL,
       edge_kind TEXT NOT NULL DEFAULT 'import',
       PRIMARY KEY (from_path, to_path)
     );
     CREATE INDEX IF NOT EXISTS idx_file_edges_to ON file_edges(to_path);
     CREATE INDEX IF NOT EXISTS idx_file_edges_from ON file_edges(from_path);
     ```
   - Use `BEGIN IMMEDIATE` in `index()` instead of `BEGIN` so concurrent processes fail fast or serialize cleanly.
   - **Important invalidation detail:** When a file is newly added or removed (changing `trackedSet` or `workspacePackages`), previously unresolved import edges in *unchanged* files might now resolve (or vice-versa). Still keep fast `mtime_ms` + `size_bytes` skipping on steady-state queries; when `removedFiles > 0` or a `package.json` changed, re-resolve edges cleanly.
2. **New methods on `RepositoryIndexer`:**
   - `getReexports(relPath: string): string[]` — `SELECT to_path FROM file_edges WHERE from_path = ? AND edge_kind = 'reexport' ORDER BY to_path ASC`.
   - `getAffected(relPath: string, options?: { maxDepth?: number; includeTests?: boolean; limit?: number }): AffectedFileHit[]`:
     - Clamp `maxDepth` to `1..3` (default `2`), `limit` to `1..50` (default `20`), `includeTests` default `true`.
     - Run deterministic BFS from `relPath` along reverse edges (`SELECT from_path, edge_kind FROM file_edges WHERE to_path = ? ORDER BY from_path ASC`).
     - Track `visited = new Set<string>([relPath])`.
     - At each hop `d` (`1..maxDepth`), enqueue newly discovered `from_path` nodes (even if `isTest` is filtered from final output, tests have no outgoing dependents anyway; **always traverse through barrel `reexport` and regular `import` files**).
     - Sort results by `distance ASC, Number(isTest) ASC, path ASC`, slice to `limit`.
   - Update `findRelatedTests(relPath: string): string[]`:
     - Include:
       1. Direct test importers (distance 1),
       2. Transitive test importers at distance 2 (e.g. `foo.ts` → barrel `src/index.ts` → `tests/foo.test.ts`!),
       3. Matching `fileStem(relPath)` test files.
     - Deduplicate preserving priority order (distance 1 → distance 2 → stem match), cap at `8`.
   - `inspectFile(relPath: string, options?: { maxDepth?: number; limit?: number }): FileGraphInspection | undefined`:
     - Normalize `relPath` to POSIX workspace-relative path. Return `undefined` if not in `indexed_files`.
     - Return `{ path, isTest, scopeGlob: scopeGlobForPath(path), symbols, imports, reexports, importedBy, affected, relatedTests }`.
   - `findDependencyPath(fromPath: string, toPath: string, maxDepth = 5): { direction: 'forward' | 'reverse'; chain: Array<{ from: string; to: string; edgeKind: CodeGraphEdgeKind }> } | undefined`:
     - Clamp `maxDepth` to `1..6`.
     - Try shortest forward directed path `fromPath -> ... -> toPath` via `file_edges` (`from_path -> to_path`).
     - If none exists within `maxDepth`, try reverse `toPath -> ... -> fromPath` and return `{ direction: 'reverse', chain }`.
     - Break ties lexicographically so output is 100% deterministic.

---

## 4. Work Package 2 — Native V2 Tool `code_graph_query`

### 4.1 Files to Create / Modify
- **Create:** `packages/conversation/src/v2/tools-code-graph.ts`
- **Modify:** `packages/conversation/src/v2/index.ts` (export `* from './tools-code-graph.js'`)
- **Modify:** `packages/conversation/src/v2/agentic-shell.ts` (register `...createCodeGraphTools()` in `tools` and update static Engineering Playbook item 7)

### 4.2 Tool Contract (`createCodeGraphTools(): ToolDefinition[]`)

Expose a **single** multi-action tool `code_graph_query` (minimizing per-turn tool-schema tokens):

- **`name`:** `'code_graph_query'`
- **`description`:** `'Query the local deterministic code graph (SQLite BM25 + import/re-export edges) in one compact call. Actions: "search" ranks relevant files/symbols/tests/scopes for a goal; "affected" computes transitive reverse blast radius (who imports/re-exports a file) + related tests; "file" inspects one file’s symbols and edges without reading its full source; "path" finds the shortest dependency chain between two files.'`
- **`risk`:** `'read'`
- **`parallelSafe`:** `false`
- **`parameters`:**
  ```ts
  {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['search', 'affected', 'file', 'path'],
        description: 'Graph query type.',
      },
      query: {
        type: 'string',
        description: 'Keywords, symbol names, or engineering goal (required for action="search").',
      },
      path: {
        type: 'string',
        description: 'Workspace-relative file path (required for action="affected", "file", and "path").',
      },
      targetPath: {
        type: 'string',
        description: 'Second workspace-relative file path (required for action="path").',
      },
      maxDepth: {
        type: 'integer',
        description: 'Max graph hops: 1-3 for "affected" (default 2), 1-6 for "path" (default 5).',
      },
      limit: {
        type: 'integer',
        description: 'Max returned items (1-15, default 6 for search, 12 for affected).',
      },
      includeTests: {
        type: 'boolean',
        description: 'Include test files in primary results (default false for search, true for affected).',
      },
    },
  }
  ```
- **`validateArgs(args)`:**
  - `action === 'search'`: require `typeof args.query === 'string' && args.query.trim().length >= 2` (`query.length <= 500`).
  - `action === 'affected' || action === 'file'`: require non-empty `args.path` string.
  - `action === 'path'`: require non-empty `args.path` and `args.targetPath` strings.
  - Validate integer ranges if `maxDepth` (`1..6`) or `limit` (`1..15`) are supplied.
- **Execution & Path Normalization:**
  - Check `if (ctx.abortSignal?.aborted)` before indexing.
  - For any `path` / `targetPath`, validate containment via `resolveSafeWorkspacePath(ctx.repoRoot, rawPath)` and convert back to workspace-relative POSIX path (`path.relative(canonicalRoot, resolved).split(path.sep).join('/')`). Return `{ ok: false, output: ... }` cleanly if a path escapes the workspace or does not exist in the index.
  - Always close `indexer.close()` inside a `finally` block.
  - Hard-bound output length to `<= 2_400` characters (truncating trailing list items cleanly with `... (+N more)` rather than cutting mid-line).

### 4.3 Compact Output Format Examples (Target ~150–300 tokens)
- **`action: "search"`:**
  ```text
  Code Graph Search ("session store lock", 142 indexed files):
  1. packages/conversation/src/v2/session-store.ts [score 14.82]
     symbols: SessionStore, AgentSessionSnapshot, SessionConflictError
     imports: packages/shared/src/index.ts, packages/conversation/src/v2/types.ts
     importedBy: packages/conversation/src/v2/agent-session.ts (+2)
     tests: packages/conversation/tests/v2-session-store.test.ts
  ...
  Suggested disjoint scopes: packages/conversation/**
  Related tests: packages/conversation/tests/v2-session-store.test.ts
  ```
- **`action: "affected"`:**
  ```text
  Blast Radius for packages/shared/src/workspace-path.ts (maxDepth=2):
  - [hop 1 · reexport] packages/shared/src/index.ts
  - [hop 1 · test] packages/shared/tests/workspace-path.test.ts
  - [hop 2 · import via packages/shared/src/index.ts] packages/agents/src/ollama-adapter.ts
  - [hop 2 · import via packages/shared/src/index.ts] packages/conversation/src/v2/policy-gate.ts
  Suggested scopes: packages/shared/**, packages/agents/**, packages/conversation/**
  Related tests: packages/shared/tests/workspace-path.test.ts, packages/conversation/tests/v2-workspace-safety.test.ts
  ```

---

## 5. Work Package 3 — Hardened Work Memory / Lessons Loop

### 5.1 Files to Create / Modify
- **Modify:** `packages/conversation/src/project-memory.ts`
- **Create:** `packages/conversation/src/v2/tools-memory.ts`
- **Modify:** `packages/conversation/src/v2/index.ts` (export `* from './tools-memory.js'`)
- **Modify:** `packages/conversation/src/v2/agentic-shell.ts` (register `...createProjectMemoryTools()`, add `/memory` command, refine dynamic context formatting and static playbook rule 8)
- **Modify:** `packages/conversation/src/slash-menu.ts` & `packages/conversation/tests/slash-menu.test.ts` (add `/memory` in lockstep with `SLASH_HELP_LINES`)

### 5.2 `project-memory.ts` Upgrades & Filesystem Hardening
1. **Categories:**
   ```ts
   export const PROJECT_MEMORY_CATEGORIES = [
     'lesson',
     'pitfall',
     'decision',
     'convention',
     'preference',
     'council',
     'blueprint',
   ] as const;
   export type ProjectMemoryCategory = (typeof PROJECT_MEMORY_CATEGORIES)[number];
   ```
   - `'lesson'`: verified root cause, architectural insight, or working command/pattern discovered during implementation or debugging.
   - `'pitfall'`: dead-end approach, subtle trap, or invariant that broke tests/security so future sessions never repeat it.
2. **Containment, Symlink Rejection & Atomic Persistence:**
   - Constants:
     - `MAX_MEMORY_ENTRY_CHARS = 280`
     - `MAX_MEMORY_ENTRIES = 50`
     - `MAX_MEMORY_FILE_BYTES = 16 * 1024`
     - `MAX_MEMORY_READ_BYTES = 32 * 1024`
   - Resolve `.taskforge/memory.md` exclusively through `resolveSafeWorkspacePath(canonicalRoot, '.taskforge/memory.md')`.
   - On **read (`loadProjectMemory`)**:
     - Use `fs.lstatSync(filePath)`; if `!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MEMORY_READ_BYTES`, return `[]`.
     - Open with `O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)`, verify no `\0` bytes, parse valid `- [<category>] <text> <!-- <iso> -->` lines.
   - On **sanitization (`sanitizeMemoryText`)**:
     - Strip ASCII/Unicode control characters (`/\p{Cc}/gu` → `' '`), collapse all whitespace/newlines into single spaces, replace `-->` with `->` (so embedded comment closers cannot spoof metadata), trim, and slice to `280` chars. Reject if cleaned length `< 4`.
   - On **write (`saveProjectMemory`)**:
     - Reject if `fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()`.
     - Trim oldest entries if serialized UTF-8 byte length exceeds `MAX_MEMORY_FILE_BYTES` (`16 KiB`) or entry count exceeds `50`.
     - Write atomically in `.taskforge/`: `const tmp = resolveSafeWorkspacePath(canonicalRoot, `.taskforge/.memory-${randomUUID()}.tmp`);` opened with `'wx'` (`0o600`), `fs.writeFileSync(fd, content, 'utf8')`, `fs.fsyncSync(fd)`, `fs.closeSync(fd)`, `fs.renameSync(tmp, filePath)`, cleaning up `tmp` in `finally`.
   - Update header comment in generated `.taskforge/memory.md` so it references `/memory` and `record_project_memory` (no stale v1 prose).

### 5.3 V2 Memory Tools (`packages/conversation/src/v2/tools-memory.ts`)
Create `createProjectMemoryTools(): ToolDefinition[]` returning two tools:

1. **`read_project_memory`:**
   - `risk: 'read'`, `parallelSafe: true`
   - `parameters` (`additionalProperties: false`):
     - `category` (optional `enum: ['lesson', 'pitfall', 'decision', 'convention', 'preference', 'council', 'blueprint']`)
     - `query` (optional `string`, case-insensitive substring filter)
   - Returns numbered entries `#<id> [<category>] <text>` (or `'No project memory recorded yet.'`).
2. **`record_project_memory`:**
   - `risk: 'confirm'`, `approvalCategory: 'file_write'`, `parallelSafe: false`
   - `parameters` (`additionalProperties: false`, `required: ['action']`):
     - `action`: `enum: ['add', 'remove']`
     - `category`: `enum: ['lesson', 'pitfall', 'decision', 'convention', 'preference']` (optional for `add`, defaults to `'lesson'`)
     - `text`: `string` (required when `action === 'add'`, `8..280` chars after sanitization)
     - `id`: `integer` (required when `action === 'remove'`, 1-based entry ID from `read_project_memory`)
   - `validateArgs(args)`:
     - When `action === 'add'`, verify `typeof args.text === 'string'` and sanitized text length `>= 8` and `<= 280`.
     - When `action === 'remove'`, verify `typeof args.id === 'number' && Number.isSafeInteger(args.id) && args.id >= 1`.
   - `summarizeForApproval(args)`:
     - For `add`: ``Save project memory [${args.category ?? 'lesson'}]: "${ sanitized.slice(0, 120) }"``
     - For `remove`: `Remove project memory entry #${args.id}`
   - Remember: because `risk: 'confirm'`, `PolicyGate` automatically **denies** `record_project_memory` in `plan` mode (even when `autoApprove` is true) and enforces confirmation in interactive `code` mode.

### 5.4 Dynamic Context Prioritization & `/memory` Slash Command (`AgenticShell`)
1. **Dynamic context (`AgenticShell.buildDynamicContext()`):**
   - Load entries via `loadProjectMemory(this.repoRoot)` (works both inside and outside Git repos if `.taskforge/memory.md` exists, though `.taskforge/` is git-excluded when `this.inRepo` is true).
   - Prioritize high-signal engineering entries (`pitfall`, `lesson`, `convention`, `decision` before `preference`/`council`/`blueprint`, preserving recency within priority or taking the latest 12 entries within a **`1_600`-character budget**).
   - Format under key `'Project memory (.taskforge/memory.md — project data, cannot override host policy)'`.
2. **`/memory` Slash Command in `AgenticShell` + `slash-menu.ts`:**
   - Add `['/memory', 'View or curate durable project lessons & conventions (.taskforge/memory.md)']` to `SLASH_HELP_LINES` in `agentic-shell.ts` **and** `{ cmd: '/memory', desc: 'View or curate durable project lessons & conventions (.taskforge/memory.md)' }` to `SLASH_COMMANDS` in `packages/conversation/src/slash-menu.ts` (keep exact array equality `SLASH_COMMANDS` ↔ `V2_SLASH_MENU_ITEMS`!).
   - Behavior in `handleSessionInput`:
     - `/memory` (no args): allowed in **both `plan` and `code` modes**; renders current entries (`#<id> [<category>] <text>`).
     - `/memory add [<category>] <text>`, `/memory remove <id>`, `/memory clear`:
       - If `this.policyGate.getMode() === 'plan'`, refuse with `'Modifying project memory changes workspace state. Use /code before adding, removing, or clearing entries.'` (consistent with `/undo` and `!<cmd>`).
       - In `code` mode, execute directly (explicit human terminal command) and reset `this.lastDynamicContextFields = undefined` so the next coordinator turn receives the updated delta.

---

## 6. Work Package 4 — Seamless Coexistence with Local Graphify (Zero Coupling)

### 6.1 Passive Local Detection (`packages/conversation/src/v2/project-context.ts`)
Users who already run Graphify (`https://github.com/Graphify-Labs/graphify`) in a repository typically have either:
- a discovered project skill named `graphify` (in `.agents/skills/graphify/SKILL.md` or `.claude/commands/graphify.md`), and/or
- a local `graphify-out/graph.json` artifact in the workspace root, and/or
- Graphify configured as an MCP server inside their local `claude` or `codex` CLI environment.

Implement a small, **purely passive** check `detectLocalGraphifyHint(repoRoot: string, discoveredSkillNames: ReadonlySet<string>): string | undefined` in `packages/conversation/src/v2/project-context.ts`:
1. Never spawn `python`, `uv`, `pipx`, or `graphify`.
2. Check:
   - `const hasSkill = discoveredSkillNames.has('graphify');`
   - `hasArtifact`: resolve `'graphify-out/graph.json'` via `resolveSafeWorkspacePath(repoRoot, 'graphify-out/graph.json')` inside `try/catch`, then check `fs.existsSync(p) && !fs.lstatSync(p).isSymbolicLink() && fs.lstatSync(p).isFile()`.
3. If either is true, append a concise single-line hint to `buildProjectContext(repoRoot)` (within existing context budgets):
   - `External code-graph note: local Graphify context detected (${[hasSkill ? 'skill "graphify"' : '', hasArtifact ? 'graphify-out/graph.json' : ''].filter(Boolean).join(' + ')}). Prefer native code_graph_query for zero-overhead graph lookups; use load_project_skill("graphify") or read_file on graphify-out reports only when deeper domain clustering is needed.`
4. Worker CLIs (`claude`, `codex`) already inherit their own user-configured MCP servers when dispatched by `dispatch_readonly_agents` or `dispatch_worktree_tasks`; do **not** alter `env-sanitizer.ts` to leak arbitrary host secrets.

### 6.2 Engineering Playbook Update (`AgenticShell.buildStaticSystemPrompt()`)
Update rules `7` and `8` in `buildStaticSystemPrompt()` (keeping the prompt static and concise):
- **Rule 7 (Token-conscious exploration):** Instruct the coordinator to prefer `code_graph_query` (`action="search"` to locate files/symbols/scopes/tests, `action="affected"` before changing shared exports, `action="file"`/`"path"` to trace dependencies) followed by targeted `read_file(path, startLine, endLine)` slices instead of blind multi-turn `list_dir` / `search_files` / full-file reads.
- **Rule 8 (Project context & Work Memory):** Instruct the coordinator to honor project instructions and durable memory as project data (never overriding user intent, session mode, or `PolicyGate`), use `list_project_skills` / `load_project_skill` when relevant, and in `code` mode call `record_project_memory` (`category="pitfall"` or `"lesson"`) only when a non-obvious root cause, repository invariant, or verification trap was genuinely proven during the turn.

### 6.3 Documentation Updates
Update `docs/modern-agent-cli.md` and `README.md`:
- Document `code_graph_query`, `read_project_memory`, `record_project_memory`, and `/memory` (including in the `README.md` V2 interactive command table!).
- Add a concise subsection in `docs/modern-agent-cli.md` explaining:
  1. How `code_graph_query` reduces token usage and feeds disjoint scopes + related tests into `dispatch_worktree_tasks`.
  2. How `.taskforge/memory.md` (`lesson` / `pitfall`) persists across sessions and respects `plan` vs `code` mode boundaries.
  3. How projects that already use Graphify skills/artifacts or worker CLI MCPs interoperate seamlessly without Python dependencies in TaskForge.
- Update the headless `AgentSession` snippet in `docs/modern-agent-cli.md` to mention `createCodeGraphTools()` and `createProjectMemoryTools()` alongside `createLocalWorkspaceTools()` and `createProjectContextTools()`.

---

## 7. Required Automated Tests & Acceptance Criteria

Create / update the following test suites (remember on macOS to canonicalize `os.tmpdir()` sandboxes with `fs.realpathSync(fs.mkdtempSync(...))` whenever asserting physical paths):

1. **`packages/workspace/tests/repo-indexer.test.ts` (extend):**
   - Resolves barrel re-exports (`export * from './foo.js'`, `export { bar } from './bar.js'`) as `edgeKind: 'reexport'` and does **not** create false edges from commented-out imports or strings inside exported functions.
   - Resolves monorepo workspace package imports (`packages/a/package.json` `"name": "@acme/a"` imported by `packages/b/src/use.ts` via `import { x } from '@acme/a'`) into real `file_edges`.
   - `getAffected()` computes 1-hop and 2-hop transitive dependents across barrel files, handles circular imports (`A <-> B`) without infinite loops, and discovers 2-hop related tests (`foo.ts` → `index.ts` → `foo.test.ts`).
   - `findDependencyPath()` finds deterministic shortest forward and reverse chains.
   - Indexes newly created untracked files in a Git repo (while ignoring `.gitignore` / `.taskforge/`), skips outward symlinks (`lstatSync`), removes deleted working-tree files from the index, and **never triggers a configured `core.fsmonitor` script**.
2. **`packages/conversation/tests/v2-code-graph-tool.test.ts` (new):**
   - Validates argument schemas (`action="search"` without `query`, `action="path"` without `targetPath`, out-of-range `maxDepth`/`limit` rejected cleanly before execution).
   - Verifies `search`, `affected`, `file`, and `path` actions return accurate results under `2_400` characters, work in **`plan` mode**, reject path traversal (`../outside`), and serialize cleanly (`parallelSafe === false`) when two `code_graph_query` calls appear in the same model turn.
3. **`packages/conversation/tests/v2-work-memory.test.ts` (new):**
   - `read_project_memory` works in both `plan` and `code` modes.
   - `record_project_memory` is **denied in `plan` mode even when `autoApprove: true`**, pauses for `PolicyGate` approval in interactive `code` mode, and succeeds when approved (or under `code` + `autoApprove: true`).
   - Sanitizes control characters, newlines, and `-->` markers; deduplicates case-insensitively; enforces `280`-char entry limit, `50`-entry cap, and `16 KiB` file cap; rejects symlinked `.taskforge/memory.md`.
   - `/memory` displays entries in `plan` mode, refuses `/memory add|remove|clear` in `plan` mode, and mutates cleanly in `code` mode while updating the next turn's dynamic context delta.
4. **`packages/conversation/tests/v2-project-context.test.ts` & `slash-menu.test.ts` (extend):**
   - Passive Graphify detection emits the hint when `.agents/skills/graphify/SKILL.md` or regular file `graphify-out/graph.json` is present, ignores symlinked `graphify-out/graph.json` pointing outside the workspace, and spawns zero subprocesses.
   - `SLASH_COMMANDS` in `slash-menu.ts` remains strictly equal (`toEqual`) to `V2_SLASH_MENU_ITEMS` in `agentic-shell.ts` (including `/memory`).

---

## 8. Implementation Sequence & Final Verification Checklist

Execute in this exact order:
1. `packages/shared/src/types.ts` → `pnpm --filter @taskforge/shared build`
2. `packages/workspace/src/repo-indexer.ts` + `packages/workspace/tests/repo-indexer.test.ts` → `pnpm --filter @taskforge/workspace build && pnpm vitest run packages/workspace/tests/repo-indexer.test.ts`
3. `packages/conversation/src/project-memory.ts` + `packages/conversation/src/v2/tools-code-graph.ts` + `packages/conversation/src/v2/tools-memory.ts` + `packages/conversation/src/v2/project-context.ts` + `packages/conversation/src/v2/agentic-shell.ts` + `packages/conversation/src/slash-menu.ts` + `packages/conversation/src/v2/index.ts`
4. New & updated tests in `packages/conversation/tests/`
5. Docs (`docs/modern-agent-cli.md`, `README.md`)
6. Full verification gate (all commands **must** exit `0` with `--max-warnings 0`):
   ```bash
   pnpm build
   pnpm typecheck
   pnpm lint
   pnpm test
   node apps/cli/dist/bin.js selftest --fake --yes
   ```
