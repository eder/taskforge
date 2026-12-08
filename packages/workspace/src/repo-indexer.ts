import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolveSafeWorkspacePath } from '@taskforge/shared';
import type { RepositoryIndexContext, RepositoryIndexHit, AffectedFileHit, FileGraphInspection, CodeGraphEdgeKind } from '@taskforge/shared';

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

const MAX_FILE_BYTES = 256 * 1024;
const MAX_CONTENT_CHARS = 32_000;
const MAX_SYMBOLS_PER_FILE = 40;
const DEFAULT_INDEX_FILENAME = '.taskforge/repo-index.db';
const INDEX_SCHEMA_VERSION = 2;

const IGNORED_DIRS = new Set([
  '.git',
  '.taskforge',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '__pycache__',
  '.venv',
  'venv',
  'target',
]);

const SKIPPED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.svg',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.wasm',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.lock',
  '.lockb',
  '.map',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.mp3',
  '.mp4',
  '.mov',
  '.wav',
  '.pcm',
  '.bin',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
]);

const SKIPPED_BASENAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
]);

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'for',
  'from',
  'has',
  'have',
  'how',
  'in',
  'into',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'our',
  'should',
  'that',
  'the',
  'their',
  'this',
  'to',
  'use',
  'using',
  'we',
  'when',
  'where',
  'with',
  'without',
  'add',
  'fix',
  'update',
  'make',
  'change',
  'implement',
  'create',
  'build',
  'com',
  'como',
  'das',
  'dos',
  'em',
  'na',
  'no',
  'para',
  'por',
  'que',
  'sem',
  'uma',
  'um',
]);

export interface RepositoryIndexStats {
  totalFiles: number;
  indexedFiles: number;
  updatedFiles: number;
  removedFiles: number;
  skippedFiles: number;
  edgeCount: number;
  testFiles: number;
  durationMs: number;
}

export interface RepositoryIndexerOptions {
  /** Custom SQLite database path, or `:memory:` for ephemeral indexing. */
  databasePath?: string;
}

export interface RepositorySearchOptions {
  limit?: number;
  includeTests?: boolean;
}

export function isTestFilePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return (
    /(^|\/)(tests?|__tests__)\//.test(normalized) ||
    /\.(test|spec)\.[^/]+$/i.test(normalized) ||
    /(^|\/)test_[^/]+\.py$/i.test(normalized) ||
    /_test\.go$/i.test(normalized)
  );
}

/** Splits CamelCase, snake_case, kebab-case, and paths into searchable FTS tokens. */
export function expandSearchTokens(text: string): string {
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[/_.-]+/g, ' ');
  return `${text} ${expanded}`;
}

export function extractQueryTerms(query: string): string[] {
  const expanded = query
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const raw = expanded.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of raw) {
    if (token.length < 2 || STOP_WORDS.has(token) || /^\d+$/.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
    if (terms.length >= 16) break;
  }
  return terms;
}

export function extractSymbols(content: string, ext: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  const add = (name?: string) => {
    if (!name || name.length < 2 || seen.has(name)) return;
    seen.add(name);
    symbols.push(name);
  };

  const patterns: RegExp[] = [];
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    patterns.push(
      /^\s*export\s+(?:default\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
      /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
      /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
      /^(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
      /^(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
    );
  } else if (ext === '.py') {
    patterns.push(
      /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
      /^class\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    );
  } else if (ext === '.go') {
    patterns.push(
      /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)/gm,
      /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/gm,
    );
  } else if (ext === '.rs') {
    patterns.push(
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    );
  } else if (ext === '.swift' || ext === '.java' || ext === '.kt') {
    patterns.push(
      /^\s*(?:public|internal|private|open|final|abstract|static|\s)*\b(?:class|struct|enum|interface|protocol|func|fun)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    );
  }

  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      add(match[1]);
      if (symbols.length >= MAX_SYMBOLS_PER_FILE) return symbols;
    }
  }
  return symbols;
}

