// A credit union's concentration risk: which questions reach it, and figures that agree with the loans.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConcentrationService } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { concentrationModule, cuConcentrationPick, CU_CONCENTRATION_REQUEST } from '../src/concentration.ts';

describe('credit union concentration questions', () => {
  it('takes concentration questions, and leaves a task about one to the tasks agent', () => {
    for (const q of ['Do we have any concentration risk?', 'What is our loan concentration by product type', 'What is our exposure to one employer group?', 'Show the concentration in indirect auto by branch']) expect(CU_CONCENTRATION_REQUEST.test(q), q).toBe(true);
    expect(CU_CONCENTRATION_REQUEST.test('Create a task to review the indirect auto concentration with ALCO')).toBe(false);
    expect(cuConcentrationPick('Show the concentration in indirect auto by branch')).toEqual({ product: 'indirect' });
    expect(cuConcentrationPick('Show the concentration in first mortgages by branch')).toEqual({ product: 'mortgages' });
    expect(cuConcentrationPick('Show the concentration in employer group Tri-County Electric Co-op')).toEqual({ employer: 'Tri-County Electric Co-op' });
    expect(cuConcentrationPick('Do we have any concentration risk?')).toEqual({});
    expect(cuConcentrationPick('Show the concentration in all auto by branch')).toEqual({ product: 'auto' });
    expect(cuConcentrationPick('Show the concentration in cards and personal loans by branch')).toEqual({ product: 'unsecured' });
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('credit union concentration on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());

  it('measures each limit from the loans, one product by branch and one employer group', async () => {
    const svc = new ConcentrationService(pool);
    const d = (await svc.creditUnion({ product: 'indirect' }))!;
    expect(d.products.reduce((s, p) => s + p.pctOfLoans, 0)).toBeCloseTo(100, 4);
    expect(d.branches.reduce((s, b) => s + b.balance, 0)).toBeCloseTo(d.product!.balance, 0);
    expect(d.lines.every((l) => (l.value > l.limit) === (l.status === 'Over'))).toBe(true);
    // A combined limit drills to both of its products.
    for (const [product, parts] of [['auto', ['indirect', 'direct']], ['unsecured', ['cards', 'personal']]] as const) {
      const g = (await svc.creditUnion({ product }))!;
      const want = d.products.filter((p) => (parts as readonly string[]).includes(p.key)).reduce((s, p) => s + p.balance, 0);
      expect(g.product!.balance, product).toBeCloseTo(want, 0);
      expect(g.branches.reduce((s, b) => s + b.balance, 0), product).toBeCloseTo(want, 0);
      expect(new Set(g.branches.map((b) => b.branch)).size, product).toBe(g.branches.length);
    }
    const e = (await svc.creditUnion({ employer: d.employers[0]!.employer }))!;
    expect(e.holdings.filter((h) => h.kind === 'Loan').reduce((s, h) => s + h.balance, 0)).toBeCloseTo(e.employer!.loans, 0);
    expect(concentrationModule(svc, 'credit_union').agent).toBe('Concentration');
  });
});
