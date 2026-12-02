import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolApprovalCategory, ToolCall, ToolDefinition } from './types.js';

export type PolicyDecision =
  | { decision: 'allow' }
  | { decision: 'ask'; category: ToolApprovalCategory; summary: string; allowSessionOption: boolean }
  | { decision: 'deny'; reason: string };

/** Lists immediate child directories that are already Git repositories (e.g. `~/projects`). */
export function listChildGitRepos(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          fs.existsSync(path.join(dir, entry.name, '.git')),
      )
      .map((entry) => entry.name)
      .sort()
      .slice(0, 12);
  } catch {
    return [];
  }
}

/**
 * Resolves a workspace-relative path strictly inside `repoRoot`, blocking absolute escapes,
 * `..` traversal, `.git/` metadata writes, and symlink escapes.
 */
export function resolveSafeWorkspacePath(
  repoRoot: string,
  rawPath: string,
  options: { allowRoot?: boolean; allowGitRead?: boolean } = {},
): string {
  const rootResolved = path.resolve(repoRoot);
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '.' || trimmed === './') {
    if (options.allowRoot) return rootResolved;
    throw new Error('Path must point to a file or subdirectory inside the workspace.');
  }
  if (path.isAbsolute(trimmed)) {
    const absCandidate = path.resolve(trimmed);
    if (absCandidate !== rootResolved && !absCandidate.startsWith(`${rootResolved}${path.sep}`)) {
      throw new Error(`Path "${rawPath}" escapes the workspace root (${rootResolved}).`);
    }
    return validateResolvedCandidate(rootResolved, absCandidate, rawPath, options.allowGitRead);
  }
  const candidate = path.resolve(rootResolved, trimmed);
  if (candidate !== rootResolved && !candidate.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`Path "${rawPath}" escapes the workspace root (${rootResolved}).`);
  }
  return validateResolvedCandidate(rootResolved, candidate, rawPath, options.allowGitRead);
}

function validateResolvedCandidate(
  rootResolved: string,
  candidate: string,
  rawPath: string,
  allowGitRead?: boolean,
): string {
  const rel = path.relative(rootResolved, candidate);
  if (!allowGitRead && (rel === '.git' || rel.startsWith(`.git${path.sep}`))) {
    throw new Error(`Direct access to ".git" metadata is not permitted ("${rawPath}").`);
  }
  const realRoot = fs.existsSync(rootResolved) ? fs.realpathSync(rootResolved) : rootResolved;
  if (fs.existsSync(candidate)) {
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`Symlink "${rawPath}" escapes the workspace root.`);
    }
  }
  return candidate;
}

const GIT_INIT_COMMAND_RE = /(?:^|[;&|]\s*)git(?:\s+-\S+)*\s+init\b/i;

const READ_ONLY_SHELL_ALLOWLIST: RegExp[] = [
  /^ls(?:\s|$)/,
  /^pwd$/,
  /^whoami$/,
  /^node\s+(?:-v|--version)$/,
  /^pnpm\s+(?:-v|--version)$/,
  /^npm\s+(?:-v|--version)$/,
  /^git\s+(?:status|diff|log|branch|rev-parse|show|remote\s+-v)\b/,
];

/** Returns true only for simple, non-chained read-only shell commands. */
export function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // Never auto-allow chained, piped-to-write, redirected, or subshell commands.
  if (/[;&|`$<>]/.test(trimmed)) return false;
  return READ_ONLY_SHELL_ALLOWLIST.some((re) => re.test(trimmed));
}

/**
 * Deterministic security & approval boundary for the v2 Coordinator.
 *
 * Rules:
 *  - Read-only tools execute automatically (zero friction, works outside Git repos).
 *  - Hard safety invariants (e.g. `git init` inside a parent folder containing child
 *    `.git` repos) are deterministically denied regardless of model intent.
 *  - Confirm-gated tools pause once for human approval; categories approved with
 *    "always this session" skip re-prompting for the rest of the session, except
 *    `git init` which always asks explicitly.
 */
export class PolicyGate {
  private readonly sessionAllowedCategories = new Set<ToolApprovalCategory>();
  private autoApproveEnabled: boolean;

  constructor(
    private readonly repoRoot: string,
    options: { autoApprove?: boolean } = {},
  ) {
    this.autoApproveEnabled = Boolean(options.autoApprove);
  }

  isAutoApproveEnabled(): boolean {
    return this.autoApproveEnabled;
  }

  setAutoApprove(enabled: boolean): void {
    this.autoApproveEnabled = enabled;
  }

  allowCategoryForSession(category: ToolApprovalCategory): void {
    this.sessionAllowedCategories.add(category);
  }

  isCategoryAllowedForSession(category: ToolApprovalCategory): boolean {
    return this.autoApproveEnabled || this.sessionAllowedCategories.has(category);
  }

  resetSessionPermissions(): void {
    this.sessionAllowedCategories.clear();
  }

  evaluate(tool: ToolDefinition, call: ToolCall): PolicyDecision {
    // Hard deterministic guard: never run `git init` in a parent folder holding child git repos,
    // even when `--yes` / auto-approve is enabled.
    if (tool.name === 'run_shell') {
      const cmd = typeof call.args.command === 'string' ? call.args.command : '';
      if (GIT_INIT_COMMAND_RE.test(cmd)) {
        const childRepos = listChildGitRepos(this.repoRoot);
        if (childRepos.length > 0) {
          return {
            decision: 'deny',
            reason:
              `Refused to run \`git init\` in ${this.repoRoot} because this folder already contains Git repositories (${childRepos.join(', ')}). ` +
              `Open TaskForge inside one of those projects instead (e.g. \`cd ${childRepos[0]} && tf\`).`,
          };
        }
        if (this.autoApproveEnabled) {
          return { decision: 'allow' };
        }
        return {
          decision: 'ask',
          category: 'shell',
          summary: tool.summarizeForApproval?.(call.args) ?? `Run shell command: ${cmd}`,
          allowSessionOption: false,
        };
      }
    }

    const effectiveRisk = typeof tool.risk === 'function' ? tool.risk(call.args) : tool.risk;
    if (effectiveRisk === 'read') {
      return { decision: 'allow' };
    }

    const category: ToolApprovalCategory = tool.approvalCategory ?? 'shell';
    if (this.autoApproveEnabled || this.sessionAllowedCategories.has(category)) {
      return { decision: 'allow' };
    }

    const summary =
      tool.summarizeForApproval?.(call.args) ??
      `${tool.name}(${JSON.stringify(call.args).slice(0, 140)})`;

    return {
      decision: 'ask',
      category,
      summary,
      allowSessionOption: true,
    };
  }
}
