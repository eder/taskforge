import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentMode, ToolApprovalCategory, ToolCall, ToolDefinition } from './types.js';
import { parseReadOnlyCommand } from './read-only-command.js';

export { resolveSafeWorkspacePath } from '@taskforge/shared';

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

const GIT_INIT_COMMAND_RE = /(?:^|[;&|\r\n]\s*)git(?:\s+-\S+)*\s+init\b/i;

/** Only a fully validated argv command is eligible for automatic execution. */
export function isSafeReadOnlyShellCommand(command: string): boolean {
  return parseReadOnlyCommand(command) !== undefined;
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
  /** Opt-in autonomy for a single active session, not durable or inherited. */
  private workflowAutoApproveEnabled = false;
  private mode: AgentMode;

  constructor(
    private readonly repoRoot: string,
    options: { autoApprove?: boolean; mode?: AgentMode } = {},
  ) {
    this.autoApproveEnabled = Boolean(options.autoApprove);
    this.mode = options.mode ?? 'code';
    this.setMode(this.mode);
  }

  getMode(): AgentMode {
    return this.mode;
  }

  setMode(mode: AgentMode): void {
    if (mode !== 'plan' && mode !== 'code') throw new Error('Agent mode must be "plan" or "code".');
    this.mode = mode;
  }

  isAutoApproveEnabled(): boolean {
    return this.autoApproveEnabled;
  }

  setAutoApprove(enabled: boolean): void {
    this.autoApproveEnabled = enabled;
    if (enabled) this.workflowAutoApproveEnabled = false;
  }

  isWorkflowAutoApproveEnabled(): boolean {
    return this.workflowAutoApproveEnabled;
  }

  setWorkflowAutoApprove(enabled: boolean): void {
    this.workflowAutoApproveEnabled = enabled;
    if (enabled) this.autoApproveEnabled = false;
  }

  allowCategoryForSession(category: ToolApprovalCategory): void {
    this.sessionAllowedCategories.add(category);
  }

  isCategoryAllowedForSession(category: ToolApprovalCategory): boolean {
    return this.autoApproveEnabled || this.sessionAllowedCategories.has(category);
  }

  resetSessionPermissions(): void {
    this.sessionAllowedCategories.clear();
    this.workflowAutoApproveEnabled = false;
  }

  evaluate(tool: ToolDefinition, call: ToolCall): PolicyDecision {
    const effectiveRisk = typeof tool.risk === 'function' ? tool.risk(call.args) : tool.risk;
    if (this.mode === 'plan' && effectiveRisk !== 'read') {
      return {
        decision: 'deny',
        reason: `Plan mode does not permit ${tool.name} to change the workspace or run mutating commands. Switch to code mode to execute this action.`,
      };
    }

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

    if (effectiveRisk === 'read') {
      return { decision: 'allow' };
    }

    // Opt-in, session-local workflow autonomy allows predictable orchestration
    // but never arbitrary shell, file writes, PR publication, commits, discard,
    // or rollback. Plan mode and Git safety guards have already been checked.
    if (this.workflowAutoApproveEnabled && (
      tool.name === 'dispatch_worktree_tasks' ||
      tool.name === 'resume_worktree_run' ||
      (tool.name === 'deliver_work' && call.args.action === 'apply')
    )) return { decision: 'allow' };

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
