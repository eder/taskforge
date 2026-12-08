import { TaskForgeConfig } from '@taskforge/shared';
import { Task } from '@taskforge/core';

function normalizeScope(scope: string): string {
  const normalized = scope.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  // `**` and `*` both mean the whole repository everywhere else (plan-parallelism treats them alike).
  return normalized === '**' ? '*' : normalized;
}

export function ruleMatchesScope(ruleScope: string, taskScope: string): boolean {
  const rule = normalizeScope(ruleScope);
  const scope = normalizeScope(taskScope);

  if (rule === '*') return true;
  // A task with repository-wide writable scope cannot safely inherit a
  // narrower ownership rule. The planner must narrow the task first.
  if (scope === '*') return false;

  if (rule === scope) return true;
  if (rule.endsWith('/**')) {
    const prefix = rule.slice(0, -3);
    return scope === prefix || scope.startsWith(`${prefix}/`);
  }
  if (scope.endsWith('/**')) {
    const prefix = scope.slice(0, -3);
    return rule === prefix || rule.startsWith(`${prefix}/`);
  }
  return false;
}

/**
 * Review/check policy uses possible overlap, not ownership containment. Broad
 * or unspecified writable scope may touch every protected directory.
 */
export function policyScopesOverlap(ruleScope: string, taskScope: string): boolean {
  if (isWildcardScope(ruleScope) || isWildcardScope(taskScope)) return true;
  const prefix = (value: string): string => {
    let scope = normalizeScope(value);
    if (DEFAULT_CASE_INSENSITIVE_FS) scope = scope.toLowerCase();
    const wildcard = scope.search(/[*?]/);
    if (wildcard === -1) return scope;
    const head = scope.slice(0, wildcard);
    return head.slice(0, Math.max(0, head.lastIndexOf('/')));
  };
  const rule = prefix(ruleScope);
  const task = prefix(taskScope);
  return !rule || !task || rule === task || rule.startsWith(`${task}/`) || task.startsWith(`${rule}/`);
}

/** Actual changed paths take precedence once available; planning stays conservative. */
export function policyMatchesTask(
  ruleScope: string,
  task: Task,
  changedFiles?: readonly string[],
): boolean {
  if (changedFiles && changedFiles.length > 0) {
    return changedFiles.some((file) => scopeAllowsPath([ruleScope], file));
  }
  const scopes = task.contract.allowedScope ?? [];
  return scopes.length === 0 || scopes.some((scope) => policyScopesOverlap(ruleScope, scope));
}

function specificity(scope: string): number {
  return normalizeScope(scope).replace(/[*?]/g, '').length;
}

export function allowedWritersForTask(
  task: Task,
  config: TaskForgeConfig,
): Set<string> | undefined {
  const scopes = task.contract.allowedScope ?? [];
  if (scopes.length === 0) return undefined;

  let allowed: Set<string> | undefined;

  for (const taskScope of scopes) {
    const matches = (config.ownership?.rules ?? [])
      .filter((rule) => ruleMatchesScope(rule.scope, taskScope))
      .sort((a, b) => specificity(b.scope) - specificity(a.scope));

    if (matches.length === 0) continue;

    const mostSpecific = specificity(matches[0].scope);
    const writers = new Set(
      matches
        .filter((rule) => specificity(rule.scope) === mostSpecific)
        .flatMap((rule) => rule.writers),
    );

    allowed =
      allowed === undefined
        ? writers
        : new Set([...allowed].filter((agentId) => writers.has(agentId)));
  }

  return allowed;
}

export function verificationCommandsForTask(
  task: Task,
  config: TaskForgeConfig,
  changedFiles?: readonly string[],
): string[] | undefined {
  const commands = new Set(config.verification.commands ?? []);
  const rules = config.verification.scopedCommands ?? [];
  if (changedFiles && changedFiles.length > 0) {
    // Resolve specificity per file. A longer rule for one file must not
    // suppress the checks required by another directory in the same change.
    for (const file of changedFiles) {
      const matches = rules.filter((rule) => scopeAllowsPath([rule.scope], file));
      const mostSpecific = Math.max(...matches.map((rule) => specificity(rule.scope)));
      for (const rule of matches.filter((rule) => specificity(rule.scope) === mostSpecific)) {
        for (const command of rule.commands) commands.add(command);
      }
    }
  } else {
    // Before execution, every overlapping rule can apply. In particular a
    // repository-wide plan must not drop all scoped checks.
    for (const rule of rules.filter((rule) => policyMatchesTask(rule.scope, task))) {
      for (const command of rule.commands) commands.add(command);
    }
  }
  return commands.size > 0 ? [...commands] : undefined;
}

/**
 * The commands a verification task runs. What the project's own configuration
 * says verifies it (`verification.commands`, `scopedCommands`, saved by the
 * person or by `tf init`) wins over what the planner model wrote into the task:
 * the model cannot know that the project needs a virtual environment, and a
 * guess such as `python -m pytest` fails where the configured command works.
 */
export function commandsForVerificationTask(task: Task, config: TaskForgeConfig): string[] {
  return verificationCommandsForTask(task, config) ?? task.contract.verification?.commands ?? [];
}

function isWildcardScope(scope: string): boolean {
  const normalized = normalizeScope(scope);
  return normalized === '' || normalized === '*' || normalized === '**' || normalized === '.';
}

function globToRegExp(glob: string, caseInsensitive = false): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
        if (glob[i + 1] === '/') i++; // "**/" also matches zero directories
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`, caseInsensitive ? 'i' : '');
}

const DEFAULT_CASE_INSENSITIVE_FS =
  process.platform === 'darwin' || process.platform === 'win32';

/** Whether a repository-relative file path falls inside any of the allowed scopes. */
export function scopeAllowsPath(
  scopes: string[],
  filePath: string,
  options?: { caseInsensitive?: boolean },
): boolean {
  const caseInsensitive = options?.caseInsensitive ?? DEFAULT_CASE_INSENSITIVE_FS;
  const rawFile = normalizeScope(filePath);
  const file = caseInsensitive ? rawFile.toLowerCase() : rawFile;
  return scopes.some((raw) => {
    if (isWildcardScope(raw)) return true;
    const rawScope = normalizeScope(raw);
    const scope = caseInsensitive ? rawScope.toLowerCase() : rawScope;
    if (scope.endsWith('/**')) {
      const prefix = scope.slice(0, -3);
      return file === prefix || file.startsWith(`${prefix}/`);
    }
    if (/[*?]/.test(rawScope)) return globToRegExp(rawScope, caseInsensitive).test(rawFile);
    return file === scope || file.startsWith(`${scope}/`);
  });
}

/**
 * Files changed by a task that fall outside its declared writable scope.
 * An empty or repository-wide scope constrains nothing.
 */
export function filesOutsideScope(
  scopes: string[] | undefined,
  changedFiles: string[],
  options?: { caseInsensitive?: boolean },
): string[] {
  if (!scopes || scopes.length === 0 || scopes.some(isWildcardScope)) return [];
  return changedFiles.filter((file) => !scopeAllowsPath(scopes, file, options));
}
