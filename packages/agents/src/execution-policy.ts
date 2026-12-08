import type { AgentContext } from '@taskforge/shared';

/** Any read-only constraint wins over a contradictory or omitted writable flag. */
export function isReadOnlyAgentContext(context: AgentContext): boolean {
  return (
    context.mutationAllowed === false ||
    Boolean(context.task?.forbiddenChanges?.some((rule) => rule === '*' || rule === '**')) ||
    context.task?.completionMode === 'report' ||
    context.task?.completionMode === 'review'
  );
}
