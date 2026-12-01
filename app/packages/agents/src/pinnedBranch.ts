// A branch picked with "@" is the question's scope, not a hint: every data query is filtered to it.
// Purview still applies in the semantic layer, so a pinned branch outside it is refused there.
import type { ContextRef } from '@dinext/block-schemas';
import type { SemanticQueryInput, SemanticService } from '@dinext/semantic';

/** The branch names behind the turn's branch chips, spelled as the warehouse spells them. */
export function pinnedBranches(context: ContextRef[], svc: Pick<SemanticService, 'dimensionValues'>): string[] {
  const known = svc.dimensionValues.branch ?? [];
  const names = context
    .filter((c) => c.type === 'hierarchy_node')
    .map((c) => (/^loc:(.+)$/.exec(c.ref)?.[1] ?? c.label.replace(/^Branch:\s*/i, '')).trim().toLowerCase())
    .map((n) => known.find((k) => k.toLowerCase() === n))
    .filter((n): n is string => Boolean(n));
  return [...new Set(names)];
}

export type PinOutcome = { applied: true } | { applied: false; reason: 'none' | 'named' | 'not_by_branch'; metric?: string };

/**
 * Adds the pinned branches as a branch filter. A query that already filters by branch keeps the
 * person's own words; a metric that can't be split by branch is left whole and says so.
 */
export function scopeToBranches(request: SemanticQueryInput, branches: string[], svc: Pick<SemanticService, 'model'>): { request: SemanticQueryInput; pin: PinOutcome } {
  if (!branches.length) return { request, pin: { applied: false, reason: 'none' } };
  if ((request.filters ?? []).some((f) => f.dimension === 'branch')) return { request, pin: { applied: false, reason: 'named' } };
  const whole = request.metrics.find((m) => !svc.model.metrics[m]?.dimensionsAllowed.includes('branch'));
  if (whole) return { request, pin: { applied: false, reason: 'not_by_branch', metric: svc.model.metrics[whole]?.label ?? whole } };
  return { request: { ...request, filters: [...(request.filters ?? []), { dimension: 'branch', op: 'in', values: branches }] }, pin: { applied: true } };
}

/** One sentence for an answer whose metric can't be limited to the pinned branch. */
export const notByBranch = (metric: string, branches: string[]) => `${metric} isn’t kept by branch, so this is for the whole institution, not ${branches.join(' and ')}.`;
