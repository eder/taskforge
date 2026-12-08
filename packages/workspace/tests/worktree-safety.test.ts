import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { WorktreeManager } from '../src/worktree-manager.js';

const directories: string[] = [];

function createRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-worktree-safety-'));
  directories.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, contents: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'TaskForge Test');
  git('config', 'user.email', 'test@taskforge.local');
  write('.gitignore', 'node_modules/\n.taskforge/\n');
  return { root, git, write };
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Worktree isolation and cleanup safety', () => {
  it('resolves scoped and unscoped workspace dependencies and local executables from the candidate', async () => {
    const { root, git, write } = createRepo();
    write('packages/scoped/package.json', '{"name":"@demo/scoped","main":"index.cjs"}');
    write('packages/scoped/index.cjs', 'module.exports = "original scoped:" + require("unscoped");');
    write('packages/unscoped/package.json', '{"name":"unscoped","main":"index.cjs"}');
    write('packages/unscoped/index.cjs', 'module.exports = "original unscoped";');
    write('packages/tool/package.json', '{"name":"workspace-tool","bin":"cli.cjs"}');
    write('packages/tool/cli.cjs', '#!/usr/bin/env node\nconsole.log("original tool");');
    fs.chmodSync(path.join(root, 'packages/tool/cli.cjs'), 0o755);
    write('apps/app/main.cjs', 'console.log(require("@demo/scoped")); console.log(require("unscoped")); console.log(require("@vendor/external"));');
    git('add', '.');
    git('commit', '-m', 'initial workspace');

    write('node_modules/.pnpm/external/node_modules/@vendor/external/package.json', '{"main":"index.cjs"}');
    write('node_modules/.pnpm/external/node_modules/@vendor/external/index.cjs', 'module.exports = "shared external";');
    const link = (target: string, name: string) => {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.symlinkSync(path.join(root, target), path.join(root, name));
    };
    for (const modules of ['node_modules', 'apps/app/node_modules']) {
      link('packages/scoped', `${modules}/@demo/scoped`);
      link('packages/unscoped', `${modules}/unscoped`);
      link('node_modules/.pnpm/external/node_modules/@vendor/external', `${modules}/@vendor/external`);
    }
    link('packages/unscoped', 'packages/scoped/node_modules/unscoped');
    link('packages/tool', 'node_modules/workspace-tool');
    link('packages/tool/cli.cjs', 'node_modules/.bin/local-tool');
    write('node_modules/.bin/local-shim', '#!/bin/sh\nexec node "$(dirname "$0")/../workspace-tool/cli.cjs"\n');
    fs.chmodSync(path.join(root, 'node_modules/.bin/local-shim'), 0o755);

    const manager = new WorktreeManager(root, '.taskforge/worktrees', [
      'node_modules', 'packages/*/node_modules', 'apps/*/node_modules',
    ]);
    const wt = await manager.createWorktree('TASK-1', 'assignment-1', git('rev-parse', 'HEAD'));
    fs.writeFileSync(path.join(wt.path, 'packages/scoped/index.cjs'), 'module.exports = "candidate scoped:" + require("unscoped");');
    fs.writeFileSync(path.join(wt.path, 'packages/unscoped/index.cjs'), 'module.exports = "candidate unscoped";');
    fs.writeFileSync(path.join(wt.path, 'packages/tool/cli.cjs'), '#!/usr/bin/env node\nconsole.log("candidate tool");');

    const output = execFileSync(process.execPath, ['apps/app/main.cjs'], { cwd: wt.path, encoding: 'utf8' });
    expect(output.trim().split('\n')).toEqual([
      'candidate scoped:candidate unscoped', 'candidate unscoped', 'shared external',
    ]);
    expect(fs.realpathSync(path.join(wt.path, 'apps/app/node_modules/@demo/scoped'))).toBe(fs.realpathSync(path.join(wt.path, 'packages/scoped')));
    expect(fs.realpathSync(path.join(wt.path, 'apps/app/node_modules/@vendor/external'))).toBe(
      fs.realpathSync(path.join(root, 'apps/app/node_modules/@vendor/external')),
    );
    for (const bin of ['local-tool', 'local-shim']) {
      expect(execFileSync(path.join(wt.path, 'node_modules/.bin', bin), [], { cwd: wt.path, encoding: 'utf8' }).trim()).toBe('candidate tool');
    }
    expect(fs.readFileSync(path.join(root, 'packages/unscoped/index.cjs'), 'utf8')).toContain('original unscoped');
    await manager.removeWorktree('TASK-1', 'assignment-1', true);
    expect(fs.existsSync(path.join(root, 'node_modules/.pnpm/external/node_modules/@vendor/external/index.cjs'))).toBe(true);
  });

  it('preserves a dirty worktree, its branch and active state when removal is not forced', async () => {
    const { root, git, write } = createRepo();
    write('tracked.txt', 'original\n');
    git('add', '.');
    git('commit', '-m', 'initial');
    const manager = new WorktreeManager(root);
    const wt = await manager.createWorktree('TASK-1', 'assignment-1', git('rev-parse', 'HEAD'));
    fs.writeFileSync(path.join(wt.path, 'tracked.txt'), 'uncommitted tracked work\n');
    fs.writeFileSync(path.join(wt.path, 'notes.txt'), 'untracked work\n');

    await expect(manager.removeWorktree('TASK-1', 'assignment-1')).rejects.toThrow(/Refusing to remove worktree/);
    expect(fs.readFileSync(path.join(wt.path, 'tracked.txt'), 'utf8')).toBe('uncommitted tracked work\n');
    expect(fs.readFileSync(path.join(wt.path, 'notes.txt'), 'utf8')).toBe('untracked work\n');
    expect(manager.getWorktree('TASK-1', 'assignment-1')).toBe(wt);
    expect(git('show-ref', '--verify', `refs/heads/${wt.branchName}`)).toContain(wt.branchName);

    await manager.removeWorktree('TASK-1', 'assignment-1', true);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(manager.getWorktree('TASK-1', 'assignment-1')).toBeUndefined();
  });
});
