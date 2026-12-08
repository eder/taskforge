import type { AgentSessionSnapshot, AgentPlanStep } from './session-store.js';
import type { ToolDefinition } from './types.js';

export type AgentPlan = AgentSessionSnapshot['plan'];

/** A short, durable work plan. Completing a step records intent, not test evidence. */
export function validatePlan(args: Record<string, unknown>): string | undefined {
  if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > 32) {
    return 'steps must contain between 1 and 32 steps.';
  }
  const ids = new Set<string>();
  let active = 0;
  for (const value of args.steps) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Each step must be an object.';
    const step = value as Record<string, unknown>;
    if (typeof step.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(step.id)) {
      return 'Each step needs an id of 1–64 letters, digits, underscores or hyphens, starting with a letter or digit.';
    }
    if (ids.has(step.id)) return `Duplicate step id: ${step.id}.`;
    ids.add(step.id);
    if (typeof step.title !== 'string' || !step.title.trim() || step.title.length > 300) {
      return 'Each step needs a non-empty title of at most 300 characters.';
    }
    if (!['pending', 'in_progress', 'completed', 'blocked'].includes(String(step.status))) {
      return `Invalid status for step ${step.id}.`;
    }
    if (step.status === 'in_progress') active += 1;
  }
  if (active > 1) return 'Only one step may be in_progress at a time.';
  for (const field of ['goal', 'explanation']) {
    if (args[field] !== undefined && (typeof args[field] !== 'string' || args[field].length > 2_000)) {
      return `${field} must be a string of at most 2000 characters.`;
    }
  }
  return undefined;
}

export function formatAgentPlan(plan: AgentPlan): string {
  if (plan.steps.length === 0) return 'No work plan yet. Use /plan <goal> to inspect the project and create one.';
  const badges: Record<AgentPlanStep['status'], string> = {
    pending: '[ ]', in_progress: '[>]', completed: '[x]', blocked: '[!]',
  };
  return [
    ...(plan.goal ? [plan.goal, ''] : []),
    ...plan.steps.map((step) => `${badges[step.status]} ${step.title} (${step.id})`),
    ...(plan.explanation ? ['', plan.explanation] : []),
  ].join('\n');
}

export function createPlanTool(update: (plan: AgentPlan) => void): ToolDefinition {
  return {
    name: 'update_plan',
    description: 'Create or update the durable plan for this session. Use stable step ids, at most one in_progress step, and mark steps completed only after their work is done. Allowed in plan and code modes; this changes session metadata, not project files.',
    risk: 'read',
    parallelSafe: false,
    parameters: {
      type: 'object',
      required: ['steps'],
      properties: {
        goal: { type: 'string', description: 'The current objective.' },
        explanation: { type: 'string', description: 'A short explanation of progress or a blocker.' },
        steps: {
          type: 'array',
          items: {
            type: 'object', required: ['id', 'title', 'status'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
            },
          },
        },
      },
    },
    validateArgs: validatePlan,
    async execute(args) {
      const error = validatePlan(args);
      if (error) return { ok: false, output: error };
      const plan: AgentPlan = {
        steps: (args.steps as AgentPlanStep[]).map(({ id, title, status }) => ({ id, title: title.trim(), status })),
        ...(typeof args.goal === 'string' ? { goal: args.goal.trim() } : {}),
        ...(typeof args.explanation === 'string' ? { explanation: args.explanation.trim() } : {}),
      };
      update(plan);
      return { ok: true, output: formatAgentPlan(plan), data: { plan } };
    },
  };
}