/** Remove comments without losing quoted module specifiers. */
export function stripCodeComments(content: string, ext: string): string {
  const python = ext === '.py';
  let out = '';
  let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code';
  for (let i = 0; i < content.length; i++) {
    const ch = content[i], next = content[i + 1];
    if (state === 'line') {
      if (ch === '\n') { out += ch; state = 'code'; } else out += ' ';
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { out += '  '; i++; state = 'code'; }
      else out += ch === '\n' ? ch : ' ';
      continue;
    }
    if (state !== 'code') {
      out += ch;
      if (ch === '\\' && i + 1 < content.length) { out += content[++i]; continue; }
      if ((state === 'single' && ch === "'") ||
          (state === 'double' && ch === '"') ||
          (state === 'template' && ch === String.fromCharCode(96))) state = 'code';
      continue;
    }
    if (ch === "'" || ch === '"' || (!python && ch === String.fromCharCode(96))) {
      state = ch === "'" ? 'single' : ch === '"' ? 'double' : 'template';
      out += ch;
    } else if (python && ch === '#') { out += ' '; state = 'line'; }
    else if (!python && ch === '/' && next === '/') { out += '  '; i++; state = 'line'; }
    else if (!python && ch === '/' && next === '*') { out += '  '; i++; state = 'block'; }
    else out += ch;
  }
  return out;
}

/** Mask template-literal text so a line reading "import ..." inside a string is not parsed as code. */
function maskTemplateBodies(source: string): string {
  let output = '';
  let state: 'code' | 'single' | 'double' | 'template' = 'code';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (state === 'template') {
      if (ch === '\\' && i + 1 < source.length) {
        output += '  '; i++; continue;
      }
      if (ch === String.fromCharCode(96)) { output += ' '; state = 'code'; }
      else output += ch === '\n' ? '\n' : ' ';
      continue;
    }
    output += ch;
    if (ch === '\\' && state !== 'code' && i + 1 < source.length) {
      output += source[++i]; continue;
    }
    if (state === 'single' && ch === "'") state = 'code';
    else if (state === 'double' && ch === '"') state = 'code';
    else if (state === 'code') {
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === String.fromCharCode(96)) state = 'template';
    }
  }
  return output;
}

export function extractModuleEdges(content: string, ext: string): Array<{ specifier: string; kind: CodeGraphEdgeKind }> {
  const clean = maskTemplateBodies(stripCodeComments(content, ext));
  const result = new Map<string, CodeGraphEdgeKind>();
  const add = (specifier: string | undefined, kind: CodeGraphEdgeKind) => {
    if (!specifier?.trim()) return;
    if (kind === 'reexport' || !result.has(specifier)) result.set(specifier, kind);
  };
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    const reexport = /^\s*export\s+(?:\*\s*(?:as\s+[\w$]+\s*)?|(?:type\s+)?\{[^}]{0,500}\}\s*)from\s*['"]([^'"\n]+)['"]/gm;
    const staticImport = /^\s*import\s+(?:type\s+)?(?:(?:[\w$*{},\s]+?)\s+from\s*)?['"]([^'"\n]+)['"]/gm;
    const dynamicImport = /\b(?:require|import)\(\s*['"]([^'"\n]+)['"]\s*\)/g;
    for (const [regex, kind] of [[reexport, 'reexport'], [staticImport, 'import'], [dynamicImport, 'import']] as const) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(clean)) !== null) add(match[1], kind);
    }
  } else if (ext === '.py') {
    const from = /^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_.]+)\s+import\b/gm;
    const simple = /^\s*import\s+([A-Za-z0-9_.,\s]+)/gm;
    let match: RegExpExecArray | null;
    while ((match = from.exec(clean)) !== null) add(match[1], 'import');
    while ((match = simple.exec(clean)) !== null) {
      for (const item of match[1].split(',')) add(item.trim().split(/\s+as\s+/)[0], 'import');
    }
  }
  return [...result].map(([specifier, kind]) => ({ specifier, kind }));
}

/** Legacy symbol/import call sites keep their existing return shape. */
export function extractRawImports(content: string, ext: string): string[] {
  return extractModuleEdges(content, ext).map((edge) => edge.specifier);
}

