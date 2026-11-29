// Follow-through (persona review F4): work handed to someone else stays on the giver's day until it is
// done, and a failed data check can be handed to its fixer from the list (P1).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiquidityService, OperationsService, TaskService } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { liquidityModule, operationsModule, tasksModule } from '../src/index.ts';

describe('asking what is waiting on others', () => {
  const spec = tasksModule({} as TaskService, {} as OperationsService, () => '2026-10-26');
  it('routes to the delegated list', () => {
    for (const q of ['Show the tasks I gave others', 'What’s waiting on others?', 'What have I delegated?']) {
      expect(spec.request.test(q), q).toBe(true);
      expect(spec.plan(q, {} as never)).toEqual({ tool: 'tsk_delegated', args: {} });
    }
  });
});

describe('the liquidity early warning (E2)', () => {
  const spec = liquidityModule({} as LiquidityService);
  it('routes when liquid assets could fall below policy', () => {
    for (const q of ['When could liquid assets fall below policy?', 'Show the liquidity early warning']) expect(spec.plan(q, {} as never), q).toEqual({ tool: 'liq_early_warning', args: {} });
  });
});

describe.skipIf(!(await warehouseAvailable('dinext_t_test_bank')))('the early warning on a bank', () => {
  it('names the month liquid assets cross the minimum and the draw that holds it', async () => {
    const pool = tenantPool('dinext_t_test_bank');
    try {
      const a = await new LiquidityService(pool, 'bank').analysis();
      expect(a.projection).toHaveLength(6);
      for (const [i, p] of a.projection.entries()) if (i) expect(p.runoff).toBeGreaterThanOrEqual(a.projection[i - 1]!.runoff);
      for (const p of a.projection) expect(p.below).toBe(p.ratio < 10);
      for (const p of a.projection.filter((x) => x.below)) expect(p.drawToPolicy).toBeGreaterThan(0);
    } finally {
      await pool.end();
    }
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('follow-through on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());

  it('lists what someone gave others, open first', async () => {
    const d = await new TaskService(pool).delegated({ userId: 'u_dana', name: 'Dana Lee' });
    expect(Array.isArray(d.open)).toBe(true);
    expect(d.open.every((i) => i.open)).toBe(true);
    expect(d.done.every((i) => !i.open)).toBe(true);
  });

  it('gives each failed check an owner from the list', async () => {
    const ops = new OperationsService(pool);
    const spec = operationsModule(ops);
    const ctx = { user: { id: 'u_priya', name: 'Priya Shah' }, modules: ['operations'], runId: 'R-ops', threadId: 't' };
    const out = (await spec.tools.find((t) => t.name === 'ops_checks_list')!.run({ failed_only: true } as never, ctx as never)) as { text: string; blocks: { data: { rowActions?: { actions?: { label: string; link: string }[] }[] } }[]; suggestions?: string[] };
    if (!(await ops.checks(true)).failed) return;
    const actions = out.blocks[0]!.data.rowActions![0]!.actions!;
    expect(actions[0]!.label).toBe('See the failing rows');
    const first = actions.find((a) => a.label === 'Raise with Sam')!;
    expect(first.label).toBe('Raise with Sam');
    expect(decodeURIComponent(first.link)).toMatch(/^\/c\/new\?q=Create a task for Sam Taylor to fix the \d[\d,]* .+ rows failing the check “.+”$/);
  });
});
