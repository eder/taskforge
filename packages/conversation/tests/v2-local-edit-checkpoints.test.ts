import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitService } from '@taskforge/workspace';
import { createLocalWorkspaceTools } from '../src/v2/tools-local.js';
import { latestLocalEditCheckpoint, undoLatestLocalEdit } from '../src/v2/local-edit-checkpoints.js';
import { PolicyGate } from '../src/v2/policy-gate.js';

describe('V2 local write_file checkpoints and undo', () => {
  let repo: string;
  beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tf-edit-checkpoints-')));
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));
  const write = async (repoRoot: string, args: Record<string, unknown>) => {
    const tool = createLocalWorkspaceTools(new GitService(repoRoot)).find((t) => t.name === 'write_file')!;
    return tool.execute(args, { repoRoot });
  };
  it('restores the exact previous text for multiple consecutive writes', async () => {
    fs.writeFileSync(path.join(repo, 'config.txt'), 'Original\n');
    const first = await write(repo, { path: 'config.txt', mode: 'overwrite', content: 'Updated\n' });
    expect(first.ok).toBe(true);
    expect(first.data?.checkpointId).toBeTruthy();
    const second = await write(repo, { path: 'config.txt', mode: 'replace', target: 'Updated', replacement: 'Final' });
    expect(second.ok).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'config.txt'), 'utf8')).toBe('Final\n');
    expect(undoLatestLocalEdit(repo)).toMatchObject({ path: 'config.txt', removed: false });
    expect(fs.readFileSync(path.join(repo, 'config.txt'), 'utf8')).toBe('Updated\n');
    expect(undoLatestLocalEdit(repo)).toMatchObject({ path: 'config.txt', removed: false });
    expect(fs.readFileSync(path.join(repo, 'config.txt'), 'utf8')).toBe('Original\n');
  });
  it('removes new files rather than inventing an old version', async () => {
    expect((await write(repo, { path: 'new.txt', content: 'Created by TaskForge\n' })).ok).toBe(true);
    expect(latestLocalEditCheckpoint(repo)?.existed).toBe(false);
    expect(undoLatestLocalEdit(repo)).toMatchObject({ removed: true });
    expect(fs.existsSync(path.join(repo, 'new.txt'))).toBe(false);
  });
  it('refuses to overwrite user edits made after the recorded V2 write', async () => {
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'Human starting point');
    await write(repo, { path: 'notes.txt', content: 'Agent output' });
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'Human changes after agent');
    expect(() => undoLatestLocalEdit(repo)).toThrow(/changed since/);
    expect(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8')).toBe('Human changes after agent');
  });
  it('does not follow symlinks or create checkpoints for ambiguous or oversized writes', async () => {
    fs.writeFileSync(path.join(repo, 'safe.txt'), 'abcabc');
    const bad = await write(repo, { path: 'safe.txt', mode: 'replace', target: 'abc', replacement: 'x' });
    expect(bad.ok).toBe(false);
    expect(latestLocalEditCheckpoint(repo)).toBeUndefined();
    const symlink = path.join(repo, 'alias.txt');
    fs.symlinkSync(path.join(repo, 'safe.txt'), symlink);
    const linked = await write(repo, { path: 'alias.txt', content: 'Should not be written' });
    expect(linked.ok).toBe(false);
    expect(fs.readFileSync(path.join(repo, 'safe.txt'), 'utf8')).toBe('abcabc');
    await expect(write(repo, { path: 'large.txt', content: 'x'.repeat(600 * 1024) })).rejects.toThrow(/512 KiB/);
  });
  it('keeps plan-mode mutation denial independent from autoapprove', () => {
    const tool = createLocalWorkspaceTools(new GitService(repo)).find((t) => t.name === 'write_file')!;
    const policy = new PolicyGate(repo, { mode: 'plan', autoApprove: true });
    expect(policy.evaluate(tool, { id: 'c', name: 'write_file', args: { path: 'a.txt', content: 'x' } }).decision).toBe('deny');
  });
  it('creates new files with standard readable permissions and preserves executable file modes on undo', async () => {
    expect((await write(repo, { path: 'public.ts', content: 'export const ok = 1;\n' })).ok).toBe(true);
    const createdMode = fs.statSync(path.join(repo, 'public.ts')).mode & 0o777;
    const defaultFsFile = path.join(repo, 'reference.ts');
    fs.writeFileSync(defaultFsFile, 'ref\n');
    const expectedMode = fs.statSync(defaultFsFile).mode & 0o777;
    expect(createdMode).toBe(expectedMode);

    const scriptPath = path.join(repo, 'run.sh');
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho v1\n', { mode: 0o755 });
    fs.chmodSync(scriptPath, 0o755);
    expect((await write(repo, { path: 'run.sh', mode: 'replace', target: 'echo v1', replacement: 'echo v2' })).ok).toBe(true);
    expect(undoLatestLocalEdit(repo)).toMatchObject({ path: 'run.sh', removed: false });
    expect(fs.readFileSync(scriptPath, 'utf8')).toBe('#!/bin/sh\necho v1\n');
    expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o755);
  });
});
