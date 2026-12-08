import { ProcessRunner } from '@taskforge/execution';
import type { GitStatus } from '@taskforge/workspace';

export interface ReadOnlyGitOptions {
  /** Global Git options, placed before the subcommand. */
  args: string[];
  /** Use the same ProcessRunner environment policy for discovery and execution. */
  env: Record<string, string>;
}

/**
 * Git can run repository-configured programs even for status and diff. Discover
 * filter names without invoking them, then disable their commands for this read.
 * Callers must also disable external diffs/textconv and pass
 * --ignore-submodules=dirty to status/diff/show/log: a submodule has its own
 * configuration, which is deliberately not executed or inspected here.
 */
export async function prepareReadOnlyGit(repoRoot: string): Promise<ReadOnlyGitOptions> {
  const args = [
    '--no-pager',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'diff.submodule=short',
    '-c',
    'status.submoduleSummary=false',
  ];
  const env = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  const result = await ProcessRunner.run({
    command: 'git',
    args: [
      ...args,
      'config',
      '--null',
      '--name-only',
      '--get-regexp',
      '^filter\\..*\\.(clean|process|required)$',
    ],
    cwd: repoRoot,
    env,
    timeoutMs: 10_000,
  });

  // --get-regexp exits 1 when no keys match. Every other failure must stop the
  // inspection; continuing with an incomplete list could execute a missed filter.
  const noMatches = result.exitCode === 1 && result.stdout === '' && result.stderr === '';
  if (result.timedOut || result.cancelled || (!noMatches && result.exitCode !== 0)) {
    throw new Error(`Cannot safely inspect Git configuration (exit ${result.exitCode}).`);
  }
  if (noMatches) return { args, env };
  if (!result.stdout.endsWith('\0')) {
    throw new Error('Cannot safely inspect Git configuration: invalid filter key list.');
  }

  const drivers = new Set<string>();
  for (const key of result.stdout.slice(0, -1).split('\0')) {
    const match = /^filter\.(.+)\.(?:clean|process|required)$/s.exec(key);
    if (!match) {
      throw new Error('Cannot safely inspect Git configuration: invalid filter key.');
    }
    drivers.add(match[1]);
  }
  for (const driver of drivers) {
    // process takes precedence over clean, and required=true makes a disabled
    // filter fail. Neutralize all three even when only one was configured.
    args.push(
      '-c',
      `filter.${driver}.clean=`,
      '-c',
      `filter.${driver}.process=`,
      '-c',
      `filter.${driver}.required=false`,
    );
  }
  return { args, env };
}

/** Status for coordinator context/UI, without running repository Git callbacks. */
export async function getReadOnlyGitStatus(repoRoot: string): Promise<GitStatus> {
  const prepared = await prepareReadOnlyGit(repoRoot);
  const read = async (args: string[]): Promise<string> => {
    const result = await ProcessRunner.run({
      command: 'git',
      args: [...prepared.args, ...args],
      cwd: repoRoot,
      env: prepared.env,
      timeoutMs: 30_000,
    });
    if (result.exitCode !== 0 || result.timedOut || result.cancelled) {
      throw new Error(result.stderr.trim() || 'Git inspection did not complete.');
    }
    return result.stdout.trim();
  };
  const [currentBranch, headCommit, porcelain] = await Promise.all([
    read(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => 'HEAD'),
    read(['rev-parse', '--verify', 'HEAD']).catch(() => 'EMPTY_TREE'),
    read(['status', '--porcelain=v1', '--ignore-submodules=dirty']),
  ]);
  const uncommittedFiles = porcelain ? porcelain.split('\n') : [];
  return { currentBranch, headCommit, uncommittedFiles, isClean: uncommittedFiles.length === 0 };
}
