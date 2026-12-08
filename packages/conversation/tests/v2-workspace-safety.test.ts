import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitService } from '@taskforge/workspace';
import { getDefaultConfig, type TaskForgeConfig } from '@taskforge/shared';
import { AgentRegistry } from '@taskforge/agents';
import { TaskForgeDatabase } from '@taskforge/persistence';
import { RunOrchestrator } from '@taskforge/scheduler';
import { AgenticShell } from '../src/v2/agentic-shell.js';
import { PolicyGate } from '../src/v2/policy-gate.js';
import { createLocalWorkspaceTools } from '../src/v2/tools-local.js';
import { parseReadOnlyCommand } from '../src/v2/read-only-command.js';
import { createWorktreeAndDeliveryTools } from '../src/v2/tools-worktree.js';

describe('v2 deterministic workspace safety', () => {
  let temp: string;
  let repo: string;
  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-v2-safety-'));
    repo = path.join(temp, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'file.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'initial'], { cwd: repo });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it.each([
    'git branch -D main',
    'git branch new-branch',
    'git diff --output=changed.txt',
    'git log --output=changed.txt',
    'git show --ext-diff',
    'git diff --textconv',
    'ls\ntouch marker',
    'ls\r\ntouch marker',
    'git status; touch marker',
    'ls $(touch marker)',
    'ls `touch marker`',
    'git -c core.pager=touch log',
  ])('requires approval for %s', (command) => {
    const tool = createLocalWorkspaceTools(new GitService(repo)).find(
      (t) => t.name === 'run_shell',
    )!;
    const decision = new PolicyGate(repo).evaluate(tool, {
      id: 'test',
      name: tool.name,
      args: { command },
    });
    expect(decision.decision).toBe('ask');
    expect(parseReadOnlyCommand(command)).toBeUndefined();
  });

  it('executes approved inspection without launching the configured shell', async () => {
    vi.stubEnv('SHELL', path.join(temp, 'not-a-shell'));
    const tool = createLocalWorkspaceTools(new GitService(repo)).find(
      (t) => t.name === 'run_shell',
    )!;
    for (const command of [
      'git status -sb',
      'git branch --list',
      'git log -n 1 --oneline',
      'git diff --stat',
      'ls -la',
    ]) {
      expect(
        new PolicyGate(repo).evaluate(tool, { id: 'test', name: tool.name, args: { command } })
          .decision,
      ).toBe('allow');
      expect((await tool.execute({ command }, { repoRoot: repo })).ok).toBe(true);
    }
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' })).toBe(
      '',
    );
  });

  it('never invokes configured external diff programs during an approved read', async () => {
    const external = path.join(temp, 'external-diff.sh');
    const marker = path.join(temp, 'external-ran');
    fs.writeFileSync(external, '#!/bin/sh\ntouch "$TF_REVIEW_MARKER"\n', { mode: 0o755 });
    vi.stubEnv('TF_REVIEW_MARKER', marker);
    execFileSync('git', ['config', 'diff.external', external], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'file.txt'), 'changed\n');
    const tool = createLocalWorkspaceTools(new GitService(repo)).find(
      (t) => t.name === 'run_shell',
    )!;
    const result = await tool.execute({ command: 'git diff' }, { repoRoot: repo });
    expect(result.ok).toBe(true);
    expect(result.output).toContain('+changed');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('treats git inspection refs as data rather than Git command options', async () => {
    const tool = createLocalWorkspaceTools(new GitService(repo)).find(
      (t) => t.name === 'git_inspect',
    )!;
    const result = await tool.execute(
      { action: 'log', branch: '--output=unexpected.txt' },
      { repoRoot: repo },
    );
    expect(result.ok).toBe(false);
    expect(fs.existsSync(path.join(repo, 'unexpected.txt'))).toBe(false);
    expect(
      (await tool.execute({ action: 'log', branch: 'main' }, { repoRoot: repo })).output,
    ).toContain('initial');
  });

  it('disables Git callbacks in tools, coordinator context, and the status banner', async () => {
    const callback = path.join(temp, 'git-callback.sh');
    const marker = path.join(temp, 'git-callback-ran');
    fs.writeFileSync(callback, '#!/bin/sh\ntouch "$TF_REVIEW_MARKER"\ncat\n', { mode: 0o755 });
    vi.stubEnv('TF_REVIEW_MARKER', marker);
    execFileSync('git', ['config', 'core.fsmonitor', callback], { cwd: repo });
    execFileSync('git', ['config', 'filter.review.clean', callback], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=review\n');
    fs.writeFileSync(path.join(repo, 'file.txt'), 'changed\n');
    const tools = createLocalWorkspaceTools(new GitService(repo));
    const inspect = tools.find((tool) => tool.name === 'git_inspect')!;
    for (const action of ['repo_info', 'status', 'diff']) {
      expect((await inspect.execute({ action }, { repoRoot: repo })).ok).toBe(true);
    }
    const runShell = tools.find((tool) => tool.name === 'run_shell')!;
    for (const command of ['git status -sb', 'git diff']) {
      expect((await runShell.execute({ command }, { repoRoot: repo })).ok).toBe(true);
    }

    const db = new TaskForgeDatabase(':memory:');
    const shell = new AgenticShell({
      repoRoot: repo,
      config: getDefaultConfig(),
      database: db,
      agentRegistry: new AgentRegistry(false),
      output: new PassThrough(),
      modelClient: {
        id: 'safe-context',
        async describe() {
          return { provider: 'test', model: 'test', ready: true };
        },
        async generateTurn() {
          return { text: 'Inspected', toolCalls: [], providerLabel: 'test' };
        },
      },
    });
    try {
      await shell.renderBanner();
      await shell.handleInput('Inspect the workspace state.');
      await shell.handleInput('/status');
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      shell.close();
      db.close();
    }
  });

  it('rejects creating files outside the workspace through an existing parent symlink', async () => {
    const outside = path.join(temp, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(repo, 'linked'), 'dir');
    const tool = createLocalWorkspaceTools(new GitService(repo)).find(
      (t) => t.name === 'write_file',
    )!;
    await expect(
      tool.execute({ path: 'linked/new/file.txt', content: 'escape' }, { repoRoot: repo }),
    ).rejects.toThrow(/escapes/);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(
      (await tool.execute({ path: 'src/new.txt', content: 'inside' }, { repoRoot: repo })).ok,
    ).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'src/new.txt'), 'utf8')).toBe('inside');
  });

  it.each([
    { maxParallel: 1, expectedGlobal: 1, expectedAgent: 1 },
    { maxParallel: 6, expectedGlobal: 6, expectedAgent: 6 },
    { maxParallel: undefined, expectedGlobal: 3, expectedAgent: undefined },
  ])(
    'keeps concurrency limits explicit: $maxParallel',
    async ({ maxParallel, expectedGlobal, expectedAgent }) => {
      const config = getDefaultConfig();
      config.execution.maxParallelTasks = 3;
      let dispatchedConfig: TaskForgeConfig | undefined;
      const unused = (): never => {
        throw new Error('unused dependency');
      };
      const tool = createWorktreeAndDeliveryTools({
        repoRoot: repo,
        getConfig: () => config,
        gitService: new GitService(repo),
        getDb: unused,
        getDeliveryService: unused,
        getGitHubWorkflowService: unused,
        buildOrchestrator: (nextConfig) => {
          dispatchedConfig = nextConfig;
          throw new Error('configuration captured before dispatch');
        },
      }).find((t) => t.name === 'dispatch_worktree_tasks')!;
      await expect(
        tool.execute(
          {
            goal: 'Make changes with the configured concurrency',
            maxParallel,
            fakeFallback: true,
            tasks: Array.from({ length: 4 }, (_, i) => ({
              title: `Task ${i}`,
              description: `Update file ${i}`,
              scope: [`file-${i}.txt`],
            })),
          },
          { repoRoot: repo },
        ),
      ).rejects.toThrow('configuration captured');
      expect(dispatchedConfig?.execution.maxParallelTasks).toBe(expectedGlobal);
      for (const [id, agent] of Object.entries(dispatchedConfig!.agents)) {
        expect(agent.maxParallel).toBe(expectedAgent ?? config.agents[id].maxParallel);
      }
      expect(config.execution.maxParallelTasks).toBe(3);
    },
  );

  it.each(['ls test', 'echo test'])(
    'never skips baseline checks after the inspection %s',
    async (command) => {
      fs.mkdirSync(path.join(repo, 'test'));
      fs.writeFileSync(path.join(repo, 'test', '.keep'), '');
      fs.writeFileSync(
        path.join(repo, 'package.json'),
        JSON.stringify({ scripts: { test: 'exit 1' } }),
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-qm', 'test project'], { cwd: repo });
      const run = vi
        .spyOn(RunOrchestrator.prototype, 'run')
        .mockRejectedValue(new Error('dispatch observed'));
      const db = new TaskForgeDatabase(':memory:');
      let turn = 0;
      const shell = new AgenticShell({
        repoRoot: repo,
        config: getDefaultConfig(),
        database: db,
        agentRegistry: new AgentRegistry(false),
        output: new PassThrough(),
        autoApprove: true,
        modelClient: {
          id: 'baseline-regression',
          async describe() {
            return { provider: 'test', model: 'test', ready: true };
          },
          async generateTurn() {
            const toolCalls =
              turn++ === 0
                ? [{ id: 'inspect', name: 'run_shell', args: { command } }]
                : turn === 2
                  ? [
                      {
                        id: 'dispatch',
                        name: 'dispatch_worktree_tasks',
                        args: {
                          goal: 'Implement change',
                          fakeFallback: true,
                          tasks: [
                            { title: 'Change', description: 'Update file', scope: ['file.txt'] },
                          ],
                        },
                      },
                    ]
                  : [];
            return { text: toolCalls.length ? '' : 'Done', toolCalls, providerLabel: 'test' };
          },
        },
      });
      try {
        await shell.handleInput('Inspect the project, then dispatch the task.');
        expect(run).toHaveBeenCalledOnce();
        expect(run.mock.calls[0][1]?.skipPreflight).not.toBe(true);
      } finally {
        shell.close();
        db.close();
      }
    },
  );
});