function discoverWorkspacePackages(repoRoot: string, trackedSet: Set<string>): Map<string, string> {
  const packages = new Map<string, string>();
  const manifests = [...trackedSet].filter((p) =>
    /^(?:packages\/[^/]+(?:\/[^/]+)?|apps\/[^/]+)\/package\.json$/.test(p),
  ).sort();
  for (const relPath of manifests) {
    let full: string;
    try { full = resolveSafeWorkspacePath(repoRoot, relPath); } catch { continue; }
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024) continue;
      const pkg = JSON.parse(fs.readFileSync(full, 'utf8')) as {
        name?: string; main?: string;
        exports?: { '.': string | { import?: string; default?: string } };
      };
      if (!pkg.name || packages.has(pkg.name)) continue;
      const dir = path.posix.dirname(relPath);
      const entries = ['src/index.ts', 'src/index.tsx', 'index.ts'];
      const exp = pkg.exports?.['.'];
      const declared = typeof exp === 'string' ? exp : exp?.import ?? exp?.default ?? pkg.main;
      if (declared) {
        const original = path.posix.join(dir, declared);
        const asSource = original.replace(/\/dist\//, '/src/').replace(/\.(?:m|c)?js$/, '.ts');
        entries.push(path.posix.relative(dir, asSource), path.posix.relative(dir, original));
      }
      for (const entry of entries) {
        const candidate = path.posix.normalize(path.posix.join(dir, entry));
        if (trackedSet.has(candidate)) { packages.set(pkg.name, candidate); break; }
      }
    } catch { /* invalid or inaccessible manifest */ }
  }
  return packages;
}

function resolveImportTarget(
  fromRelPath: string,
  specifier: string,
  ext: string,
  trackedSet: Set<string>,
  workspacePackages: Map<string, string> = new Map(),
): string | undefined {
  const fromDir = path.posix.dirname(fromRelPath);
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    if (!specifier.startsWith('.')) {
      const direct = workspacePackages.get(specifier);
      if (direct) return direct;
      for (const [name, entry] of workspacePackages) {
        if (!specifier.startsWith(name + '/')) continue;
        const suffix = specifier.slice(name.length + 1);
        if (suffix.startsWith('.') || suffix.split('/').includes('..')) return undefined;
        const dir = entry.includes('/src/') ? entry.slice(0, entry.indexOf('/src/')) : path.posix.dirname(entry);
        const choices = [
          path.posix.join(dir, 'src', suffix),
          path.posix.join(dir, suffix),
        ];
        for (const c of choices) {
          for (const p of [c, c + '.ts', c + '.tsx', c + '.js', path.posix.join(c, 'index.ts')]) {
            if (trackedSet.has(p)) return p;
          }
        }
      }
      return undefined;
    }
    const joined = path.posix.normalize(path.posix.join(fromDir, specifier));
    if (joined.startsWith('../') || joined === '..' || joined.startsWith('/')) return undefined;
    const candidates: string[] = [joined];
    const withoutJs = joined.replace(/\.(?:m|c)?jsx?$/, '');
    const exts = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
    for (const candidateExt of exts) {
      candidates.push(withoutJs + candidateExt, joined + candidateExt);
    }
    for (const candidateExt of exts) candidates.push(path.posix.join(joined, 'index' + candidateExt));
    return candidates.find((candidate) => trackedSet.has(candidate));
  }
  if (ext === '.py') {
    const leadingDots = specifier.match(/^(\.+)(.*)$/);
    if (leadingDots) {
      const levels = leadingDots[1].length - 1;
      const rest = leadingDots[2].replace(/\./g, '/');
      let baseDir = fromDir;
      for (let i = 0; i < levels; i++) baseDir = path.posix.dirname(baseDir);
      const joined = rest ? path.posix.normalize(path.posix.join(baseDir, rest)) : baseDir;
      for (const candidate of [joined + '.py', path.posix.join(joined, '__init__.py')]) {
        if (trackedSet.has(candidate)) return candidate;
      }
      return undefined;
    }
    const asPath = specifier.replace(/\./g, '/');
    for (const candidate of [asPath + '.py', path.posix.join(asPath, '__init__.py')]) {
      if (trackedSet.has(candidate)) return candidate;
    }
  }
  return undefined;
}

