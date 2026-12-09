import { describe, expect, it, vi } from 'vitest';
import { CoordinatorAgent } from '../src/v2/coordinator-agent.js';
import { PolicyGate } from '../src/v2/policy-gate.js';
import { validateToolArguments } from '../src/v2/tool-validation.js';
import type { ToolApprovalCategory, ToolCall, ToolDefinition } from '../src/v2/types.js';

const noop = async () => ({ ok: true, output: 'ok' });
function mutation(category: ToolApprovalCategory): ToolDefinition {
  return { name: `mutate_${category}`, description: category, risk: 'confirm', approvalCategory: category, parameters: { type: 'object', properties: {} }, execute: noop };
}

describe('Agent mode is a deterministic permission boundary', () => {
  it('defaults to code and exposes explicit transitions', () => {
    const policy = new PolicyGate('/tmp');
    expect(policy.getMode()).toBe('code');
    policy.setMode('plan');
    expect(policy.getMode()).toBe('plan');
    policy.setMode('code');
    expect(policy.getMode()).toBe('code');
  });

  it.each(['shell', 'file_write', 'worktree_run', 'delivery'] as const)('denies %s in plan mode despite auto/session approval', (category) => {
    const policy = new PolicyGate('/tmp', { mode: 'plan', autoApprove: true });
    policy.allowCategoryForSession(category);
    const tool = mutation(category);
    expect(policy.evaluate(tool, { id: 'call', name: tool.name, args: {} })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('Plan mode') });
    policy.setMode('code');
    expect(policy.evaluate(tool, { id: 'call', name: tool.name, args: {} }).decision).toBe('allow');
  });

  it('scopes workflow autonomy to worktree execution and local apply, never broad mutations', () => {
    const policy = new PolicyGate('/tmp');
    const make = (name: string, category: ToolApprovalCategory, args: Record<string, unknown> = {}) => ({
      ...mutation(category), name, risk: 'confirm' as const,
      approvalCategory: category,
      call: { id: name, name, args },
    });
    const decisions = [
      make('dispatch_worktree_tasks', 'worktree_run', { goal: 'Complete current phase' }),
      make('resume_worktree_run', 'worktree_run', { runId: 'run-1' }),
      make('deliver_work', 'delivery', { action: 'apply', runId: 'run-1' }),
    ];
    expect(decisions.every(({ call, ...tool }) => policy.evaluate(tool, call).decision === 'ask')).toBe(true);
    policy.setWorkflowAutoApprove(true);
    expect(policy.isWorkflowAutoApproveEnabled()).toBe(true);
    for (const { call, ...tool } of decisions) expect(policy.evaluate(tool, call).decision).toBe('allow');
    for (const [name, category, args] of [
      ['run_shell', 'shell', { command: 'rm -rf ../data' }],
      ['write_file', 'file_write', { path: 'notes.md' }],
      ['deliver_work', 'delivery', { action: 'open_pr' }],
      ['deliver_work', 'delivery', { action: 'discard' }],
      ['deliver_work', 'delivery', { action: 'commit' }],
      ['deliver_work', 'delivery', { action: 'undo' }],
      ['record_project_memory', 'file_write', { action: 'add' }],
    ] as Array<[string, ToolApprovalCategory, Record<string, unknown>]>) {
      const { call, ...tool } = make(name, category, args);
      expect(policy.evaluate(tool, call).decision).toBe('ask');
    }
    policy.setMode('plan');
    for (const { call, ...tool } of decisions) expect(policy.evaluate(tool, call).decision).toBe('deny');
    policy.setMode('code');
    policy.resetSessionPermissions();
    expect(policy.isWorkflowAutoApproveEnabled()).toBe(false);
    for (const { call, ...tool } of decisions) expect(policy.evaluate(tool, call).decision).toBe('ask');
  });

  it('does not silently enable broad --yes when scoped workflow mode is selected', () => {
    const policy = new PolicyGate('/tmp', { autoApprove: true });
    policy.setWorkflowAutoApprove(true);
    expect(policy.isAutoApproveEnabled()).toBe(false);
    expect(policy.isWorkflowAutoApproveEnabled()).toBe(true);
    const tool = mutation('shell');
    expect(policy.evaluate(tool, { id: 's', name: tool.name, args: {} }).decision).toBe('ask');
    policy.setWorkflowAutoApprove(false);
    expect(policy.isWorkflowAutoApproveEnabled()).toBe(false);
  });

  it('allows read tools and session-plan metadata while planning', () => {
    const policy = new PolicyGate('/tmp', { mode: 'plan' });
    for (const name of ['read_file', 'update_plan']) {
      const tool: ToolDefinition = { name, description: name, risk: 'read', parameters: { type: 'object', properties: {} }, execute: noop };
      expect(policy.evaluate(tool, { id: name, name, args: {} }).decision).toBe('allow');
    }
  });

  it('evaluates conditional risk before granting auto approval', () => {
    const policy = new PolicyGate('/tmp', { mode: 'plan', autoApprove: true });
    const tool: ToolDefinition = { ...mutation('shell'), risk: (args) => args.read === true ? 'read' : 'confirm' };
    expect(policy.evaluate(tool, { id: 'r', name: tool.name, args: { read: true } }).decision).toBe('allow');
    expect(policy.evaluate(tool, { id: 'w', name: tool.name, args: { read: false } }).decision).toBe('deny');
  });
});

