import { PermissionDecision, InteractionScope, TaskForgeConfig } from '@taskforge/shared';
import { InteractionRepository } from '@taskforge/persistence';

export interface PermissionEvaluationContext {
  category: string;
  operation: string;
  resource?: string;
  taskId?: string;
  runId?: string;
}

export class PermissionEngine {
  private config: TaskForgeConfig['permissions'];
  private interactionRepo?: InteractionRepository;
  private inMemoryApprovals: Map<
    string,
    { decision: PermissionDecision; scope: InteractionScope; taskId?: string; runId?: string }
  > = new Map();

  constructor(config?: TaskForgeConfig['permissions'], interactionRepo?: InteractionRepository) {
    this.config = config ?? {
      filesystem: {
        workspace_write: 'allow',
        outside_workspace: 'ask_human',
        delete_files: 'ask_human',
      },
      commands: {
        tests: 'allow',
        lint: 'allow',
        package_install: 'ask_human',
        network: 'ask_human',
        sudo: 'deny',
      },
      git: {
        commit: 'allow',
        push: 'ask_human',
        force_push: 'deny',
        merge_main: 'deny',
      },
      fallback: 'ask_human',
    };
    this.interactionRepo = interactionRepo;
  }

  public evaluate(context: PermissionEvaluationContext): PermissionDecision {
    const { category, operation, resource, taskId, runId } = context;

    // 1. Check persistent or in-memory active approvals
    if (resource) {
      if (this.interactionRepo) {
        const approval = this.interactionRepo.findActiveApproval(category, resource, taskId, runId);
        if (approval && approval.decision === 'allow') {
          return 'allow';
        }
      }
      const memKey = `${category}:${resource}`;
      const memApproval = this.inMemoryApprovals.get(memKey);
      if (memApproval) {
        if (memApproval.scope === 'project') return memApproval.decision;
        if (memApproval.scope === 'run' && runId && memApproval.runId === runId)
          return memApproval.decision;
        if (memApproval.scope === 'task' && taskId && memApproval.taskId === taskId)
          return memApproval.decision;
      }
    }

    // 2. Deterministic category policy
    if (category === 'filesystem') {
      const op = operation.toLowerCase();
      if (op === 'workspace_write' || op.includes('write_in_workspace') || op === 'write') {
        return this.config.filesystem.workspace_write;
      }
      if (op === 'outside_workspace' || op.includes('outside') || op.includes('write_outside')) {
        return this.config.filesystem.outside_workspace;
      }
      if (
        op === 'delete_files' ||
        op.includes('delete') ||
        op.includes('unlink') ||
        op.includes('remove')
      ) {
        return this.config.filesystem.delete_files;
      }
      return this.config.fallback;
    }

    if (category === 'commands') {
      return this.evaluateCommand(operation, resource);
    }

    if (category === 'git') {
      const op = operation.toLowerCase();
      if (op.includes('force') || (resource && resource.includes('--force'))) {
        return this.config.git.force_push;
      }
      if (
        op.includes('merge') &&
        (op.includes('main') || (resource && resource.includes('main')))
      ) {
        return this.config.git.merge_main;
      }
      if (op.includes('commit')) {
        return this.config.git.commit;
      }
      if (op.includes('push')) {
        return this.config.git.push;
      }
      return this.config.fallback;
    }

    return this.config.fallback;
  }

  private evaluateCommand(operation: string, resource?: string): PermissionDecision {
    // A provider may send a command as `operation`, or a descriptive operation
    // ("run tests", "execute") with the actual command in `resource`. Never
    // classify a description, URL, or argument by incidental substrings.
    const executables = new Set([
      'sudo', 'doas', 'su', 'curl', 'wget', 'ping', 'fetch', 'git',
      'npm', 'pnpm', 'yarn', 'bun', 'npx', 'pip', 'pip3', 'python', 'python3',
      'vitest', 'jest', 'pytest', 'eslint', 'prettier', 'tsc', 'node', 'go', 'cargo',
    ]);
    const operationExecutable = operation.trim().split(/[ \t]+/)[0];
    const command = resource
      ? executables.has(operationExecutable) ? `${operation} ${resource}` : resource
      : operation;
    // Compound shell syntax is not one permission. Unsupported syntax must go
    // through the fallback instead of inheriting the first command's approval.
    if (/[\r\n;&|`$<>"'\\(){}[\]*?!#]/.test(command)) return this.config.fallback;
    const [executable, ...args] = command.trim().split(/[ \t]+/);
    if (['sudo', 'doas', 'su'].includes(executable)) return this.config.commands.sudo;
    if (['curl', 'wget', 'ping', 'fetch'].includes(executable)) return this.config.commands.network;
    if (['vitest', 'jest', 'pytest'].includes(executable)) return this.config.commands.tests;
    if (['eslint', 'prettier', 'tsc'].includes(executable)) return this.config.commands.lint;
    if (['python', 'python3'].includes(executable) && args[0] === '-m') {
      if (args[1] === 'pytest') return this.config.commands.tests;
      if (args[1] === 'pip' && args[2] === 'install') return this.config.commands.package_install;
    }
    if ((executable === 'node' && args[0] === '--test') ||
        (['go', 'cargo'].includes(executable) && args[0] === 'test')) return this.config.commands.tests;
    if (['pip', 'pip3'].includes(executable) && args[0] === 'install') return this.config.commands.package_install;
    if (executable === 'npx') return this.config.commands.package_install;
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(executable)) {
      if (['install', 'i', 'ci', 'add', 'exec', 'dlx', 'x'].includes(args[0])) return this.config.commands.package_install;
      const script = args[0] === 'run' ? args[1] : args[0];
      if (/^test(?::[a-zA-Z0-9_-]+)?$/.test(script ?? '')) return this.config.commands.tests;
      if (/^(?:lint|typecheck)(?::[a-zA-Z0-9_-]+)?$/.test(script ?? '')) return this.config.commands.lint;
    }
    if (executable === 'git') {
      if (args[0] === 'push') {
        return args.some((arg) => arg === '-f' || arg.startsWith('--force'))
          ? this.config.git.force_push : this.config.git.push;
      }
      if (args[0] === 'merge' && args.includes('main')) return this.config.git.merge_main;
      if (args[0] === 'commit') return this.config.git.commit;
    }
    return this.config.fallback;
  }

  public recordApproval(
    category: string,
    resource: string,
    decision: PermissionDecision,
    scope: InteractionScope = 'task',
    taskId?: string,
    runId?: string,
  ): void {
    const memKey = `${category}:${resource}`;
    this.inMemoryApprovals.set(memKey, { decision, scope, taskId, runId });
  }

  public clearApprovals(): void {
    this.inMemoryApprovals.clear();
  }
}
