import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveSafeWorkspacePath } from '../src/workspace-path.js';

describe('workspace path containment', () => {
  let temp: string;
  let root: string;
  let outside: string;
  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-path-'));
    root = path.join(temp, 'repo');
    outside = path.join(temp, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
  });
  afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

  it('rejects new and existing files below an outward symlink', () => {
    fs.symlinkSync(outside, path.join(root, 'link'), 'dir');
    fs.writeFileSync(path.join(outside, 'existing.txt'), 'outside');
    for (const file of ['link/existing.txt', 'link/new.txt', 'link/new/deep/file.txt']) {
      expect(() => resolveSafeWorkspacePath(root, file)).toThrow(/escapes/);
    }
    expect(fs.readdirSync(outside)).toEqual(['existing.txt']);
  });

  it('rejects dangling symlinks and physical aliases of git metadata', () => {
    fs.symlinkSync(path.join(outside, 'missing'), path.join(root, 'dangling'), 'dir');
    expect(() => resolveSafeWorkspacePath(root, 'dangling/new.txt')).toThrow(/symlink/i);
    fs.mkdirSync(path.join(root, '.git'));
    fs.symlinkSync(path.join(root, '.git'), path.join(root, 'metadata'), 'dir');
    expect(() => resolveSafeWorkspacePath(root, 'metadata/config')).toThrow(/\.git/);
    expect(() => resolveSafeWorkspacePath(root, 'metadata/new/hooks/file')).toThrow(/\.git/);
  });

  it('supports a symlinked workspace root and legitimate internal links and new paths', () => {
    const alias = path.join(temp, 'repo-alias');
    fs.symlinkSync(root, alias, 'dir');
    fs.mkdirSync(path.join(root, 'src'));
    fs.symlinkSync(path.join(root, 'src'), path.join(root, 'local-link'), 'dir');
    expect(resolveSafeWorkspacePath(alias, 'local-link/new/file.ts')).toBe(
      path.join(alias, 'local-link/new/file.ts'),
    );
    expect(resolveSafeWorkspacePath(root, 'new/file.ts')).toBe(path.join(root, 'new/file.ts'));
    expect(resolveSafeWorkspacePath(root, '.', { allowRoot: true })).toBe(root);
    expect(() => resolveSafeWorkspacePath(root, 'src/..')).toThrow(/file or subdirectory/);
    expect(() => resolveSafeWorkspacePath(root, '../outside/new.txt')).toThrow(/escapes/);
    expect(() => resolveSafeWorkspacePath(root, path.join(outside, 'new.txt'))).toThrow(/escapes/);
  });
});