describe('Runtime tool argument validation', () => {
  const tool: ToolDefinition = {
    name: 'typed', description: 'typed', risk: 'confirm', execute: noop,
    parameters: {
      type: 'object', required: ['path', 'steps'], additionalProperties: false,
      properties: {
        path: { type: 'string' },
        count: { type: 'integer' },
        enabled: { type: 'boolean' },
        steps: { type: 'array', items: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['pending', 'done'] } } } },
      },
    },
  };

  it.each([
    [null, 'object'],
    [[], 'object'],
    [{ path: 'x' }, 'steps is required'],
    [{ path: 1, steps: [] }, 'path must be a string'],
    [{ path: 'x', steps: [], count: 0.5 }, 'integer'],
    [{ path: 'x', steps: [], count: Infinity }, 'integer'],
    [{ path: 'x', steps: [], enabled: 'true' }, 'boolean'],
    [{ path: 'x', steps: [null] }, 'object'],
    [{ path: 'x', steps: [{}] }, 'status is required'],
    [{ path: 'x', steps: [{ status: 'invalid' }] }, 'one of'],
    [{ path: 'x', steps: [], extra: true }, 'not allowed'],
  ])('rejects %j without coercion', (args, error) => {
    expect(validateToolArguments(tool, args)).toContain(error);
  });

  it('accepts valid nested arguments and runs cross-field validation', () => {
    expect(validateToolArguments(tool, { path: 'x', steps: [{ status: 'pending' }], count: 2, enabled: false })).toBeUndefined();
    expect(validateToolArguments({ ...tool, validateArgs: () => 'conflicting options' }, { path: 'x', steps: [] })).toBe('conflicting options');
  });

  it.each([
    { id: 'bad-json', name: 'typed', args: {}, argumentError: 'Invalid JSON' },
    { id: 'bad-schema', name: 'typed', args: { path: 'x', steps: [{ status: 10 }] } },
  ])('returns a recoverable result without approval or execution: $id', async (call: ToolCall) => {
    const execute = vi.fn(noop);
    const policy = new PolicyGate('/tmp');
    const evaluate = vi.spyOn(policy, 'evaluate');
    let turn = 0;
    const agent = new CoordinatorAgent({
      tools: [{ ...tool, execute }], policyGate: policy, buildSystemPrompt: () => 'test',
      modelClient: {
        id: 'fake', async describe() { return { provider: 'fake', model: 'fake', ready: true }; },
        async generateTurn(request) {
          if (turn++ === 0) return { providerLabel: 'fake', text: '', toolCalls: [call] };
          expect(request.messages.some((message) => message.role === 'tool' && message.results[0].output.includes('Invalid arguments'))).toBe(true);
          return { providerLabel: 'fake', text: 'correcting the invalid request', toolCalls: [] };
        },
      },
    });
    expect((await agent.runUserTurn('work', { repoRoot: '/tmp' })).kind).toBe('message');
    expect(evaluate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(agent.getPendingApproval()).toBeUndefined();
  });
});
