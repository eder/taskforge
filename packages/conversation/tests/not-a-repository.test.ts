import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { InteractiveShell } from '../src/interactive-shell.js';
import { parseDirectGitIntent } from '../src/direct-git-actions.js';

// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

/**
 * TaskForge opened in a folder that holds projects (not a project itself) used to run
 * `git init` there and `git add -A` over everything in it. It must refuse, say why, point
 * at the real projects, and leave the folder exactly as it found it.
 */
describe('TaskForge opened in a folder that is not a git repository', () => {
  let dir: string;
  let shell: InteractiveShell | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-notrepo-'));
    // Two real projects inside it, plus a plain folder, like a ~/projects directory.
    for (const name of ['alpha', 'beta']) {
      fs.mkdirSync(path.join(dir, name));
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path.join(dir, name), stdio: 'ignore' });
    }
    fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(path.join(dir, 'alpha', '.env'), 'SECRET=1\n');
  });
  afterEach(() => {
    shell?.close();
    shell = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('says so in the banner, and does not leave a .taskforge state directory behind', async () => {
    shell = new InteractiveShell({ repoRoot: dir });
    const banner = plain(await shell.renderBanner());
    expect(banner).toContain('not a git repository');
    expect(fs.existsSync(path.join(dir, '.taskforge'))).toBe(false);
  });

  it('plans, but refuses to execute: it names the projects here and creates nothing', async () => {
    shell = new InteractiveShell({ repoRoot: dir });
    const proposal = plain(await shell.handleInput('implement password reset with token expiry and add tests'));
    expect(proposal).toContain('Plan Proposal');

    const reply = plain(await shell.handleInput('yes'));

    expect(reply).toContain('is not a git repository');
    expect(reply).toContain('it will not create or commit one for you');
    expect(reply).toContain('Projects in this folder: alpha, beta');
    expect(reply).toContain('cd alpha && tf');
    expect(reply).not.toContain('notes');
    // Nothing was created or committed in the folder.
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.taskforge'))).toBe(false);
  });

  it('a read-only question starts through the same approval path, so it gets the same answer and no repository', async () => {
    shell = new InteractiveShell({ repoRoot: dir });
    await shell.handleInput('explain what this folder contains');
    // With an agent available a read-only goal approves itself by calling /approve.
    const reply = plain(await shell.handleInput('/approve'));
    expect(reply).toContain('is not a git repository');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
  });

  it('clears the rejected plan on not-a-repository so follow-up input is never trapped in Revised Plan', async () => {
    shell = new InteractiveShell({ repoRoot: dir });
    const first = plain(await shell.handleInput('Leia os arquivos e entenda o projeto'));
    if (!first.includes('is not a git repository')) {
      const approved = plain(await shell.handleInput('/approve'));
      expect(approved).toContain('is not a git repository');
    }

    // Asking to run git init right after must NOT enter Revised Plan, and in a
    // parent folder holding child git repos it must refuse safely.
    const next = plain(await shell.handleInput('você pode rodar o "git init" nesse projeto'));
    expect(next).not.toContain('Revised Plan');
    expect(next).toContain('alpha, beta');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
  });
});

describe('Standalone non-git project folder: conversational git init and live repo activation', () => {
  let projectDir: string;
  let shell: InteractiveShell | undefined;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-newproj-'));
    fs.writeFileSync(path.join(projectDir, 'spec.md'), '# Spec\n');
  });

  afterEach(() => {
    shell?.close();
    shell = undefined;
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('parses PT and EN natural-language git init intents without matching coding tasks', () => {
    expect(parseDirectGitIntent('você pode rodar o "git init" nesse projeto')).toEqual({
      kind: 'init',
      language: 'pt',
    });
    expect(parseDirectGitIntent('rode o commando git init nesse projeto')).toEqual({
      kind: 'init',
      language: 'pt',
    });
    expect(parseDirectGitIntent('can you run git init in this project?')).toEqual({
      kind: 'init',
      language: 'en',
    });
    expect(parseDirectGitIntent('initialize a git repository here')).toEqual({
      kind: 'init',
      language: 'en',
    });
    expect(parseDirectGitIntent('implement a CLI helper that runs git init')).toBeUndefined();
  });

  it('confirms before running git init, activates repo state live, and guards unborn HEAD with existing files', async () => {
    shell = new InteractiveShell({ repoRoot: projectDir });

    // Trigger the not-a-repository failure via read-only auto-approval (or manual /approve).
    const first = plain(await shell.handleInput('Leia os arquivos do projeto e explique a arquitetura'));
    if (!first.includes('is not a git repository')) {
      const approved = plain(await shell.handleInput('/approve'));
      expect(approved).toContain('is not a git repository');
      expect(approved).toContain('!git init');
    } else {
      expect(first).toContain('!git init');
    }

    // Follow-up asking to run git init must NOT hijack into Revised Plan and must ask for confirmation first.
    const askInit = plain(await shell.handleInput('você pode rodar o "git init" nesse projeto'));
    expect(askInit).not.toContain('Revised Plan');
    expect(askInit).toContain('Confirmar inicialização de repositório Git');
    expect(fs.existsSync(path.join(projectDir, '.git'))).toBe(false);

    // Confirming initializes git and guides the user about the first commit.
    const confirmed = plain(await shell.handleInput('yes'));
    expect(confirmed).toContain('Repositório Git inicializado');
    expect(confirmed).toContain('primeiro commit');
    expect(fs.existsSync(path.join(projectDir, '.git'))).toBe(true);

    // Banner now reflects that the folder is a Git repository without restarting tf.
    const banner = plain(await shell.renderBanner());
    expect(banner).not.toContain('not a git repository');

    // Trying to execute a plan while files are still uncommitted (unborn HEAD) returns a clean
    // actionable message instead of a generic crash or stuck Revised Plan.
    const planReply = plain(await shell.handleInput('implement password reset endpoint and tests'));
    expect(planReply).toContain('Plan Proposal');
    const unbornReply = plain(await shell.handleInput('yes'));
    expect(unbornReply).toContain('no commits yet');
    expect(unbornReply).not.toContain('Something went wrong inside TaskForge');

    // Next message is not trapped in Revised Plan.
    const statusReply = plain(await shell.handleInput('git status'));
    expect(statusReply).not.toContain('Revised Plan');
    expect(statusReply).toContain('Git Status');
  });

  it('refreshes repo state immediately after running !git init in the shell', async () => {
    shell = new InteractiveShell({ repoRoot: projectDir });
    expect(plain(await shell.renderBanner())).toContain('not a git repository');

    const shellOut = plain(await shell.handleInput('!git init'));
    expect(shellOut).toContain('exit 0');
    expect(fs.existsSync(path.join(projectDir, '.git'))).toBe(true);

    const bannerAfter = plain(await shell.renderBanner());
    expect(bannerAfter).not.toContain('not a git repository');

    const alreadyReply = plain(await shell.handleInput('rode o commando git init nesse projeto'));
    expect(alreadyReply).toContain('já é um repositório Git');
  });
});