function fileStem(relPath: string): string {
  const base = path.posix.basename(relPath);
  return base
    .replace(/\.(test|spec)\.[^.]+$/i, '')
    .replace(/^test_/i, '')
    .replace(/_test\.go$/i, '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase();
}

function scopeGlobForPath(relPath: string): string {
  const parts = relPath.split('/');
  if (parts.length <= 1) return relPath;
  if ((parts[0] === 'packages' || parts[0] === 'apps') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}/**`;
  }
  if (parts[0] === 'src' && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}/**`;
  }
  return `${parts.slice(0, -1).join('/')}/**`;
}

function shouldIndexFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some((p) => IGNORED_DIRS.has(p))) return false;
  const baseLower = path.posix.basename(normalized).toLowerCase();
  if (SKIPPED_BASENAMES.has(baseLower)) return false;
  if (baseLower.endsWith('.min.js') || baseLower.endsWith('.min.css')) return false;
  const ext = path.posix.extname(baseLower);
  if (SKIPPED_EXTENSIONS.has(ext)) return false;
  return true;
}

function listCandidateFiles(repoRoot: string): string[] {
  try {
    const output = execFileSync('git', [
      '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off',
      'ls-files', '-z', '--cached', '--others', '--exclude-standard',
    ], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return [...new Set(output.split('\0').map((p) => p.replace(/\\/g, '/'))
      .filter((p) => p.length > 0 && shouldIndexFile(p)))].sort();
  } catch {
    const files: string[] = [];
    const walk = (dir: string, prefix: string) => {
      if (files.length >= 25_000) return;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (files.length >= 25_000) break;
        if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
        const rel = prefix ? prefix + '/' + entry.name : entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
        else if (entry.isFile() && shouldIndexFile(rel)) files.push(rel);
      }
    };
    walk(repoRoot, '');
    return files.sort();
  }
}

/**
 * Local offline BM25 + import-graph repository indexer backed by Node's
 * built-in SQLite FTS5 engine. Provides zero-cloud, token-free architectural
 * context (relevant files, symbols, import edges, and related tests) to the
 * planner, router, and CLI (`tf index`).
 */
export class RepositoryIndexer {
  private db: SqliteDatabase;
  private readonly repoRoot: string;

  constructor(repoRoot: string, options: RepositoryIndexerOptions = {}) {
    this.repoRoot = fs.existsSync(repoRoot) ? fs.realpathSync(path.resolve(repoRoot)) : path.resolve(repoRoot);
    const dbPath =
      options.databasePath ??
      (fs.existsSync(path.join(this.repoRoot, '.git'))
        ? path.join(this.repoRoot, DEFAULT_INDEX_FILENAME)
        : ':memory:');

    if (dbPath !== ':memory:') {
      if (!options.databasePath) {
        // The index is a derived cache, but must never escape the checkout via
        // a symlinked .taskforge directory.
        const safeIndex = resolveSafeWorkspacePath(this.repoRoot, DEFAULT_INDEX_FILENAME);
        const directory = path.dirname(safeIndex);
        if (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink()) {
          throw new Error('Refusing symlinked repository index directory.');
        }
      }
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    if ((row?.user_version ?? 0) < INDEX_SCHEMA_VERSION) {
      this.db.exec('DROP TABLE IF EXISTS indexed_files; DROP TABLE IF EXISTS file_edges; DROP TABLE IF EXISTS file_fts;');
      this.db.exec('PRAGMA user_version = 2;');
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS indexed_files (
        path TEXT PRIMARY KEY,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        ext TEXT NOT NULL,
        is_test INTEGER NOT NULL DEFAULT 0,
        symbols_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS file_edges (
        from_path TEXT NOT NULL,
        to_path TEXT NOT NULL,
        specifier TEXT NOT NULL,
        edge_kind TEXT NOT NULL DEFAULT 'import',
        PRIMARY KEY (from_path, to_path)
      );

      CREATE INDEX IF NOT EXISTS idx_file_edges_to ON file_edges(to_path);
      CREATE INDEX IF NOT EXISTS idx_file_edges_from ON file_edges(from_path);

      CREATE VIRTUAL TABLE IF NOT EXISTS file_fts USING fts5(
        file_path UNINDEXED,
        path_tokens,
        symbols,
        content,
        tokenize = "unicode61 tokenchars '_'"
      );
    `);
  }

  /** Incrementally indexes tracked source files, skipping unchanged files. */
  index(): RepositoryIndexStats {
    const started = Date.now();
    const candidates = listCandidateFiles(this.repoRoot);
    const trackedSet = new Set(candidates);
    const workspacePackages = discoverWorkspacePackages(this.repoRoot, trackedSet);

    const existingRows = this.db
      .prepare('SELECT path, mtime_ms, size_bytes FROM indexed_files')
      .all() as Array<{ path: string; mtime_ms: number; size_bytes: number }>;
    const existing = new Map(existingRows.map((r) => [r.path, r]));

    let updatedFiles = 0;
    let removedFiles = 0;
    let skippedFiles = 0;
    // Ignore unindexable new candidates (e.g. binary/symlink files), or the
    // index would reprocess every unchanged source on each query.
    const isIndexable = (rel: string): boolean => {
      try {
        const stat = fs.lstatSync(resolveSafeWorkspacePath(this.repoRoot, rel));
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) return false;
        // Unindexed binary files are not graph additions. Otherwise they would
        // force a full rebuild on every search turn.
        if (!existing.has(rel)) {
          const fd = fs.openSync(resolveSafeWorkspacePath(this.repoRoot, rel),
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
          try {
            const bytes = Buffer.alloc(Math.min(stat.size, MAX_FILE_BYTES));
            const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
            if (bytes.subarray(0, length).includes(0)) return false;
          } finally { fs.closeSync(fd); }
        }
        return true;
      } catch { return false; }
    };
    const graphChanged =
      candidates.some((p) => !existing.has(p) && isIndexable(p)) ||
      existingRows.some((p) => !trackedSet.has(p.path) || !isIndexable(p.path)) ||
      candidates.some((p) => p.endsWith('/package.json') && isIndexable(p) && (() => {
        const stat = fs.lstatSync(resolveSafeWorkspacePath(this.repoRoot, p));
        return existing.get(p)?.mtime_ms !== Math.floor(stat.mtimeMs) || existing.get(p)?.size_bytes !== stat.size;
      })());

    const deleteFileStmt = this.db.prepare('DELETE FROM indexed_files WHERE path = ?');
    const deleteFtsStmt = this.db.prepare('DELETE FROM file_fts WHERE file_path = ?');
    const deleteEdgesStmt = this.db.prepare('DELETE FROM file_edges WHERE from_path = ?');
    const upsertFileStmt = this.db.prepare(
      `INSERT INTO indexed_files (path, mtime_ms, size_bytes, ext, is_test, symbols_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         mtime_ms = excluded.mtime_ms,
         size_bytes = excluded.size_bytes,
         ext = excluded.ext,
         is_test = excluded.is_test,
         symbols_json = excluded.symbols_json`,
    );
    const insertFtsStmt = this.db.prepare(
      'INSERT INTO file_fts (file_path, path_tokens, symbols, content) VALUES (?, ?, ?, ?)',
    );
    const insertEdgeStmt = this.db.prepare(
      'INSERT OR REPLACE INTO file_edges (from_path, to_path, specifier, edge_kind) VALUES (?, ?, ?, ?)',
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const oldPath of existing.keys()) {
        if (!trackedSet.has(oldPath)) {
          deleteFileStmt.run(oldPath);
          deleteFtsStmt.run(oldPath);
          deleteEdgesStmt.run(oldPath);
          removedFiles += 1;
        }
      }

      for (const relPath of candidates) {
        let fullPath: string;
        let stat: fs.Stats;
        try {
          fullPath = resolveSafeWorkspacePath(this.repoRoot, relPath);
          stat = fs.lstatSync(fullPath);
          if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('Not a safe regular file');
        } catch {
          if (existing.has(relPath)) {
            deleteFileStmt.run(relPath); deleteFtsStmt.run(relPath); deleteEdgesStmt.run(relPath);
            removedFiles++;
          }
          skippedFiles++;
          continue;
        }

        const mtimeMs = Math.floor(stat.mtimeMs);
        const prev = existing.get(relPath);
        if (!graphChanged && prev && prev.mtime_ms === mtimeMs && prev.size_bytes === stat.size) {
          continue;
        }

        let raw: Buffer;
        try {
          const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
          try {
            const current = fs.fstatSync(fd);
            if (!current.isFile() || current.size > MAX_FILE_BYTES) throw new Error('Unsafe file');
            raw = Buffer.alloc(current.size);
            const length = fs.readSync(fd, raw, 0, raw.length, 0);
            if (length !== raw.length) throw new Error('File changed during indexing');
          } finally { fs.closeSync(fd); }
        } catch {
          skippedFiles += 1;
          continue;
        }
        // Skip binary files containing null bytes.
        if (raw.includes(0)) {
          skippedFiles += 1;
          continue;
        }

        const content = raw.toString('utf8');
        const ext = path.posix.extname(relPath).toLowerCase();
        const isTest = isTestFilePath(relPath) ? 1 : 0;
        const symbols = extractSymbols(content, ext);
        const rawImports = extractModuleEdges(content, ext);

        upsertFileStmt.run(
          relPath,
          mtimeMs,
          stat.size,
          ext,
          isTest,
          JSON.stringify(symbols),
        );

        deleteFtsStmt.run(relPath);
        insertFtsStmt.run(
          relPath,
          expandSearchTokens(relPath),
          expandSearchTokens(symbols.join(' ')),
          expandSearchTokens(content.slice(0, MAX_CONTENT_CHARS)),
        );

        deleteEdgesStmt.run(relPath);
        for (const edge of rawImports) {
          const target = resolveImportTarget(relPath, edge.specifier, ext, trackedSet, workspacePackages);
          if (target && target !== relPath) {
            insertEdgeStmt.run(relPath, target, edge.specifier, edge.kind);
          }
        }

        updatedFiles += 1;
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const counts = this.getCounts();
    return {
      totalFiles: candidates.length,
      indexedFiles: counts.indexedFiles,
      updatedFiles,
      removedFiles,
      skippedFiles,
      edgeCount: counts.edgeCount,
      testFiles: counts.testFiles,
      durationMs: Date.now() - started,
    };
  }

  getCounts(): { indexedFiles: number; edgeCount: number; testFiles: number } {
    const fileRow = this.db
      .prepare(
        'SELECT COUNT(*) AS total, COALESCE(SUM(is_test), 0) AS tests FROM indexed_files',
      )
      .get() as { total: number; tests: number } | undefined;
    const edgeRow = this.db
      .prepare('SELECT COUNT(*) AS edges FROM file_edges')
      .get() as { edges: number } | undefined;
    return {
      indexedFiles: Number(fileRow?.total ?? 0),
      testFiles: Number(fileRow?.tests ?? 0),
      edgeCount: Number(edgeRow?.edges ?? 0),
    };
  }

  getImports(relPath: string): string[] {
    const rows = this.db
      .prepare('SELECT to_path FROM file_edges WHERE from_path = ? ORDER BY to_path ASC')
      .all(relPath) as Array<{ to_path: string }>;
    return rows.map((r) => r.to_path);
  }

  getImportedBy(relPath: string): string[] {
    const rows = this.db
      .prepare('SELECT from_path FROM file_edges WHERE to_path = ? ORDER BY from_path ASC')
      .all(relPath) as Array<{ from_path: string }>;
    return rows.map((r) => r.from_path);
  }

  getReexports(relPath: string): string[] {
    const rows = this.db.prepare(
      "SELECT to_path FROM file_edges WHERE from_path = ? AND edge_kind = 'reexport' ORDER BY to_path ASC",
    ).all(relPath) as Array<{ to_path: string }>;
    return rows.map((row) => row.to_path);
  }

  getAffected(relPath: string, options: { maxDepth?: number; includeTests?: boolean; limit?: number } = {}): AffectedFileHit[] {
    const maxDepth = Math.max(1, Math.min(3, options.maxDepth ?? 2));
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const includeTests = options.includeTests ?? true;
    const visited = new Set<string>([relPath]);
    let frontier: Array<{ path: string; via?: string }> = [{ path: relPath }];
    const results: AffectedFileHit[] = [];
    const query = this.db.prepare(
      'SELECT e.from_path, e.edge_kind, f.is_test FROM file_edges e JOIN indexed_files f ON f.path = e.from_path WHERE e.to_path = ? ORDER BY e.from_path ASC',
    );
    for (let distance = 1; distance <= maxDepth && frontier.length; distance++) {
      const next: typeof frontier = [];
      for (const item of frontier) {
        const rows = query.all(item.path) as Array<{ from_path: string; edge_kind: CodeGraphEdgeKind; is_test: number }>;
        for (const row of rows) {
          if (visited.has(row.from_path)) continue;
          visited.add(row.from_path);
          next.push({ path: row.from_path, via: item.path });
          if (includeTests || row.is_test === 0) {
            results.push({
              path: row.from_path, distance,
              ...(distance > 1 ? { via: item.path } : {}),
              edgeKind: row.edge_kind,
              isTest: row.is_test === 1,
            });
          }
        }
      }
      frontier = next;
    }
    return results.sort((a, b) => a.distance - b.distance || Number(a.isTest) - Number(b.isTest) || a.path.localeCompare(b.path)).slice(0, limit);
  }

  inspectFile(relPath: string, options: { maxDepth?: number; limit?: number } = {}): FileGraphInspection | undefined {
    const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
    if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) return undefined;
    const row = this.db.prepare('SELECT path, is_test, symbols_json FROM indexed_files WHERE path = ?').get(normalized) as
      | { path: string; is_test: number; symbols_json: string } | undefined;
    if (!row) return undefined;
    return {
      path: row.path,
      isTest: row.is_test === 1,
      scopeGlob: scopeGlobForPath(row.path),
      symbols: JSON.parse(row.symbols_json) as string[],
      imports: this.getImports(row.path),
      reexports: this.getReexports(row.path),
      importedBy: this.getImportedBy(row.path),
      affected: this.getAffected(row.path, options),
      relatedTests: this.findRelatedTests(row.path),
    };
  }

  findDependencyPath(fromPath: string, toPath: string, maxDepth = 5):
      { direction: 'forward' | 'reverse'; chain: Array<{ from: string; to: string; edgeKind: CodeGraphEdgeKind }> } | undefined {
    const max = Math.max(1, Math.min(6, maxDepth));
    const query = this.db.prepare(
      'SELECT to_path, edge_kind FROM file_edges WHERE from_path = ? ORDER BY to_path ASC',
    );
    const walk = (start: string, target: string) => {
      const visited = new Set([start]);
      let frontier: Array<{ node: string; chain: Array<{ from: string; to: string; edgeKind: CodeGraphEdgeKind }> }> =
        [{ node: start, chain: [] }];
      for (let depth = 0; depth < max && frontier.length; depth++) {
        const next: typeof frontier = [];
        for (const item of frontier) {
          const rows = query.all(item.node) as Array<{ to_path: string; edge_kind: CodeGraphEdgeKind }>;
          for (const edge of rows) {
            if (visited.has(edge.to_path)) continue;
            const chain = [...item.chain, { from: item.node, to: edge.to_path, edgeKind: edge.edge_kind }];
            if (edge.to_path === target) return chain;
            visited.add(edge.to_path);
            next.push({ node: edge.to_path, chain });
          }
        }
        frontier = next;
      }
      return undefined;
    };
    const forward = walk(fromPath, toPath);
    if (forward) return { direction: 'forward', chain: forward };
    const reverse = walk(toPath, fromPath);
    return reverse ? { direction: 'reverse', chain: reverse } : undefined;
  }

  findRelatedTests(relPath: string): string[] {
    if (isTestFilePath(relPath)) return [];
    const related = new Set<string>();

    // Include direct and two-hop test importers, including barrel exports.
    for (const hit of this.getAffected(relPath, { maxDepth: 2, includeTests: true, limit: 50 })) {
      if (hit.isTest) related.add(hit.path);
    }

    // 2. Test files with matching basename stem (e.g. auth.ts -> auth.test.ts).
    const stem = fileStem(relPath);
    if (stem.length >= 3 && stem !== 'index') {
      const allTests = this.db
        .prepare('SELECT path FROM indexed_files WHERE is_test = 1 ORDER BY path ASC')
        .all() as Array<{ path: string }>;
      for (const row of allTests) {
        if (fileStem(row.path) === stem) {
          related.add(row.path);
        }
      }
    }

    return Array.from(related).slice(0, 8);
  }

  /** Ranks repository files matching `query` via SQLite FTS5 BM25. */
  search(query: string, options: RepositorySearchOptions = {}): RepositoryIndexHit[] {
    const limit = Math.max(1, Math.min(50, options.limit ?? 8));
    const includeTests = options.includeTests ?? true;
    const terms = extractQueryTerms(query);
    if (terms.length === 0) return [];

    // Quote every term so FTS5 operators (NOT, NEAR, AND) or punctuation cannot fail parsing.
    const matchExpr = terms.map((t) => `"${t}"`).join(' OR ');
    const sql = `
      SELECT
        f.path AS path,
        f.is_test AS is_test,
        f.symbols_json AS symbols_json,
        bm25(file_fts, 0.0, 4.0, 3.0, 1.0) AS rank
      FROM file_fts
      JOIN indexed_files f ON f.path = file_fts.file_path
      WHERE file_fts MATCH ?
      ${includeTests ? '' : 'AND f.is_test = 0'}
      ORDER BY rank ASC
      LIMIT ?
    `;

    let rows: Array<{ path: string; is_test: number; symbols_json: string; rank: number }>;
    try {
      rows = this.db.prepare(sql).all(matchExpr, limit) as Array<{
        path: string;
        is_test: number;
        symbols_json: string;
        rank: number;
      }>;
    } catch {
      return [];
    }

    return rows.map((row) => {
      let symbols: string[] = [];
      try {
        const parsed = JSON.parse(row.symbols_json);
        if (Array.isArray(parsed)) symbols = parsed.filter((s): s is string => typeof s === 'string');
      } catch {
        symbols = [];
      }
      return {
        path: row.path,
        // FTS5 bm25() returns negative scores (closer to -Infinity is better); expose positive relevance.
        score: Number(Math.abs(row.rank).toFixed(4)),
        isTest: row.is_test === 1,
        symbols: symbols.slice(0, 8),
        imports: this.getImports(row.path).slice(0, 8),
        importedBy: this.getImportedBy(row.path).slice(0, 8),
        reexports: this.getReexports(row.path).slice(0, 8),
        affectedCount: this.getAffected(row.path, { limit: 50 }).length,
        relatedTests: this.findRelatedTests(row.path),
      };
    });
  }

  /**
   * Builds a compact, token-free architectural context block for a goal:
   * matched source files, symbols, import dependencies, related tests, and
   * non-overlapping directory scope globs.
   */
  buildContextForGoal(goal: string, options: { limit?: number } = {}): RepositoryIndexContext {
    const counts = this.getCounts();
    const matches = this.search(goal, { limit: options.limit ?? 8, includeTests: false });
    const relatedTestSet = new Set<string>();
    const scopeSet = new Set<string>();

    for (const hit of matches) {
      scopeSet.add(scopeGlobForPath(hit.path));
      for (const testPath of hit.relatedTests) {
        relatedTestSet.add(testPath);
      }
    }

    const summaryLines = matches.map((hit) => {
      const details: string[] = [];
      if (hit.symbols.length > 0) details.push(`symbols: ${hit.symbols.slice(0, 5).join(', ')}`);
      if (hit.imports.length > 0) details.push(`imports: ${hit.imports.slice(0, 4).join(', ')}`);
      if (hit.importedBy.length > 0) {
        details.push(`importedBy: ${hit.importedBy.slice(0, 3).join(', ')}`);
      }
      if (hit.relatedTests.length > 0) {
        details.push(`tests: ${hit.relatedTests.slice(0, 3).join(', ')}`);
      }
      return details.length > 0 ? `${hit.path} (${details.join('; ')})` : hit.path;
    });

    return {
      indexedFiles: counts.indexedFiles,
      matches,
      suggestedScopes: Array.from(scopeSet).slice(0, 6),
      relatedTests: Array.from(relatedTestSet).slice(0, 8),
      summaryLines,
    };
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  /** Convenience one-shot helper: incrementally updates index, queries goal context, and closes DB. */
  static queryGoal(
    repoRoot: string,
    goal: string,
    options: RepositoryIndexerOptions & { limit?: number } = {},
  ): RepositoryIndexContext {
    const indexer = new RepositoryIndexer(repoRoot, options);
    try {
      indexer.index();
      return indexer.buildContextForGoal(goal, { limit: options.limit });
    } finally {
      indexer.close();
    }
  }
}
