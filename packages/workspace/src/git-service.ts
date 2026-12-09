import * as path from 'node:path';
import * as fs from 'node:fs';
import { ProcessRunner } from '@taskforge/execution';
import { RepositoryError } from '@taskforge/shared';

export interface GitStatus {
  isClean: boolean;
  currentBranch: string;
  headCommit: string;
  uncommittedFiles: string[];
}

/** The folder is not in a state TaskForge can work from, and fixing that is the person's decision. */
export class RepositoryNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepositoryNotReadyError';
  }
}

export class GitService {
  constructor(private repoRoot: string) {}

  /** Preserve exact Git output, including NUL path separators. */
  async execRaw(args: string[], cwd: string = this.repoRoot): Promise<string> {
    const result = await ProcessRunner.run({
      command: 'git',
      args,
      cwd,
      env: {
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'TaskForge Bot',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'bot@taskforge.dev',
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'TaskForge Bot',
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'bot@taskforge.dev',
      },
      timeoutMs: 30000,
    });
    if (result.exitCode !== 0 || result.timedOut || result.cancelled) {
      throw new RepositoryError('Git command failed: git ' + args.join(' ') + '\n' + result.stderr, {
        args, exitCode: result.exitCode, stderr: result.stderr,
      });
    }
    return result.stdout;
  }

  async exec(args: string[], cwd: string = this.repoRoot): Promise<string> {
    return (await this.execRaw(args, cwd)).trim();
  }

  /**
   * Return unchanged, NUL-delimited Git paths. Default core.quotePath escapes
   * Unicode filenames into octal sequences, which must never be compared to
   * allowedScope. Also supports embedded newlines and whitespace in filenames.
   * Git failures are propagated (fail closed).
   */
  async getDiffChangedPaths(
    fromRef: string,
    toRef: string,
    cwd: string = this.repoRoot,
    threeDot = false,
  ): Promise<string[]> {
    const separator = threeDot ? '...' : '..';
    const out = await this.execRaw([
      '-c', 'core.quotepath=false',
      '-c', 'core.fsmonitor=false',
      'diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z',
      fromRef + separator + toRef,
    ], cwd);
    if (!out) return [];
    if (!out.endsWith('\0')) {
      throw new Error('Git diff returned an incomplete NUL-delimited path list.');
    }
    return out.slice(0, -1).split('\0');
  }

  async execGit(args: string[], cwd: string = this.repoRoot): Promise<string> {
    return this.exec(args, cwd);
  }

  async isGitRepo(): Promise<boolean> {
    try {
      const out = await this.exec(['rev-parse', '--is-inside-work-tree']);
      return out === 'true';
    } catch {
      return false;
    }
  }

