import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ProcessRunner } from '@taskforge/execution';

export interface ReadOnlyWorkspaceSnapshot {
  head?: string;
  fingerprint: string;
}

/**
 * Observe repository state without refreshing the index or creating a commit.
 * Observe index entries and physical file bytes separately. Git diff can hide
 * changes via index flags or clean filters, and may execute those filters.
 * Files are streamed so the snapshot does not buffer entire large files.
 * Runtime state under .taskforge/ is maintained independently of the provider.
 */
export async function snapshotReadOnlyWorkspace(
  cwd: string,
): Promise<ReadOnlyWorkspaceSnapshot | undefined> {
  const runGit = (args: string[]) => ProcessRunner.run({
    command: 'git',
    args: ['--no-pager', '-c', 'core.fsmonitor=false', ...args],
    cwd,
    env: { GIT_OPTIONAL_LOCKS: '0' },
    timeoutMs: 30_000,
  });
  const repository = await runGit(['rev-parse', '--is-inside-work-tree']);
  if (repository.exitCode !== 0 || repository.stdout.trim() !== 'true') return undefined;

  const readGit = async (args: string[]) => {
    const result = await runGit(args);
    if (result.exitCode !== 0 || result.timedOut || result.cancelled) {
      throw new Error(`Could not inspect read-only repository state: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
  const paths = ['--', '.', ':(exclude).taskforge', ':(exclude).taskforge.env'];
  const headResult = await runGit(['rev-parse', '--verify', 'HEAD']);
  const head = headResult.exitCode === 0 ? headResult.stdout.trim() : undefined;
  const parts = await Promise.all([
    readGit(['symbolic-ref', '--quiet', 'HEAD']).catch(() => 'detached'),
    readGit(['ls-files', '--stage', '-v', '-z', ...paths]),
    readGit(['ls-files', '--others', '--exclude-standard', '-z', ...paths]),
  ]);
  const hash = createHash('sha256');
  hash.update(JSON.stringify([head, ...parts]));
  // Read physical paths even when Git has been told to assume them unchanged.
  // Missing sparse-checkout entries remain missing; nothing is materialized.
  const tracked = parts[1].split('\0').filter(Boolean)
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
  const physicalPaths = [...new Set([...parts[2].split('\0').filter(Boolean), ...tracked])].sort();
  for (const relative of physicalPaths) {
    const full = path.join(cwd, relative);
    const stat = await fs.promises.lstat(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) {
      hash.update(JSON.stringify([relative, 'missing']));
      continue;
    }
    hash.update(JSON.stringify([relative, stat.mode, stat.size]));
    if (stat.isSymbolicLink()) {
      hash.update(await fs.promises.readlink(full));
    } else if (stat.isFile()) {
      for await (const chunk of fs.createReadStream(full)) hash.update(chunk);
    }
  }
  return { head, fingerprint: hash.digest('hex') };
}
