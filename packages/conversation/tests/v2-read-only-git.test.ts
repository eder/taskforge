import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProcessRunner } from '@taskforge/execution';
import { AgentRegistry } from '@taskforge/agents';
import { AgenticShell } from '../src/v2/agentic-shell.js';
import { prepareReadOnlyGit } from '../src/v2/read-only-git.js';

describe('read-only Git configuration', () => {
  let temp: string;
  let repo: string;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function initRepo(cwd: string): void {
    fs.mkdirSync(cwd);
    git(cwd, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(cwd, 'file.txt'), 'base\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'initial');
  }

  function sentinel(name: string, output = 'cat'): { command: string; marker: string } {
    const marker = path.join(temp, `${name}.ran`);
    const command = path.join(temp, `${name}.sh`);
    fs.writeFileSync(command, `#!/bin/sh\nprintf ran > '${marker}'\n${output}\n`, { mode: 0o755 });
    return { command, marker };
  }

  async function inspect(...args: string[]): Promise<string> {
    const prepared = await prepareReadOnlyGit(repo);
    const result = await ProcessRunner.run({
      command: 'git',
      args: [...prepared.args, ...args],
      cwd: repo,
      env: prepared.env,
    });
    expect(result.timedOut).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout;
  }

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-read-only-git-'));
    repo = path.join(temp, 'repo');
    initRepo(repo);
  });

  afterEach(() => {
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it('handles a repository without filters and preserves a useful diff', async () => {
    fs.writeFileSync(path.join(repo, 'file.txt'), 'next\n');
    const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'));
    const prepared = await prepareReadOnlyGit(repo);
    expect(prepared.env).toEqual({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
    expect(await inspect('status', '--porcelain', '--ignore-submodules=dirty')).toContain(
      ' M file.txt',
    );
    const diff = await inspect(
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=dirty',
    );
    expect(diff).toContain('-base\n+next');
    expect(fs.readFileSync(path.join(repo, '.git', 'index'))).toEqual(indexBefore);
  });

  it('disables the fsmonitor hook for discovery and status', async () => {
    const hook = sentinel('fsmonitor', 'printf "token\\0"');
    git(repo, 'config', 'core.fsmonitor', hook.command);
    fs.writeFileSync(path.join(repo, 'file.txt'), 'next\n');

    await prepareReadOnlyGit(repo);
    expect(fs.existsSync(hook.marker)).toBe(false);
    expect(await inspect('status', '--porcelain', '--ignore-submodules=dirty')).toContain(
      ' M file.txt',
    );
    expect(fs.existsSync(hook.marker)).toBe(false);

    // Prove the fixture is executable and the unguarded command would run it.
    git(repo, 'status', '--porcelain');
    expect(fs.existsSync(hook.marker)).toBe(true);
  });

  it.each(['clean', 'process'] as const)(
    'disables a required %s filter without losing the diff',
    async (kind) => {
      const filter = sentinel(kind, kind === 'process' ? 'exit 1' : 'cat');
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=example.driver\n');
      git(repo, 'config', `filter.example.driver.${kind}`, filter.command);
      git(repo, 'config', 'filter.example.driver.required', 'true');
      fs.writeFileSync(path.join(repo, 'file.txt'), 'next\n');

      await prepareReadOnlyGit(repo);
      expect(fs.existsSync(filter.marker)).toBe(false);
      const diff = await inspect(
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=dirty',
      );
      expect(diff).toContain('-base\n+next');
      expect(fs.existsSync(filter.marker)).toBe(false);
      expect(await inspect('status', '--porcelain', '--ignore-submodules=dirty')).toContain(
        ' M file.txt',
      );
      expect(fs.existsSync(filter.marker)).toBe(false);

      // Even --no-ext-diff/--no-textconv do not disable content conversion filters.
      try {
        git(repo, 'diff', '--no-ext-diff', '--no-textconv');
      } catch {
        // The deliberately invalid process filter exits during its protocol handshake.
      }
      expect(fs.existsSync(filter.marker)).toBe(true);
    },
  );

  it('discovers included filter configuration and treats driver names as data', async () => {
    const filter = sentinel('included');
    const include = path.join(temp, 'included.config');
    const injectedMarker = path.join(temp, 'driver-name.ran');
    git(
      repo,
      'config',
      '--file',
      include,
      `filter.driver; touch ${injectedMarker}; #.clean`,
      filter.command,
    );
    git(repo, 'config', '--file', include, 'filter.example.driver.clean', filter.command);
    git(repo, 'config', '--file', include, 'filter.example.driver.required', 'true');
    git(repo, 'config', 'include.path', include);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=example.driver\n');
    fs.writeFileSync(path.join(repo, 'file.txt'), 'next\n');

    expect(
      await inspect('diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'),
    ).toContain('+next');
    expect(fs.existsSync(filter.marker)).toBe(false);
    expect(fs.existsSync(injectedMarker)).toBe(false);
  });

  it('does not inspect a submodule worktree even when its config requests it', async () => {
    const source = path.join(temp, 'submodule-source');
    initRepo(source);
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'child');
    git(repo, 'commit', '-qam', 'add child');
    const child = path.join(repo, 'child');
    const filter = sentinel('submodule-clean');
    git(child, 'config', 'filter.child.clean', filter.command);
    git(child, 'config', 'filter.child.required', 'true');
    fs.writeFileSync(path.join(child, '.gitattributes'), '*.txt filter=child\n');
    fs.writeFileSync(path.join(child, 'file.txt'), 'next\n');
    git(repo, 'config', 'submodule.child.ignore', 'none');
    git(repo, 'config', 'diff.submodule', 'diff');
    git(repo, 'config', 'status.submoduleSummary', 'true');

    expect(await inspect('status', '--porcelain', '--ignore-submodules=dirty')).toBe('');
    expect(
      await inspect('diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'),
    ).toBe('');
    expect(fs.existsSync(filter.marker)).toBe(false);

    // Commit a change safely; the parent must still report the changed gitlink.
    git(child, '-c', 'filter.child.clean=', '-c', 'filter.child.required=false', 'add', 'file.txt');
    git(
      child,
      '-c',
      'filter.child.clean=',
      '-c',
      'filter.child.required=false',
      'commit',
      '-qm',
      'update child',
    );
    expect(fs.existsSync(filter.marker)).toBe(false);
    expect(await inspect('status', '--porcelain', '--ignore-submodules=dirty')).toContain(
      ' M child',
    );
    expect(
      await inspect('diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'),
    ).toContain('+Subproject commit');
    expect(fs.existsSync(filter.marker)).toBe(false);

    // Make the positive control inspect content deterministically. A clean child
    // may reuse its index stat cache and never invoke the configured filter.
    fs.writeFileSync(path.join(child, 'file.txt'), 'last\n');
    fs.utimesSync(path.join(child, 'file.txt'), new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
    git(repo, 'status', '--porcelain');
    expect(fs.existsSync(filter.marker)).toBe(true);
  });

  it('fails closed when configuration discovery fails', async () => {
    fs.appendFileSync(path.join(repo, '.git', 'config'), '\n[invalid section\n');
    await expect(prepareReadOnlyGit(repo)).rejects.toThrow(
      'Cannot safely inspect Git configuration',
    );
  });

  it('does not trigger fsmonitor during /health or /dash inspections in AgenticShell', async () => {
    const hook = sentinel('shell-fsmonitor', 'printf "token\\0"');
    git(repo, 'config', 'core.fsmonitor', hook.command);
    fs.writeFileSync(path.join(repo, 'file.txt'), 'next\n');

    const shell = new AgenticShell({
      repoRoot: repo,
      freshSession: true,
      agentRegistry: new AgentRegistry(false),
      modelClient: {
        id: 'test-model',
        async describe() {
          return { provider: 'test', model: 'test', ready: true };
        },
        async generateTurn() {
          return { text: 'ok', toolCalls: [], providerLabel: 'test' };
        },
      },
    });
    try {
      const health = await shell.handleInput('/health');
      const dash = await shell.handleInput('/dash');
      expect(health).toContain('TaskForge System Health');
      expect(dash).toContain('TASKFORGE');
      expect(fs.existsSync(hook.marker)).toBe(false);
    } finally {
      shell.close();
    }
  });
});
