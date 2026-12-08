import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentAssignment, AgentContext } from '@taskforge/shared';
import { BaseCliAdapter } from '../src/base-cli-adapter.js';
import { CodexAdapter } from '../src/codex-adapter.js';
import { ClaudeCodeAdapter } from '../src/claude-code-adapter.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createRepo(withGit = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-readonly-safety-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'committed\n');
  if (withGit) {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'initial']);
  }
  return dir;
}

class ScriptAdapter extends BaseCliAdapter {
  readonly id = 'safe-test';
  readonly name = 'Safety Test';
  readonly binaryName = process.execPath;
  constructor(private readonly script = 'console.log("Read-only answer");') { super(); }
  protected formatArgs(): string[] { return ['-e', this.script]; }
}

const assignment: AgentAssignment = {
  id: 'readonly-test', taskId: 'DIRECT', agentId: 'safe-test', role: 'researcher',
  objective: 'Explain the code', status: 'running',
};

function context(repo: string, extra: Partial<AgentContext> = {}): AgentContext {
  return {
    worktreePath: repo, assignment, directMode: true, mutationAllowed: false,
    task: { objective: assignment.objective, allowedScope: [], forbiddenChanges: [], acceptanceCriteria: [], dependencies: [] },
    ...extra,
  };
}

describe('read-only provider checkout safety', () => {
  it.each(['flag', 'wildcard', 'double-wildcard', 'report', 'review'] as const)(
    'preserves dirty files, index bytes, and HEAD under the %s constraint', async (policy) => {
      const repo = createRepo();
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'staged change\n');
      git(repo, ['add', 'tracked.txt']);
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'unstaged change\n');
      fs.writeFileSync(path.join(repo, 'untracked.txt'), 'user draft\n');
      const head = git(repo, ['rev-parse', 'HEAD']);
      const index = fs.readFileSync(path.join(repo, '.git', 'index'));
      const ctx = context(repo);
      if (policy !== 'flag') ctx.mutationAllowed = undefined;
      if (policy === 'wildcard') ctx.task.forbiddenChanges = ['*'];
      if (policy === 'double-wildcard') ctx.task.forbiddenChanges = ['**'];
      if (policy === 'report' || policy === 'review') {
        ctx.mutationAllowed = true; // The stricter contract must still win.
        ctx.task.completionMode = policy;
      }
      const result = await new ScriptAdapter().execute(assignment, ctx);
      expect(result.success).toBe(true);
      expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
      expect(fs.readFileSync(path.join(repo, '.git', 'index'))).toEqual(index);
      expect(git(repo, ['show', ':tracked.txt'])).toBe('staged change');
      expect(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('unstaged change\n');
      expect(fs.readFileSync(path.join(repo, 'untracked.txt'), 'utf8')).toBe('user draft\n');
      expect(git(repo, ['ls-files', 'untracked.txt'])).toBe('');
    },
  );

  it('fails a provider mutation without deleting user work or the evidence', async () => {
    const repo = createRepo();
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'original draft');
    fs.writeFileSync(path.join(repo, 'other.txt'), 'other user work');
    const head = git(repo, ['rev-parse', 'HEAD']);
    const result = await new ScriptAdapter(
      'require("node:fs").writeFileSync("untracked.txt", "provider edit"); console.log("done");',
    ).execute(assignment, context(repo));
    expect(result.success).toBe(false);
    expect(result.completionReason).toBe('ACCEPTANCE_NOT_MET');
    expect(result.message).toContain('Read-only execution changed repository state');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(fs.readFileSync(path.join(repo, 'other.txt'), 'utf8')).toBe('other user work');
    expect(fs.readFileSync(path.join(repo, 'untracked.txt'), 'utf8')).toBe('provider edit');
  });

  it('allows non-Git analysis and ignores generated TaskForge state', async () => {
    const plain = createRepo(false);
    expect((await new ScriptAdapter().execute(assignment, context(plain))).success).toBe(true);
    expect(fs.existsSync(path.join(plain, '.git'))).toBe(false);
    const repo = createRepo();
    const result = await new ScriptAdapter(
      'const fs=require("node:fs"); fs.mkdirSync(".taskforge", {recursive:true}); fs.writeFileSync(".taskforge/state.db", "runtime");',
    ).execute(assignment, context(repo));
    expect(result.success).toBe(true);
  });

  it.each(['--assume-unchanged', '--skip-worktree'])(
    'detects physical writes hidden from Git diff by %s without changing index flags', async (flag) => {
      const repo = createRepo();
      git(repo, ['update-index', flag, 'tracked.txt']);
      const index = fs.readFileSync(path.join(repo, '.git', 'index'));
      const result = await new ScriptAdapter(
        'require("node:fs").writeFileSync("tracked.txt", "hidden provider edit");',
      ).execute(assignment, context(repo));
      expect(result.success).toBe(false);
      expect(result.completionReason).toBe('ACCEPTANCE_NOT_MET');
      expect(fs.readFileSync(path.join(repo, '.git', 'index'))).toEqual(index);
      expect(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('hidden provider edit');
    },
  );

  it('detects physical content changes without executing configured Git clean filters', async () => {
    const repo = createRepo();
    const marker = path.join(repo, '.git', 'filter-called');
    const filter = path.join(repo, '.git', 'clean-filter.cjs');
    fs.writeFileSync(filter, [
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');`,
      'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("committed\\n"));',
    ].join('\n'));
    git(repo, ['config', 'filter.review.clean', `${process.execPath} ${filter}`]);
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'tracked.txt filter=review\n');
    git(repo, ['add', '.gitattributes']);
    git(repo, ['commit', '-m', 'configure filter']);
    fs.rmSync(marker, { force: true });
    const result = await new ScriptAdapter(
      'require("node:fs").writeFileSync("tracked.txt", "provider edit hidden by clean filter");',
    ).execute(assignment, context(repo));
    expect(result.success).toBe(false);
    expect(result.completionReason).toBe('ACCEPTANCE_NOT_MET');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('uses the same read-only contract for provider flags', () => {
    const ctx = context('/tmp/unused', { mutationAllowed: true });
    ctx.task.completionMode = 'review';
    const format = (adapter: unknown) => (adapter as { formatArgs: (prompt: string, ctx: AgentContext) => string[] }).formatArgs('prompt', ctx);
    expect(format(new CodexAdapter())).toContain('read-only');
    expect(format(new ClaudeCodeAdapter())).not.toContain('acceptEdits');
  });
});

