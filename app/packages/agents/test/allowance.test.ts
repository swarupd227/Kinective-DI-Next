// The allowance for credit losses: coverage and how it moved, the roll-forward, DI's estimate and a
// recession beside the booked figure, and coverage by loan type.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DelinquencyService } from '@dinext/di-core';
import type { ChartBlock, TableBlock } from '@dinext/block-schemas';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { tiedLoanExpense } from '../../tenant-db/src/allowanceTie.ts';
import { ALLOWANCE } from '../src/allowance.ts';
import { delinquencyModule, LOSS_RATIO } from '../src/delinquency.ts';

describe('allowance questions', () => {
  const spec = delinquencyModule({} as DelinquencyService);
  const tool = (t: string) => (spec.plan(t, {} as never) as { tool: string }).tool;

  it('answers each in code, with the right tool', () => {
    const asks: [string, string][] = [
      ['What is our allowance coverage?', 'dq_allowance'],
      ['Allowance for credit losses coverage (CECL reserve ÷ delinquent loans)', 'dq_allowance'],
      ['Why did our allowance coverage change?', 'dq_allowance_trend'],
      ['How has allowance coverage moved over the last year?', 'dq_allowance_trend'],
      ['Is our allowance enough?', 'dq_allowance_enough'],
      ['Are we under-reserved?', 'dq_allowance_enough'],
      ['Are our reserves adequate for the losses we expect?', 'dq_allowance_enough'],
      ['What would a recession add to our allowance?', 'dq_allowance_recession'],
      ['What was this quarter’s provision?', 'dq_provision'],
      ['What was our provision for credit losses this quarter?', 'dq_provision'],
      ['Allowance coverage by loan type', 'dq_allowance_types'],
    ];
    for (const [q, t] of asks) {
      expect(spec.exact!.test(q), q).toBe(true);
      expect(tool(q), q).toBe(t);
    }
  });

  it('leaves the segment split, definitions, charts and loss ratios where they were', () => {
    for (const q of ['Where is the allowance by loan segment?', 'How is the allowance calculated?', 'Chart allowance to total loans', 'Did the provision for credit losses jump, and which loan portfolio caused it?', 'What is our net charge-off ratio?', 'What are our roll rates?', 'Which users have access to provision accounts?']) expect(ALLOWANCE.test(q), q).toBe(false);
    expect(LOSS_RATIO.test('What is our net charge-off ratio?')).toBe(true);
  });

  it('leaves a bank’s allowance to its CECL agent', () => {
    const bank = delinquencyModule({} as DelinquencyService, {}, 'bank');
    expect(bank.exact!.test('Is our allowance enough?')).toBe(false);
    expect(bank.tools.map((t) => t.name)).not.toContain('dq_allowance');
  });

  it('ties each quarter’s expense to the allowance, starting a new year at zero', () => {
    const q = (end: string, allowance: number, off: number, back: number) => ({ end, allowance, chargeOffsYtd: off, recoveriesYtd: back, loanExpenseYtd: 999 });
    expect(tiedLoanExpense([q('2025-09-30', 100, 30, 5), q('2025-12-31', 110, 40, 8), q('2026-03-31', 112, 9, 1)])).toEqual([999, 999 + 10 + 7, 2 + 8]);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('the allowance on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());
  const ctx = { user: { id: 'u_dana', name: 'Dana Lee' }, modules: ['delinquency', 'budget'], runId: 'R-acl', threadId: 't' };
  type View = { text: string; blocks?: (TableBlock | ChartBlock)[] };
  const run = async (n: string, c: object = ctx) => (await delinquencyModule(new DelinquencyService(pool)).tools.find((t) => t.name === n)!.run({} as never, c as never)) as View;
  const rows = (v: View) => v.blocks!.find((b): b is TableBlock => b.type === 'table')!.data.rows!;

  it('rolls forward from every filing to the next', async () => {
    const all = await new DelinquencyService(pool).allowanceQuarters();
    expect(all.length).toBeGreaterThanOrEqual(5);
    expect(tiedLoanExpense(all.map((q) => ({ end: q.quarterEnd, ...q }))).map(Math.round)).toEqual(all.map((q) => Math.round(q.loanExpenseYtd)));
    const v = await run('dq_provision');
    expect(JSON.stringify(rows(v))).not.toContain('Other changes');
    expect(v.text).toMatch(/for Q\d 2026 alone is \*\*\$\d\.\d\dM\*\*/);
  });

  it('says coverage, how it moved and what moved it', async () => {
    expect((await run('dq_allowance')).text).toMatch(/\*\*\d+%\*\* of the .* 60\+ days past due.*years\*\* of losses/s);
    const v = await run('dq_allowance_trend');
    expect(v.text).toMatch(/Most of the change came from \*\*(delinquency|the allowance)\*\*/);
    expect(v.blocks!.map((b) => b.type)).toEqual(['chart', 'table']);
  });

  it('puts DI’s estimate and a recession beside the booked allowance', async () => {
    const v = await run('dq_allowance_enough');
    expect(v.text).toContain('not your CECL model');
    expect(rows(v).at(-1)!.category).toBe('All loans');
    const r = await run('dq_allowance_recession');
    expect(rows(r).map((x) => x.forecast)).toEqual(['Today’s mix', 'Adverse recession', 'Severe recession']);
  });

  it('splits coverage by loan type, and keeps the estimate from those who don’t plan', async () => {
    const v = await run('dq_allowance_types');
    expect(v.text).toContain('DI’s own');
    expect(rows(v).at(-1)!.category).toBe('All loans');
    const branch = { ...ctx, modules: ['delinquency'], purviewBranches: ['Westport'] };
    expect((await run('dq_allowance_enough', branch)).blocks).toBeUndefined();
    expect((await run('dq_allowance_types', branch)).text).toContain('at Westport');
    expect((await run('dq_allowance', branch)).text).toContain('whole institution’s figures');
  });
});
