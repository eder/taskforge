import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRegistry, FakeAgent } from '@taskforge/agents';
import { GitService } from '@taskforge/workspace';
import { DirectCheckpointManager } from '../src/direct-checkpoint.js';
import {
  DirectAgentRunner,
  DirectConversationMemory,
  type PendingCompetitiveEdit,
} from '../src/direct-agent-session.js';

const directories: string[] = [];

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-competitive-delivery-'));
  directories.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, contents: string) => fs.writeFileSync(path.join(root, file), contents);
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  git('init', '-b', 'main');
  git('config', 'user.name', 'TaskForge Test');
  git('config', 'user.email', 'test@taskforge.local');
  write('.gitignore', '.taskforge/\n');
  write('a.txt', 'base A\n');
  write('b.txt', 'base B\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const baseCommit = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'candidate');
  write('a.txt', 'candidate A\n');
  git('commit', '-am', 'first candidate commit');
  write('b.txt', 'candidate B\n');
  git('commit', '-am', 'second candidate commit');
  const commitHash = git('rev-parse', 'HEAD');
  git('checkout', 'main');
  const gitService = new GitService(root);
  const checkpoints = new DirectCheckpointManager(root, gitService);
  const registry = new AgentRegistry(false);
  const runner = new DirectAgentRunner({
    repoRoot: root,
    agentRegistry: registry,
    memory: new DirectConversationMemory(),
    gitService,
    checkpointManager: checkpoints,
  });
  const pending: PendingCompetitiveEdit = {
    id: 'competitive-test', prompt: 'update A and B', baseCommit,
    candidates: [{
      index: 1, taskId: 'COMPETE-1', assignmentId: 'test-1', agentId: 'test', agentName: 'Test',
      success: true, worktreePath: root, branchName: 'candidate', baseCommit, commitHash,
      filesChanged: ['a.txt', 'b.txt'], diffStat: '2 files changed', response: 'updated A and B',
      durationMs: 1, checkPassed: true,
    }],
  };
  return { root, git, write, read, baseCommit, gitService, checkpoints, registry, runner, pending };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Competitive delivery safety', () => {
  it.each(['clean', 'smudge'])('refuses %s filters before applying or overwriting user bytes', async (filter) => {
    const s = createFixture();
    s.git('config', `filter.normalize.${filter}`, 'tr a-z A-Z');
    s.write('.git/info/attributes', 'a.txt filter=normalize\n');
    s.write('a.txt', 'user unsaved bytes\n');
    const index = s.git('write-tree');

    const result = await s.runner.applyCompetitiveFiles(s.pending, [{ file: 'a.txt', candidateIndex: 1 }]);

    expect(result).toContain('filter=normalize');
    expect(result).toContain('were not applied');
    expect(s.read('a.txt')).toBe('user unsaved bytes\n');
    expect(s.git('write-tree')).toBe(index);
    expect(s.checkpoints.list()).toHaveLength(0);
  });

  it('rejects clean text normalization while allowing unchanged LF text', async () => {
    const s = createFixture();
    s.write('.git/info/attributes', 'a.txt text=auto\n');
    s.write('a.txt', 'user CRLF bytes\r\n');
    expect(await s.checkpoints.capture('CRLF', 'test')).toBeUndefined();
    expect(s.checkpoints.getLastCaptureError()).toContain('raw bytes');
    expect(s.read('a.txt')).toBe('user CRLF bytes\r\n');

    s.write('a.txt', 'user LF bytes\n');
    const checkpoint = await s.checkpoints.capture('LF', 'test');
    expect(checkpoint).toBeDefined();
    s.write('a.txt', 'candidate\n');
    expect((await s.checkpoints.restoreLatest()).success).toBe(true);
    expect(s.read('a.txt')).toBe('user LF bytes\n');
  });

  it('keeps the recovery checkpoint if a candidate introduces a smudge filter', async () => {
    const s = createFixture();
    s.write('a.txt', 'user unsaved bytes\n');
    const checkpoint = await s.checkpoints.capture('before candidate', 'test');
    s.write('a.txt', 'candidate bytes\n');
    s.git('config', 'filter.normalize.smudge', 'tr a-z A-Z');
    s.write('.git/info/attributes', 'a.txt filter=normalize\n');

    const result = await s.checkpoints.restoreLatest();

    expect(result.success).toBe(false);
    expect(result.error).toContain('filter=normalize');
    expect(s.read('a.txt')).toBe('candidate bytes\n');
    expect(s.checkpoints.getLatest()?.id).toBe(checkpoint!.id);
    s.write('.git/info/attributes', 'a.txt -filter\n');
    expect((await s.checkpoints.restoreLatest()).success).toBe(true);
    expect(s.read('a.txt')).toBe('user unsaved bytes\n');
  });

  it('does not start a direct writer or pipeline when a checkpoint is refused', async () => {
    const s = createFixture();
    const writer = new FakeAgent('writer', 'Writer');
    const reviewer = new FakeAgent('reviewer', 'Reviewer');
    s.registry.register(writer);
    s.registry.register(reviewer);
    s.git('config', 'filter.normalize.smudge', 'tr a-z A-Z');
    s.write('.git/info/attributes', 'a.txt filter=normalize\n');

    const direct = await s.runner.runAgents(['writer'], 'Implement a change to a.txt');
    const pipeline = await s.runner.runPipeline(['writer', 'reviewer'], 'Implement a change to a.txt');

    expect(direct.formatted).toContain('without a lossless checkpoint');
    expect(pipeline.formatted).toContain('without a lossless checkpoint');
    expect(writer.executedAssignments).toHaveLength(0);
    expect(reviewer.executedAssignments).toHaveLength(0);
    expect(s.read('a.txt')).toBe('base A\n');
  });

  it.each([false, true])('preserves existing direct writes in a workspace without a HEAD (Git initialized: %s)', async (initializeGit) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-direct-no-head-'));
    directories.push(root);
    if (initializeGit) execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    const registry = new AgentRegistry(false);
    const writer = new FakeAgent('writer', 'Writer', [{ writeFile: { path: 'a.txt', content: 'new file\n' } }]);
    registry.register(writer);
    const checkpoints = new DirectCheckpointManager(root);
    const runner = new DirectAgentRunner({
      repoRoot: root, agentRegistry: registry, memory: new DirectConversationMemory(), checkpointManager: checkpoints,
    });

    const result = await runner.runAgents(['writer'], 'Implement a new a.txt file');

    expect(checkpoints.getLastCaptureError()).toBeUndefined();
    expect(writer.executedAssignments).toHaveLength(1);
    expect(result.outcomes).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('new file\n');
  });

  it('refuses checkout EOL conversion and preserves tracked TaskForge configuration without checkpointing runtime files', async () => {
    const s = createFixture();
    s.git('config', 'core.autocrlf', 'true');
    expect(await s.checkpoints.capture('EOL conversion', 'test')).toBeUndefined();
    expect(s.checkpoints.getLastCaptureError()).toContain('EOL conversion');
    s.git('config', 'core.autocrlf', 'false');
    fs.mkdirSync(path.join(s.root, '.taskforge'));
    s.write('.taskforge/config.yaml', 'setting: original\n');
    s.git('add', '-f', '.taskforge/config.yaml');
    s.git('commit', '-m', 'project configuration');
    s.write('.taskforge/config.yaml', 'setting: user\n');
    s.write('.taskforge/runtime.log', 'keep runtime data\n');
    const configurationCheckpoint = await s.checkpoints.capture('configuration', 'test');
    expect(configurationCheckpoint, s.checkpoints.getLastCaptureError()).toBeDefined();
    s.write('.taskforge/config.yaml', 'setting: candidate\n');
    expect((await s.checkpoints.restoreLatest()).success).toBe(true);
    expect(s.read('.taskforge/config.yaml')).toBe('setting: user\n');
    expect(s.read('.taskforge/runtime.log')).toBe('keep runtime data\n');
  });

  it('validates executable modes and preserves symlink targets in raw checkpoints', async () => {
    const s = createFixture();
    s.write('script.sh', '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(s.root, 'script.sh'), 0o755);
    fs.symlinkSync('a.txt', path.join(s.root, 'source-link'));
    const checkpoint = await s.checkpoints.capture('modes and links', 'test');
    expect(checkpoint).toBeDefined();
    fs.chmodSync(path.join(s.root, 'script.sh'), 0o644);
    fs.unlinkSync(path.join(s.root, 'source-link'));
    fs.symlinkSync('b.txt', path.join(s.root, 'source-link'));

    expect((await s.checkpoints.restoreLatest()).success).toBe(true);
    expect(fs.statSync(path.join(s.root, 'script.sh')).mode & 0o100).toBe(0o100);
    expect(fs.readlinkSync(path.join(s.root, 'source-link'))).toBe('a.txt');

    s.git('add', 'script.sh');
    s.git('commit', '-m', 'track executable');
    s.git('config', 'core.filemode', 'false');
    fs.chmodSync(path.join(s.root, 'script.sh'), 0o644);
    expect(await s.checkpoints.capture('unrepresentable mode', 'test')).toBeUndefined();
    expect(s.checkpoints.getLastCaptureError()).toContain('file mode');
  });

  it('applies the complete verified candidate across multiple commits without committing the user branch', async () => {
    const s = createFixture();
    const result = await s.runner.applyCompetitiveCandidate(s.pending, 1);

    expect(result).toContain('Applied candidate');
    expect(s.read('a.txt')).toBe('candidate A\n');
    expect(s.read('b.txt')).toBe('candidate B\n');
    expect(s.git('write-tree')).toBe(s.git('rev-parse', 'candidate^{tree}'));
    expect(s.git('rev-parse', 'HEAD')).toBe(s.baseCommit);
    expect((await s.checkpoints.restoreLatest()).success).toBe(true);
    expect(s.read('a.txt')).toBe('base A\n');
    expect(s.read('b.txt')).toBe('base B\n');
    expect(s.git('status', '--porcelain')).toBe('');
  });

  it('validates every hybrid selection before overwriting existing staged and unstaged work', async () => {
    const s = createFixture();
    s.write('a.txt', 'user staged A\n');
    s.git('add', 'a.txt');
    s.write('a.txt', 'user unstaged A\n');
    const index = s.git('write-tree');

    const result = await s.runner.applyCompetitiveFiles(s.pending, [
      { file: 'a.txt', candidateIndex: 1 },
      { file: 'missing.txt', candidateIndex: 1 },
    ]);

    expect(result).toContain('Could not apply hybrid file picks');
    expect(s.read('a.txt')).toBe('user unstaged A\n');
    expect(s.git('write-tree')).toBe(index);
    expect(s.checkpoints.list()).toHaveLength(0);
  });

  it('rolls back partial hybrid application including staged state and unusual untracked filenames', async () => {
    const s = createFixture();
    s.write('a.txt', 'user staged A\n');
    s.git('add', 'a.txt');
    s.write('a.txt', 'user unstaged A\n');
    s.write('notas ação\n.txt', 'existing notes\n');
    const index = s.git('write-tree');
    const status = s.git('status', '--porcelain', '-z');
    const exec = s.gitService.exec.bind(s.gitService);
    vi.spyOn(s.gitService, 'exec').mockImplementation(async (args, cwd) => {
      if (args[0] === '--literal-pathspecs' && args[1] === 'checkout' && args.at(-1) === 'b.txt') {
        s.write('nova ação\n.txt', 'partial output\n');
        fs.symlinkSync('missing-target', path.join(s.root, 'dangling-link'));
        throw new Error('simulated failure during second file');
      }
      return exec(args, cwd);
    });

    const result = await s.runner.applyCompetitiveFiles(s.pending, [
      { file: 'a.txt', candidateIndex: 1 }, { file: 'b.txt', candidateIndex: 1 },
    ]);

    expect(result).toContain('working tree and staged changes were restored');
    expect(s.read('a.txt')).toBe('user unstaged A\n');
    expect(s.read('b.txt')).toBe('base B\n');
    expect(s.read('notas ação\n.txt')).toBe('existing notes\n');
    expect(fs.existsSync(path.join(s.root, 'nova ação\n.txt'))).toBe(false);
    expect(fs.lstatSync(path.join(s.root, 'dangling-link'), { throwIfNoEntry: false })).toBeUndefined();
    expect(s.git('write-tree')).toBe(index);
    expect(s.git('status', '--porcelain', '-z')).toBe(status);
    expect(s.checkpoints.list()).toHaveLength(0);
  });

  it('retains the checkpoint if a Git index lock prevents rollback and permits recovery afterward', async () => {
    const s = createFixture();
    s.write('a.txt', 'user work\n');
    const exec = s.gitService.exec.bind(s.gitService);
    const lock = path.join(s.root, '.git/index.lock');
    vi.spyOn(s.gitService, 'exec').mockImplementation(async (args, cwd) => {
      if (args[0] === '--literal-pathspecs' && args[1] === 'checkout' && args.at(-1) === 'b.txt') {
        fs.writeFileSync(lock, '');
      }
      return exec(args, cwd);
    });

    const result = await s.runner.applyCompetitiveFiles(s.pending, [
      { file: 'a.txt', candidateIndex: 1 }, { file: 'b.txt', candidateIndex: 1 },
    ]);

    expect(result).toContain('Rollback failed');
    const checkpoint = s.checkpoints.getLatest();
    expect(checkpoint).toBeDefined();
    expect(result).toContain(checkpoint!.id);
    expect(s.git('rev-parse', checkpoint!.refName)).toBe(checkpoint!.commitHash);
    fs.rmSync(lock);
    expect((await s.checkpoints.restoreLatest()).success).toBe(true);
    expect(s.read('a.txt')).toBe('user work\n');
  });

  it('restores the current checkout and index when a cumulative candidate conflicts', async () => {
    const s = createFixture();
    s.write('a.txt', 'later human commit\n');
    s.git('commit', '-am', 'human advanced');
    const currentHead = s.git('rev-parse', 'HEAD');
    s.write('notes.txt', 'preserved user notes\n');

    const result = await s.runner.applyCompetitiveCandidate(s.pending, 1);

    expect(result).toContain('working tree and staged changes were restored');
    expect(s.read('a.txt')).toBe('later human commit\n');
    expect(s.read('b.txt')).toBe('base B\n');
    expect(s.read('notes.txt')).toBe('preserved user notes\n');
    expect(s.git('rev-parse', 'HEAD')).toBe(currentHead);
    expect(s.git('diff', '--cached')).toBe('');
    expect(s.git('diff', '--name-only', '--diff-filter=U')).toBe('');
    expect(s.checkpoints.list()).toHaveLength(0);
  });

  it('leaves the user\'s existing resolved cherry-pick untouched', async () => {
    const s = createFixture();
    s.write('a.txt', 'human commit\n');
    s.git('commit', '-am', 'human advanced');
    expect(() => s.git('cherry-pick', 'candidate~1')).toThrow();
    s.write('a.txt', 'human conflict resolution\n');
    s.git('add', 'a.txt');
    const cherryPickHead = s.git('rev-parse', 'CHERRY_PICK_HEAD');
    const index = s.git('write-tree');

    const result = await s.runner.applyCompetitiveCandidate(s.pending, 1);

    expect(result).toContain('existing Git operation');
    expect(s.git('rev-parse', 'CHERRY_PICK_HEAD')).toBe(cherryPickHead);
    expect(s.git('write-tree')).toBe(index);
    expect(s.read('a.txt')).toBe('human conflict resolution\n');
    expect(s.checkpoints.list()).toHaveLength(0);
  });
});