  async getStatus(cwd: string = this.repoRoot, excludePathspecs: string[] = []): Promise<GitStatus> {
    const args = ['status', '--porcelain'];
    if (excludePathspecs.length > 0) {
      args.push('--', '.', ...excludePathspecs.map((p) => `:(exclude)${p}`));
    }
    const porcelain = await this.exec(args, cwd);
    const uncommittedFiles = porcelain
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const isClean = uncommittedFiles.length === 0;

    let currentBranch = 'HEAD';
    try {
      currentBranch = await this.exec(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
    } catch {
      // Might be detached head
    }

    let headCommit = '';
    try {
      headCommit = await this.exec(['rev-parse', 'HEAD'], cwd);
    } catch {
      headCommit = 'EMPTY_TREE';
    }

    return {
      isClean,
      currentBranch,
      headCommit,
      uncommittedFiles,
    };
  }

  async getHeadCommit(cwd: string = this.repoRoot): Promise<string> {
    try {
      return await this.exec(['rev-parse', 'HEAD'], cwd);
    } catch {
      return await this.ensureInitialCommit(cwd);
    }
  }

  /**
   * The commit a run starts from. TaskForge never creates a repository and never commits
   * the person's files for them: it used to `git init` any folder and `git add -A` +
   * commit everything, and when started in a folder of projects it began versioning all
   * of them at once (secrets and `.env` files included). Only a repository that has no
   * commits AND no files gets an empty first commit, so there is a base to branch from.
   */
  async ensureInitialCommit(cwd: string = this.repoRoot): Promise<string> {
    try {
      return await this.exec(['rev-parse', 'HEAD'], cwd);
    } catch {
      if (!(await this.isGitRepo())) {
        throw new RepositoryNotReadyError(
          `${cwd} is not a git repository. TaskForge never creates one for you: open it inside your project, or run \`git init\` there and make a first commit.`,
        );
      }
      const statusOutput = await this.exec(['status', '--porcelain'], cwd).catch(() => '');
      if (statusOutput.trim().length > 0) {
        throw new RepositoryNotReadyError(
          `This repository has no commits yet but has files. TaskForge will not commit them for you: make your own first commit (\`git add <files> && git commit\`), then try again.`,
        );
      }

      let hasUser = false;
      try {
        const userName = await this.exec(['config', 'user.name'], cwd);
        if (userName.trim()) hasUser = true;
      } catch {
        hasUser = false;
      }
      if (!hasUser) {
        await this.exec(['config', 'user.name', 'TaskForge Bot'], cwd);
        await this.exec(['config', 'user.email', 'bot@taskforge.dev'], cwd);
      }
      await this.exec(['commit', '--allow-empty', '-m', 'chore: initial commit by TaskForge'], cwd);
      return await this.exec(['rev-parse', 'HEAD'], cwd);
    }
  }

  /**
   * Keeps TaskForge's state directory (database, worktrees, logs) out of
   * `git status` and out of `git add -A` by adding it to the repository's
   * local `.git/info/exclude`. Never edits the project's tracked `.gitignore`.
   * No-op when the path is already ignored. Best effort: never throws.
   */
  async ensureLocalExclude(pattern: string = '.taskforge/'): Promise<void> {
    try {
      const excludePathProbe = pattern.replace(/^\//, '').replace(/\/$/, '');
      const probe = pattern.endsWith('/') ? `${excludePathProbe}/probe` : excludePathProbe;
      const ignored = await this.exec([
        '--no-pager',
        '-c',
        'core.fsmonitor=false',
        'check-ignore',
        '-q',
        probe,
      ]).then(
        () => true,
        () => false,
      );
      if (ignored && pattern.endsWith('/')) return;
      const excludePath = await this.exec([
        '--no-pager',
        '-c',
        'core.fsmonitor=false',
        'rev-parse',
        '--git-path',
        'info/exclude',
      ]);
      const file = path.resolve(this.repoRoot, excludePath);
      const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (existing.split('\n').some((line) => line.trim() === pattern)) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${existing && !existing.endsWith('\n') ? '\n' : ''}${pattern}\n`);
    } catch {
      // purely cosmetic safety net
    }
  }

  async createBranch(branchName: string, startPoint?: string): Promise<void> {
    const args = ['branch', branchName];
    if (startPoint) {
      args.push(startPoint);
    }
    await this.exec(args);
  }

  async deleteBranch(branchName: string, force: boolean = false): Promise<void> {
    await this.exec(['branch', force ? '-D' : '-d', branchName]);
  }

  async branchExists(branchName: string): Promise<boolean> {
    try {
      await this.exec(['rev-parse', '--verify', branchName]);
      return true;
    } catch {
      return false;
    }
  }

  async listLocalBranches(cwd: string = this.repoRoot): Promise<string[]> {
    const out = await this.exec(['branch', '--format=%(refname:short)'], cwd).catch(() => '');
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async stageAndCommit(message: string, cwd: string): Promise<string> {
    await this.exec(['add', '-A'], cwd);
    const status = await this.getStatus(cwd);
    if (status.isClean) {
      // Nothing to commit, return current HEAD
      return this.getHeadCommit(cwd);
    }
    await this.exec(['commit', '-m', message], cwd);
    return this.getHeadCommit(cwd);
  }

  /**
   * Reverts a worktree to a clean state (discards uncommitted changes and
   * untracked files/dirs). Used to enforce read-only task policies where an
   * agent must not be allowed to leave any repository mutation behind.
   */
  async discardAllChanges(cwd: string, ref: string = 'HEAD'): Promise<void> {
    await this.exec(['reset', '--hard', ref], cwd);
    await this.exec(['clean', '-fd'], cwd);
  }

  async cherryPick(commitHash: string, cwd: string = this.repoRoot): Promise<string> {
    await this.exec(['cherry-pick', commitHash], cwd);
    return this.getHeadCommit(cwd);
  }

  /** Resolves the tree object a commit (or any ref) points at. */
  async getTreeHash(ref: string, cwd: string = this.repoRoot): Promise<string> {
    return this.exec(['rev-parse', `${ref}^{tree}`], cwd);
  }

  /**
   * Creates a new, unreferenced commit object with the given tree and parent
   * without touching the working tree or any branch ref. Used to represent a
   * cumulative multi-commit result (e.g. a sequential collaborative team's
   * final worktree state) as a single commit whose diff against `parentCommit`
   * is the complete cumulative delta.
   */
  async commitTree(
    treeHash: string,
    parentCommit: string,
    message: string,
    cwd: string = this.repoRoot,
  ): Promise<string> {
    return this.exec(['commit-tree', treeHash, '-p', parentCommit, '-m', message], cwd);
  }

  /** Counts the commits reachable from `toRef` but not `fromRef` (i.e. `fromRef..toRef`). */
  async countCommits(fromRef: string, toRef: string, cwd: string = this.repoRoot): Promise<number> {
    const out = await this.exec(['rev-list', '--count', `${fromRef}..${toRef}`], cwd);
    const count = parseInt(out, 10);
    return Number.isFinite(count) ? count : 0;
  }

  async abortCherryPick(cwd: string = this.repoRoot): Promise<void> {
    await this.exec(['cherry-pick', '--abort'], cwd);
  }

  async checkout(ref: string, cwd: string = this.repoRoot): Promise<void> {
    await this.exec(['checkout', ref], cwd);
  }

  async merge(
    branch: string,
    options?: { noFf?: boolean; noCommit?: boolean; message?: string },
    cwd: string = this.repoRoot,
  ): Promise<string> {
    const args = ['merge', branch];
    if (options?.noFf) args.push('--no-ff');
    if (options?.noCommit) args.push('--no-commit');
    if (options?.message) args.push('-m', options.message);
    await this.exec(args, cwd);
    return this.getHeadCommit(cwd);
  }

  async mergeAbort(cwd: string = this.repoRoot): Promise<void> {
    await this.exec(['merge', '--abort'], cwd).catch(() => {});
  }

  async resolveRef(ref: string, cwd: string = this.repoRoot): Promise<string> {
    return this.exec(['rev-parse', ref], cwd);
  }

  async isAncestor(
    ancestorRef: string,
    ref: string,
    cwd: string = this.repoRoot,
  ): Promise<boolean> {
    try {
      await this.exec(['merge-base', '--is-ancestor', ancestorRef, ref], cwd);
      return true;
    } catch {
      return false;
    }
  }

  async diffStat(fromRef: string, toRef: string, cwd: string = this.repoRoot): Promise<string> {
    return this.exec(['diff', '--stat', `${fromRef}...${toRef}`], cwd);
  }
}
