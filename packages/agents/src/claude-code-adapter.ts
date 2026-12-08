import {
  AgentCapabilities,
  AgentContext,
} from '@taskforge/shared';

import { BaseCliAdapter, CliAdapterOptions } from './base-cli-adapter.js';
import { parseClaudeAuthStatus, type AuthStatus } from './auth-status.js';
import { isReadOnlyAgentContext } from './execution-policy.js';
import {
  parseClaudeStructuredOutput,
  type StructuredQueryRequest,
  type StructuredQueryResult,
} from './structured-output.js';

export class ClaudeCodeAdapter extends BaseCliAdapter {
  readonly id = 'claude';
  readonly name = 'Claude Code';
  readonly binaryName = 'claude';
  readonly stdinMode = 'interactive';
  readonly permissionProtocol = 'structured';

  protected providerEnvAllow(): string[] {
    return ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
  }

  private readonly hasCustomDefaultArgs: boolean;

  constructor(options: CliAdapterOptions = {}) {
    const hasCustom = Boolean(options.defaultArgs && options.defaultArgs.length > 0);
    const defaultArgs =
      hasCustom && options.defaultArgs
        ? options.defaultArgs
        // Orchestrated assignments are ephemeral so hundreds of stray sessions do not pile
        // up in ~/.claude/projects. Direct Mode opts into native session persistence via
        // `context.persistProviderSession` / `context.providerSessionId`.
        : ['--output-format=stream-json', '--verbose', '--no-session-persistence', '-p'];
    super({
      ...options,
      defaultArgs,
    });
    this.hasCustomDefaultArgs = hasCustom;
  }

  /**
   * In headless mode Claude Code does not edit files unless told it may: a write is "denied
   * because write permission hasn't been granted" and the run ends with no changes (seen on a
   * fresh project; a project the user had already set up by hand worked). TaskForge states what
   * each assignment may do instead of depending on the user's settings: edits are accepted
   * (inside the isolated worktree) when it may change files. Other tools, including shell
   * commands, stay under the normal permission checks. Read-only assignments are left as they
   * are, and any permission flag the user put in the agent's `defaultArgs` is respected.
   */
  protected formatArgs(prompt: string, context?: AgentContext): string[] {
    let args = super.formatArgs(prompt, context);
    const userArgs = this.options.defaultArgs ?? [];
    const modelChosenByUser = userArgs.some((a) => a === '--model' || a.startsWith('--model='));
    const effortChosenByUser = userArgs.some((a) => a === '--effort' || a.startsWith('--effort='));

    const insertBeforePrompt = (flags: string[]) => {
      if (flags.length === 0) return;
      const at = args.indexOf('-p');
      const insertAt = at >= 0 ? at : args.length - 1;
      args = [...args.slice(0, insertAt), ...flags, ...args.slice(insertAt)];
    };

    if (!this.hasCustomDefaultArgs && (context?.persistProviderSession || context?.providerSessionId)) {
      args = args.filter((a) => a !== '--no-session-persistence');
    }
    if (!this.hasCustomDefaultArgs && context?.providerSessionId) {
      insertBeforePrompt(['--resume', context.providerSessionId]);
    }
    if (!modelChosenByUser && this.options.model) {
      insertBeforePrompt(['--model', this.options.model]);
    }
    const effectiveEffort = this.resolveEffectiveEffort(context);
    if (!effortChosenByUser && effectiveEffort) {
      insertBeforePrompt(['--effort', effectiveEffort]);
    }
    const chosenByUser = userArgs.some(
      (a) =>
        a.startsWith('--permission-mode') ||
        a.startsWith('--allowedTools') ||
        a.startsWith('--allowed-tools') ||
        a.includes('skip-permissions'),
    );
    if (chosenByUser || !context) return args;
    const readOnly = isReadOnlyAgentContext(context);
    if (readOnly) return args;
    // The prompt follows `-p`, so the flags go before it.
    insertBeforePrompt(['--permission-mode', 'acceptEdits']);
    return args;
  }

  async capabilities(): Promise<AgentCapabilities> {
    const base = await super.capabilities();
    return {
      ...base,
      stdinMode: 'interactive',
      permissionProtocol: 'structured',
      questionProtocol: 'structured',
    };
  }

  async authStatus(): Promise<AuthStatus> {
    try {
      const { stdout } = await this.runQuickCommand(['auth', 'status', '--json']);
      return parseClaudeAuthStatus(stdout);
    } catch {
      return { state: 'unknown' };
    }
  }

  /**
   * `claude -p` with only the read tools and a turn limit, the answer shape enforced by `--json-schema`.
   * The success output has not been checked against a signed-in install (see the parser).
   */
  async structuredQuery(request: StructuredQueryRequest): Promise<StructuredQueryResult> {
    const stdout = await this.runForStructuredAnswer(
      [
        '-p',
        request.prompt,
        '--output-format',
        'json',
        '--json-schema',
        JSON.stringify(request.schema),
        '--allowedTools',
        'Read',
        'Grep',
        'Glob',
        '--max-turns',
        '8',
        '--no-session-persistence',
      ],
      request,
    );
    return parseClaudeStructuredOutput(stdout);
  }
}
