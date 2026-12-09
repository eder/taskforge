import * as fs from 'node:fs';
import * as path from 'node:path';
import { ProcessRunner } from '@taskforge/execution';
import { GitService } from '@taskforge/workspace';
import {
  isSafeReadOnlyShellCommand,
  listChildGitRepos,
  resolveSafeWorkspacePath,
} from './policy-gate.js';
import type { ToolDefinition } from './types.js';
import { parseReadOnlyCommand } from './read-only-command.js';
import { prepareReadOnlyGit } from './read-only-git.js';
import { validateToolArguments } from './tool-validation.js';
import { recordLocalEditCheckpoint } from './local-edit-checkpoints.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.taskforge', '.next', '.turbo']);

function listTree(
  root: string,
  targetDir: string,
  maxDepth: number,
  maxEntries: number,
): { entries: string[]; truncated: boolean } {
  const entries: string[] = [];
  let truncated = false;

  const walk = (dir: string, depth: number) => {
    if (entries.length >= maxEntries) {
      truncated = true;
      return;
    }
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full) || entry.name;
      if (entry.isDirectory()) {
        entries.push(`${rel}/`);
        if (depth < maxDepth) {
          walk(full, depth + 1);
        }
      } else {
        entries.push(rel);
      }
    }
  };

  walk(targetDir, 1);
  return { entries, truncated };
}

