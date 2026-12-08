export interface ReadOnlyCommand {
  command: string;
  args: string[];
}

const DIFF_FLAGS = new Set([
  '--stat',
  '--numstat',
  '--shortstat',
  '--name-only',
  '--name-status',
  '--check',
  '--cached',
  '--staged',
  '--no-color',
  '--color=never',
  '--no-ext-diff',
  '--no-textconv',
]);
const LOG_FLAGS = new Set([
  '--oneline',
  '--graph',
  '--all',
  '--decorate',
  '--no-decorate',
  '--no-color',
  '--color=never',
]);
const STATUS_FLAGS = new Set([
  '-s',
  '-b',
  '-sb',
  '--short',
  '--branch',
  '--porcelain',
  '--porcelain=v1',
  '--porcelain=v2',
  '--untracked-files=all',
  '--untracked-files=normal',
  '--untracked-files=no',
]);
const BRANCH_FLAGS = new Set([
  '-a',
  '-r',
  '-v',
  '-vv',
  '--all',
  '--remotes',
  '--list',
  '--show-current',
]);

/**
 * Intentionally small argv grammar. Unsupported syntax requires confirmation;
 * approved read operations run directly, never through a login shell.
 */
export function parseReadOnlyCommand(command: string): ReadOnlyCommand | undefined {
  // Do not normalize newlines into spaces: a shell treats them as command separators.
  if (/[\r\n;&|`$<>"'\\(){}[\]*?!#]/.test(command)) return undefined;
  const tokens = command.trim().split(/[ \t]+/);
  const [executable, ...args] = tokens;
  if (!executable) return undefined;

  if ((executable === 'pwd' || executable === 'whoami') && args.length === 0) {
    return { command: executable, args };
  }
  if (
    ['node', 'pnpm', 'npm'].includes(executable) &&
    args.length === 1 &&
    ['-v', '--version'].includes(args[0])
  ) {
    return { command: executable, args };
  }
  if (
    executable === 'ls' &&
    args.every((arg) => !arg.startsWith('-') || /^-[laAh1dF]+$/.test(arg))
  ) {
    return { command: executable, args };
  }
  if (executable !== 'git') return undefined;

  const [subcommand, ...rest] = args;
  let allowed = false;
  if (subcommand === 'status') {
    allowed = rest.every((arg) => STATUS_FLAGS.has(arg));
  } else if (subcommand === 'branch') {
    // A positional argument to `git branch` creates a branch unless --list was explicit.
    allowed = rest.every(
      (arg) => BRANCH_FLAGS.has(arg) || (rest.includes('--list') && !arg.startsWith('-')),
    );
  } else if (subcommand === 'remote') {
    allowed = rest.length === 1 && rest[0] === '-v';
  } else if (subcommand === 'rev-parse') {
    allowed =
      rest.length > 0 &&
      rest.every(
        (arg) =>
          !arg.startsWith('-') ||
          [
            '--show-toplevel',
            '--git-dir',
            '--is-inside-work-tree',
            '--abbrev-ref',
            '--verify',
          ].includes(arg),
      );
  } else if (subcommand === 'diff' || subcommand === 'show' || subcommand === 'log') {
    allowed = rest.every((arg, index) => {
      if (arg === '--') return true;
      if (!arg.startsWith('-')) return true;
      if (DIFF_FLAGS.has(arg)) return true;
      if (subcommand !== 'diff' && LOG_FLAGS.has(arg)) return true;
      if (subcommand !== 'diff' && /^-(?:\d+)$/.test(arg)) return true;
      if (subcommand !== 'diff' && /^--max-count=\d+$/.test(arg)) return true;
      return subcommand !== 'diff' && arg === '-n' && /^\d+$/.test(rest[index + 1] ?? '');
    });
  }
  if (!allowed) return undefined;

  // Git can otherwise invoke configured pagers, external diffs, or text converters.
  // Submodule worktree inspection uses the child's own filters/configuration.
  // Show gitlink commit changes without entering the child worktree.
  const noExternalTools = ['diff', 'show', 'log'].includes(subcommand)
    ? ['--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty']
    : subcommand === 'status'
      ? ['--ignore-submodules=dirty']
      : [];
  return { command: 'git', args: ['--no-pager', subcommand, ...noExternalTools, ...rest] };
}
