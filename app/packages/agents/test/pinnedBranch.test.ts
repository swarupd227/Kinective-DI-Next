// @vitest-environment node
// A branch picked with "@" scopes the data question: "@Westport delinquency ratio" answers for
// Westport, not every branch. The filter is added in code, so it holds whatever the model plans.
import { describe, expect, it } from 'vitest';
import type { ContextRef } from '@dinext/block-schemas';
import { SemanticService } from '@dinext/semantic';
import { tenantPool, warehouseAvailable } from '@dinext/tenant-db';
import { notByBranch, pinnedBranches, scopeToBranches } from '../src/pinnedBranch.ts';
import { runOffline, type RunSink } from '../src/index.ts';

const svc = {
  dimensionValues: { branch: ['Westport', 'Northgate', 'Downtown'] },
  model: { metrics: { delinquency_ratio_60_plus: { label: 'Delinquency ratio (60+ days)', dimensionsAllowed: ['branch', 'loan_category'] }, net_income: { label: 'Net income', dimensionsAllowed: [] } } },
} as unknown as SemanticService;
const chip = (ref: string, label: string): ContextRef => ({ type: 'hierarchy_node', ref, label });

describe('a branch picked with @', () => {
  it('reads the branch from the chip, spelled as the warehouse spells it', () => {
    expect(pinnedBranches([chip('loc:westport', 'Branch: Westport')], svc)).toEqual(['Westport']);
    expect(pinnedBranches([chip('b1', 'Branch: northgate')], svc)).toEqual(['Northgate']);
    // Members, unknown branches and repeats add nothing.
    expect(pinnedBranches([{ type: 'member', ref: 'mbr_1', label: 'Ana Jacobs' }, chip('loc:atlantis', 'Branch: Atlantis'), chip('loc:westport', 'Branch: Westport'), chip('loc:westport', 'Westport')], svc)).toEqual(['Westport']);
  });

  it('filters the query to the branch', () => {
    const { request, pin } = scopeToBranches({ metrics: ['delinquency_ratio_60_plus'] }, ['Westport'], svc);
    expect(pin).toEqual({ applied: true });
    expect(request.filters).toEqual([{ dimension: 'branch', op: 'in', values: ['Westport'] }]);
  });

  it('keeps a branch the person named, and says when a metric isn’t kept by branch', () => {
    const named = { metrics: ['delinquency_ratio_60_plus'], filters: [{ dimension: 'branch', op: 'in' as const, values: ['Downtown'] }] };
    expect(scopeToBranches(named, ['Westport'], svc)).toEqual({ request: named, pin: { applied: false, reason: 'named' } });
    const whole = scopeToBranches({ metrics: ['net_income'] }, ['Westport'], svc);
    expect(whole.pin).toEqual({ applied: false, reason: 'not_by_branch', metric: 'Net income' });
    expect(whole.request.filters).toBeUndefined();
    expect(notByBranch('Net income', ['Westport'])).toBe('Net income isn’t kept by branch, so this is for the whole institution, not Westport.');
    expect(scopeToBranches({ metrics: ['net_income'] }, [], svc).pin).toEqual({ applied: false, reason: 'none' });
  });
});

const up = await warehouseAvailable('dinext_t_test_cu');

describe.skipIf(!up)('the offline answer with a pinned branch', () => {
  it('answers for that branch only', async () => {
    const pool = tenantPool('dinext_t_test_cu');
    {
      const semantic = await SemanticService.create(pool, 'test_cu', 'credit_union');
      const branch = semantic.dimensionValues.branch![0]!;
      const texts: string[] = [];
      const s: RunSink = { signal: new AbortController().signal, routing: () => {}, plan: () => 'blk_plan00000000', step: () => {}, text: async (m) => void texts.push(m), block: async () => {}, suggestion: () => {} };
      const ask = (q: string, branches: string[]) => runOffline(q, semantic, { canViewSql: false }, 'R-pin', s, 'credit_union', branches);
      const all = await ask('What is the delinquency ratio by branch?', []);
      expect(all.request?.dimensions).toContain('branch');
      const one = await ask('What is the delinquency ratio by branch?', [branch]);
      expect(one.request?.dimensions ?? []).not.toContain('branch');
      expect(one.request?.filters).toContainEqual({ dimension: 'branch', op: 'in', values: [branch] });
      expect(texts.at(-1)).toContain(`for ${branch}`);
    }
  }, 60_000);
});