function collectSearchFiles(root: string, startDir: string, maxFiles = 500): string[] {
  const files: string[] = [];
  const stack = [startDir];
  while (stack.length > 0 && files.length < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files.sort();
}

export function createLocalWorkspaceTools(gitService: GitService): ToolDefinition[] {
  const listDirTool: ToolDefinition = {
    name: 'list_dir',
    description:
      'List files and subdirectories inside the workspace (works both inside and outside Git repositories).',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative directory path inside the workspace (default ".").',
        },
        maxDepth: {
          type: 'integer',
          description: 'Maximum folder traversal depth (1-5, default 2).',
        },
      },
    },
    async execute(args, ctx) {
      const relPath = typeof args.path === 'string' ? args.path : '.';
      const maxDepth = Math.min(5, Math.max(1, Number(args.maxDepth) || 2));
      const target = resolveSafeWorkspacePath(ctx.repoRoot, relPath, { allowRoot: true });
      if (!fs.existsSync(target)) {
        return { ok: false, output: `Directory not found: ${relPath}` };
      }
      if (!fs.statSync(target).isDirectory()) {
        return { ok: false, output: `Path is a file, not a directory: ${relPath}` };
      }
      const { entries, truncated } = listTree(path.resolve(ctx.repoRoot), target, maxDepth, 200);
      if (entries.length === 0) {
        return { ok: true, output: '(empty directory)' };
      }
      const suffix = truncated ? '\n... (truncated at 200 entries; pass a narrower path or maxDepth)' : '';
      return { ok: true, output: `${entries.join('\n')}${suffix}` };
    },
  };

  const readFileTool: ToolDefinition = {
    name: 'read_file',
    description:
      'Read a text file inside the workspace with optional line range (works both inside and outside Git repositories).',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        startLine: { type: 'integer', description: '1-based start line (default 1).' },
        endLine: { type: 'integer', description: '1-based inclusive end line (default startLine + 250).' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const relPath = typeof args.path === 'string' ? args.path : '';
      if (!relPath) return { ok: false, output: 'Missing required parameter "path".' };
      const full = resolveSafeWorkspacePath(ctx.repoRoot, relPath);
      if (!fs.existsSync(full)) {
        return { ok: false, output: `File not found: ${relPath}` };
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        return { ok: false, output: `"${relPath}" is a directory; use list_dir instead.` };
      }
      if (stat.size > 1_000_000) {
        return {
          ok: false,
          output: `File "${relPath}" is ${(stat.size / 1024).toFixed(0)} KB (> 1 MB). Inspect with a targeted search or shell command.`,
        };
      }
      const raw = fs.readFileSync(full, 'utf8');
      if (raw.includes('\0')) {
        return { ok: false, output: `File "${relPath}" appears to be binary.` };
      }
      const lines = raw.split('\n');
      const start = Math.max(1, Number(args.startLine) || 1);
      const requestedEnd = Number(args.endLine) || start + 249;
      const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + 399)));
      const slice = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`);
      return {
        ok: true,
        output: `File: ${relPath} (lines ${start}-${end} of ${lines.length})\n${slice.join('\n')}`,
      };
    },
  };

  const searchFilesTool: ToolDefinition = {
    name: 'search_files',
    description:
      'Search for a text query or regular expression across files in the workspace (skips node_modules, .git, dist).',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring or regex pattern to search for.' },
        path: { type: 'string', description: 'Optional subdirectory to restrict the search.' },
        regex: { type: 'boolean', description: 'Treat query as a regex (default false).' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return { ok: false, output: 'Missing required parameter "query".' };
      const subDir = typeof args.path === 'string' ? args.path : '.';
      const startDir = resolveSafeWorkspacePath(ctx.repoRoot, subDir, { allowRoot: true });
      if (!fs.existsSync(startDir)) {
        return { ok: false, output: `Search path not found: ${subDir}` };
      }
      let matcher: (line: string) => boolean;
      if (args.regex === true) {
        try {
          const re = new RegExp(query, 'i');
          matcher = (line) => re.test(line);
        } catch (err) {
          return { ok: false, output: `Invalid regex "${query}": ${(err as Error).message}` };
        }
      } else {
        const needle = query.toLowerCase();
        matcher = (line) => line.toLowerCase().includes(needle);
      }

      const rootResolved = path.resolve(ctx.repoRoot);
      const files = fs.statSync(startDir).isFile()
        ? [startDir]
        : collectSearchFiles(rootResolved, startDir, 600);
      const hits: string[] = [];
      for (const file of files) {
        if (hits.length >= 50) break;
        try {
          if (fs.statSync(file).size > 512_000) continue;
          const text = fs.readFileSync(file, 'utf8');
          if (text.includes('\0')) continue;
          const rel = path.relative(rootResolved, file);
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (matcher(lines[i])) {
              hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
              if (hits.length >= 50) break;
            }
          }
        } catch {
          // skip unreadable file
        }
      }
      if (hits.length === 0) {
        return { ok: true, output: `No matches found for "${query}".` };
      }
      return {
        ok: true,
        output: `${hits.join('\n')}${hits.length >= 50 ? '\n... (capped at 50 matches)' : ''}`,
      };
    },
  };

  const writeFileTool: ToolDefinition = {
    name: 'write_file',
    description:
      'Create, overwrite, or make a targeted text replacement in a file inside the workspace (requires confirmation). Use mode="replace" with target+replacement for surgical edits.',
    risk: 'confirm',
    approvalCategory: 'file_write',
    validateArgs(args) {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return 'Missing required parameter "path".';
      }
      if (args.mode === 'replace') {
        if (typeof args.target !== 'string' || !args.target) {
          return 'mode="replace" requires a non-empty "target" string.';
        }
        if (typeof args.replacement !== 'string') {
          return 'mode="replace" requires an explicit "replacement" string (use "" to delete the target).';
        }
      } else if (typeof args.content !== 'string') {
        return 'mode="overwrite" requires an explicit "content" string (use "" to create an empty file).';
      }
      return undefined;
    },
    summarizeForApproval(args) {
      const p = String(args.path ?? '');
      const mode = args.mode === 'replace' ? 'Edit' : 'Write';
      return `${mode} file: ${p}`;
    },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path to write.' },
        mode: {
          type: 'string',
          enum: ['overwrite', 'replace'],
          description: '"overwrite" replaces/creates full content; "replace" replaces exact target substring.',
        },
        content: { type: 'string', description: 'Full file content when mode is "overwrite".' },
        target: { type: 'string', description: 'Exact text to replace when mode is "replace".' },
        replacement: { type: 'string', description: 'Replacement text when mode is "replace".' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const validationError = validateToolArguments(writeFileTool, args);
      if (validationError) return { ok: false, output: validationError };
      if (ctx.abortSignal?.aborted) return { ok: false, output: 'Aborted by user; file was not changed.' };
      const relPath = typeof args.path === 'string' ? args.path : '';
      if (!relPath) return { ok: false, output: 'Missing required parameter "path".' };
      const full = resolveSafeWorkspacePath(ctx.repoRoot, relPath);
      const mode = args.mode === 'replace' ? 'replace' : 'overwrite';

      // Snapshot the exact before-image and require a matching post-image for undo.
      const exists = fs.existsSync(full);
      if (exists) {
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          return { ok: false, output: 'Refusing to overwrite a non-regular file or symlink.' };
        }
      }
      const existing = exists ? fs.readFileSync(full, 'utf8') : undefined;
      let updated: string;
      if (mode === 'replace') {
        const target = args.target as string;
        const replacement = args.replacement as string;
        if (existing === undefined) return { ok: false, output: 'File not found: ' + relPath };
        const targetIndex = existing.indexOf(target);
        if (targetIndex < 0) return { ok: false, output: 'Target text not found in ' + relPath + '.' };
        if (existing.indexOf(target, targetIndex + 1) !== -1) {
          return { ok: false, output: 'Target text occurs more than once in ' + relPath + '; provide more context.' };
        }
        updated = existing.slice(0, targetIndex) + replacement + existing.slice(targetIndex + target.length);
      } else {
        updated = args.content as string;
      }
      if (updated === existing) return { ok: true, output: 'No file changes needed: ' + relPath };
      const checkpointId = recordLocalEditCheckpoint(ctx.repoRoot, relPath, existing, updated);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const flags = fs.constants.O_NOFOLLOW ?? 0;
      let fd: number | undefined;
      try {
        fd = exists
          ? fs.openSync(full, fs.constants.O_RDWR | flags)
          : fs.openSync(full, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | flags, 0o666);
        if (exists) {
          const current = fs.readFileSync(fd, 'utf8');
          if (current !== existing) {
            return { ok: false, output: 'File changed concurrently; refusing to overwrite user edits.' };
          }
          fs.ftruncateSync(fd, 0);
        }
        const buffer = Buffer.from(updated, 'utf8');
        let offset = 0;
        while (offset < buffer.byteLength) {
          offset += fs.writeSync(fd, buffer, offset, buffer.length - offset, offset);
        }
        fs.fsyncSync(fd);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      await ctx.onRepoStateChanged?.();
      const action = mode === 'replace' ? 'Updated' : 'Wrote';
      return {
        ok: true,
        output: action + ' ' + relPath + (checkpointId ? ' (local checkpoint ' + checkpointId + ')' : ''),
        data: { checkpointId },
      };
    },
  };

  const gitInspectTool: ToolDefinition = {
    name: 'git_inspect',
    description:
      'Inspect Git repository state (repo_info, status, diff, log, branches). Pass optional `branch` / `ref` to inspect commits or diffs on a specific branch (e.g. a taskforge/candidate/* branch). Safe and read-only.',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['repo_info', 'status', 'diff', 'log', 'branches'],
          description: 'What to inspect (default "repo_info").',
        },
        branch: {
          type: 'string',
          description: 'Optional branch or git ref to inspect for diff/log (e.g. "taskforge/candidate/...").',
        },
      },
    },
    async execute(args, ctx) {
      const action = typeof args.action === 'string' ? args.action : 'repo_info';
      const targetBranch =
        typeof args.branch === 'string' && args.branch.trim()
          ? args.branch.trim()
          : typeof args.ref === 'string' && args.ref.trim()
            ? args.ref.trim()
            : undefined;
      const gitOptions = await prepareReadOnlyGit(ctx.repoRoot);
      const readGit = async (gitArgs: string[]): Promise<string> => {
        const result = await ProcessRunner.run({
          command: 'git', args: [...gitOptions.args, ...gitArgs], env: gitOptions.env,
          cwd: ctx.repoRoot, timeoutMs: 30_000, abortSignal: ctx.abortSignal,
        });
        if (result.exitCode !== 0 || result.timedOut || result.cancelled) {
          throw new Error(result.stderr.trim() || 'Git inspection did not complete.');
        }
        return result.stdout.trim();
      };
      const isRepo = await readGit(['rev-parse', '--is-inside-work-tree']).then((value) => value === 'true').catch(() => false);
      if (!isRepo) {
        const childRepos = listChildGitRepos(ctx.repoRoot);
        const childNote =
          childRepos.length > 0
            ? ` Child Git repositories in this folder: ${childRepos.join(', ')}. Do NOT run git init here.`
            : ' No child Git repositories detected in this folder.';
        return {
          ok: true,
          output: `Not a Git repository (${ctx.repoRoot}).${childNote}`,
          data: { isGitRepo: false, childRepos },
        };
      }

      let targetCommit: string | undefined;
      if (targetBranch && (action === 'diff' || action === 'log')) {
        try {
          targetCommit = await readGit(['rev-parse', '--verify', '--end-of-options', `${targetBranch}^{commit}`]);
          if (!/^[a-f0-9]{40,64}$/i.test(targetCommit)) throw new Error('Invalid commit');
        } catch {
          return { ok: false, output: `Unknown or invalid Git ref: ${targetBranch}` };
        }
      }

      if (action === 'repo_info') {
        const [currentBranch, headCommit, porcelain] = await Promise.all([
          readGit(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => 'HEAD'),
          readGit(['rev-parse', '--verify', 'HEAD']).catch(() => 'EMPTY_TREE'),
          readGit(['status', '--porcelain=v1', '--ignore-submodules=dirty']),
        ]);
        const uncommittedFiles = porcelain ? porcelain.split('\n') : [];
        const isClean = uncommittedFiles.length === 0;
        return {
          ok: true,
          output: [
            `Repository: ${ctx.repoRoot}`,
            `Branch: ${currentBranch}`,
            `HEAD: ${headCommit === 'EMPTY_TREE' ? 'no commits yet (unborn HEAD)' : headCommit.slice(0, 8)}`,
            `Working tree: ${isClean ? 'clean' : `${uncommittedFiles.length} uncommitted file(s)`}`,
          ].join('\n'),
          data: {
            isGitRepo: true,
            branch: currentBranch,
            hasCommits: headCommit !== 'EMPTY_TREE',
            isClean,
          },
        };
      }

      if (action === 'status') {
        const out = await readGit(['status', '-sb', '--ignore-submodules=dirty']);
        return { ok: true, output: out || '(clean)' };
      }

      if (action === 'diff') {
        if (targetBranch && targetCommit) {
          const commits = (
            await readGit(['log', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--oneline', `HEAD..${targetCommit}`]).catch(() => '')
          ).trim();
          const stat = (
            await readGit(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', `HEAD...${targetCommit}`, '--stat']).catch(() => '')
          ).trim();
          const diff = (
            await readGit(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', `HEAD...${targetCommit}`]).catch(() => '')
          ).trim();
          const parts = [
            `Branch: ${targetBranch} vs HEAD`,
            commits ? `Commits ahead of HEAD:\n${commits}` : 'Commits ahead of HEAD: (none)',
            stat ? `Diff stat:\n${stat}` : '',
            diff ? diff.slice(0, 8000) : '',
          ].filter(Boolean);
          return { ok: true, output: parts.join('\n\n') };
        }
        const stat = await readGit(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', 'HEAD', '--stat']).catch(() => '');
        const diff = await readGit(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', 'HEAD']).catch(() => '');
        const untracked = (
          await readGit(['ls-files', '--others', '--exclude-standard']).catch(() => '')
        ).trim();
        const parts = [stat, untracked ? `Untracked:\n${untracked}` : '', diff].filter(Boolean);
        return { ok: true, output: parts.length > 0 ? parts.join('\n\n') : '(no changes)' };
      }

      if (action === 'log') {
        const logArgs = ['log', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '-n', '15', '--oneline', ...(targetCommit ? [targetCommit] : [])];
        const out = await readGit(logArgs).catch(() => '(no commits yet)');
        return { ok: true, output: out || '(no commits yet)' };
      }

      if (action === 'branches') {
        const out = await readGit(['branch', '-a']).catch(() => '');
        return { ok: true, output: out || '(no branches yet)' };
      }

      return { ok: false, output: `Unknown git_inspect action: ${action}` };
    },
  };

  const runShellTool: ToolDefinition = {
    name: 'run_shell',
    description:
      'Execute a shell command in the workspace root (e.g. git init, git add/commit, npm test, pnpm build, gh pr view). Mutating commands require human confirmation.',
    risk(args) {
      const cmd = typeof args.command === 'string' ? args.command : '';
      return isSafeReadOnlyShellCommand(cmd) ? 'read' : 'confirm';
    },
    approvalCategory: 'shell',
    summarizeForApproval(args) {
      const cmd = typeof args.command === 'string' ? args.command.trim() : '';
      return `Run shell command: \`${cmd}\``;
    },
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute in the workspace root.' },
        timeoutSeconds: { type: 'integer', description: 'Optional timeout in seconds (default 120, max 300).' },
      },
      required: ['command'],
    },
    async execute(args, ctx) {
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) return { ok: false, output: 'Missing required parameter "command".' };
      const timeoutMs = Math.min(300, Math.max(5, Number(args.timeoutSeconds) || 120)) * 1000;

      const readOnly = parseReadOnlyCommand(command);
      const gitOptions = readOnly?.command === 'git' ? await prepareReadOnlyGit(ctx.repoRoot) : undefined;
      const result = await ProcessRunner.run({
        command: readOnly?.command ?? (process.env.SHELL || '/bin/sh'),
        args: gitOptions ? [...gitOptions.args, ...readOnly!.args.slice(1)] : readOnly?.args ?? ['-lc', command],
        env: gitOptions?.env,
        cwd: ctx.repoRoot,
        timeoutMs,
        abortSignal: ctx.abortSignal,
      });

      const succeeded = result.exitCode === 0 && !result.timedOut && !result.cancelled;
      if (succeeded && /\bgit\b.*\binit\b/i.test(command)) {
        await gitService.ensureLocalExclude('.taskforge/').catch(() => {});
      }
      await ctx.onRepoStateChanged?.();

      const combined = [result.stdout, result.stderr].filter((s) => s.trim()).join('\n').trim();
      return {
        ok: succeeded,
        output: `${result.timedOut ? 'timed out; ' : result.cancelled ? 'cancelled; ' : ''}exit ${result.exitCode}\n${combined || '(no output)'}`,
        data: { exitCode: result.exitCode },
      };
    },
  };

  return [listDirTool, readFileTool, searchFilesTool, writeFileTool, gitInspectTool, runShellTool];
}