describe('interrupted provider results', () => {
  it('does not commit or succeed when a timed-out provider exits gracefully with code zero', async () => {
    const repo = createRepo();
    const head = git(repo, ['rev-parse', 'HEAD']);
    const result = await new ScriptAdapter(
      'process.on("SIGTERM", () => process.exit(0)); require("node:fs").writeFileSync("partial.txt", "partial"); console.log("started"); setInterval(() => {}, 1000);',
    ).execute(assignment, context(repo, { mutationAllowed: true, timeoutMs: 1000 }));
    expect(result.normalizedOutcome?.processExitCode).toBe(0);
    expect(result.success).toBe(false);
    expect(result.message).toContain('timed out');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(repo, ['ls-files', 'partial.txt'])).toBe('');
    expect(fs.readFileSync(path.join(repo, 'partial.txt'), 'utf8')).toBe('partial');
  });

  it('never starts a provider when cancellation was already requested', async () => {
    const repo = createRepo();
    const controller = new AbortController();
    controller.abort();
    const result = await new ScriptAdapter(
      'require("node:fs").writeFileSync("should-not-exist.txt", "bad");',
    ).execute(assignment, context(repo, { abortSignal: controller.signal }));
    expect(result.success).toBe(false);
    expect(result.message).toContain('cancelled');
    expect(fs.existsSync(path.join(repo, 'should-not-exist.txt'))).toBe(false);
  });

  it('does not succeed or commit when a running provider exits zero after cancellation', async () => {
    const repo = createRepo();
    const head = git(repo, ['rev-parse', 'HEAD']);
    const controller = new AbortController();
    const result = await new ScriptAdapter([
      'process.on("SIGTERM", () => process.exit(0));',
      'require("node:fs").writeFileSync("partial.txt", "partial");',
      'console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"ready to cancel"}]}}));',
      'setInterval(() => {}, 1000);',
    ].join('\n')).execute(assignment, context(repo, {
      mutationAllowed: true, abortSignal: controller.signal,
      onActivity: (activity) => { if (activity === 'ready to cancel') controller.abort(); },
    }));
    expect(result.normalizedOutcome?.processExitCode).toBe(0);
    expect(result.success).toBe(false);
    expect(result.message).toContain('cancelled');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(repo, ['ls-files', 'partial.txt'])).toBe('');
  });
});
