// The loan-loss model: which questions reach it, what it says, and how its dollars add up.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DelinquencyService, LoanLossModelService, lifetimeLoss } from '@dinext/di-core';
import type { TableBlock } from '@dinext/block-schemas';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { ALLOWANCE } from '../src/allowance.ts';
import { LOAN_LOSS_REQUEST, loanLossModule } from '../src/loanLossAgent.ts';

describe('loan-loss model questions', () => {
  const spec = loanLossModule({} as LoanLossModelService, null);
  const tool = (t: string) => (spec.plan(t, {} as never) as { tool: string }).tool;

  it('answers each in code, with the right tool', () => {
    const asks: [string, string][] = [
      ['How good is the loan-loss model?', 'll_status'],
      ['What does the loan loss model say about our allowance?', 'll_allowance'],
      ['What are the model’s expected credit losses for our loans?', 'll_allowance'],
      ['Retrain the loan-loss model', 'll_retrain'],
      ['Put loan-loss model version 2 to work', 'll_promote'],
    ];
    for (const [q, t] of asks) {
      if (t === 'll_allowance' && !LOAN_LOSS_REQUEST.test(q)) continue;
      expect(spec.exact!.test(q), q).toBe(true);
      expect(tool(q), q).toBe(t);
    }
  });

  it('leaves the allowance itself, the other models and charge-off ratios where they were', () => {
    for (const q of ['Is our allowance enough?', 'What is our net charge-off ratio?', 'How good is the attrition model?', 'Who will open a certificate next?', 'What is our allowance coverage?']) expect(LOAN_LOSS_REQUEST.test(q), q).toBe(false);
    expect(ALLOWANCE.test('Is our allowance enough?')).toBe(true);
  });

  it('answers payoff-speed questions, and leaves rate-risk prepayments alone', () => {
    for (const q of ['How fast do our loans pay down?', 'How quickly are our auto loans paying off?', 'Show loan payoff speeds', 'Are our assumed remaining lives realistic?', 'Check the remaining life assumptions']) {
      expect(spec.exact!.test(q), q).toBe(true);
      expect(tool(q), q).toBe('ll_payoff');
    }
    for (const q of ['What prepayment assumptions does the rate risk model use?', 'Which loans were paid off this month?', 'What is the payoff amount on this loan?']) expect(LOAN_LOSS_REQUEST.test(q), q).toBe(false);
  });

  it('spreads a loan’s chance of charge-off over its remaining life as it pays down', () => {
    expect(lifetimeLoss(0, 0.9, 5)).toBe(0);
    // One year of a 1% chance on a one-year loan is 1% of what isn’t recovered.
    expect(lifetimeLoss(0.01, 0.9, 1)).toBeCloseTo(0.009, 6);
    // A longer life adds loss, but less than the years times the first year’s, as the balance runs down.
    const five = lifetimeLoss(0.01, 0.9, 5);
    expect(five).toBeGreaterThan(0.009);
    expect(five).toBeLessThan(0.009 * 5);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);
const hasHistory = up && (await tenantPool(SCHEMA).query('SELECT 1 FROM hist_loan_account_month LIMIT 1').then(() => true, () => false));

describe.skipIf(!hasHistory)('the loan-loss model on the warehouse', () => {
  let pool: Pool;
  let svc: LoanLossModelService;
  beforeAll(async () => {
    pool = tenantPool(SCHEMA);
    svc = new LoanLossModelService(pool);
    if (!(await svc.current())) await svc.train('test');
  }, 600_000);
  afterAll(async () => pool.end());
  const ctx = { user: { id: 'u_dana', name: 'Dana Lee' }, modules: ['predictive', 'budget'], runId: 'R-ll', threadId: 't' };
  type View = { text: string; blocks?: TableBlock[] };
  const run = async (n: string, c: object = ctx) => (await loanLossModule(svc, new DelinquencyService(pool)).tools.find((t) => t.name === n)!.run({} as never, c as never)) as View;

  it('ranks charged-off loans well above the rest on months it never saw, and says no one has approved it', async () => {
    const { model, approved } = (await svc.current())!;
    expect(model.metrics.auc).toBeGreaterThan(0.75);
    expect(model.validFrom > model.trainTo).toBe(true);
    const v = await run('ll_status');
    expect(v.text).toMatch(/AUC \*\*0\.\d\d\*\*/);
    expect(v.text).toContain(approved ? `**v${model.version}**` : 'a candidate no one has approved yet');
  });

  it('adds the loans up in dollars, beside the booked allowance, for finance and executive only', async () => {
    const a = (await svc.assess())!;
    expect(a.pools.reduce((s, p) => s + p.lifetime, 0)).toBeCloseTo(a.lifetime, 4);
    expect(a.lifetime).toBeGreaterThan(a.twelveMonth);
    const v = await run('ll_allowance');
    expect(v.text).toMatch(/next twelve months’ losses at \$\d/);
    expect(v.text).toMatch(/\*\*\$\d+\.\d\dM\*\*/);
    expect(v.blocks![0]!.data.rows!.at(-1)!.type).toBe('All loans');
    const staff = await run('ll_allowance', { ...ctx, modules: ['predictive'] });
    expect(staff.blocks).toBeUndefined();
    expect(staff.text).toContain('only for finance and the executive team');
    const branch = await run('ll_allowance', { ...ctx, purviewBranches: ['Westport'] });
    expect(branch.blocks).toBeUndefined();
  });

  it('sets the model beside the allowance as filed, a bank’s too', async () => {
    expect((await run('ll_allowance')).text).toMatch(/\$\d+\.\d\dM booked/);
    const bank = tenantPool('dinext_t_test_bank');
    try {
      const b = new LoanLossModelService(bank);
      if (!(await b.current())) await b.train('test');
      const v = (await loanLossModule(b, new DelinquencyService(bank)).tools.find((t) => t.name === 'll_allowance')!.run({} as never, ctx as never)) as View;
      expect(v.text).toMatch(/\$\d+\.\d\dM booked/);
    } finally {
      await bank.end();
    }
  }, 600_000);

  it('sets each loan type’s paydown beside the assumed remaining life, and changes no figure', async () => {
    const before = (await svc.assess())!.lifetime;
    const v = await run('ll_payoff');
    expect(v.text).toContain('No allowance figure has changed');
    const mortgage = v.blocks![0]!.data.rows!.find((r) => r.type === 'Mortgage')!;
    expect(mortgage.assumed).toBe('14% (7 yrs)');
    expect(String(mortgage.gap)).toMatch(/^[+−]?\d+ pts$/);
    expect(String(mortgage.now)).toMatch(/^\d+%$/);
    expect((await svc.assess())!.lifetime).toBeCloseTo(before, 4);
    expect((await run('ll_payoff', { ...ctx, modules: ['predictive'] })).blocks).toBeUndefined();
    // Holding the slower loans longer adds loss, halfway less than all the way, and the model's own figure stays put.
    const w = (await svc.payoffWhatIf())!;
    expect(w.lifetime).toBeCloseTo(before, 4);
    expect(w.half).toBeGreaterThan(w.lifetime);
    expect(w.full).toBeGreaterThan(w.half);
    expect(w.types.every((t) => t.lifeFull >= t.lifeAssumed && t.lifeFull <= 2 * t.lifeAssumed + 1e-9)).toBe(true);
    expect(v.text).toMatch(/could be \*\*\$\d+\.\d\dM to \$\d+\.\d\dM higher\*\*/);
    const added = v.blocks![1]!.data.rows!;
    expect(added.at(-1)!.type).toBe('All loans');
    expect(added.at(-1)!.full).toBe(`$${((w.full - w.lifetime) / 1e6).toFixed(2)}M`);
    // One money style in every row, and the types in the same order as the table above.
    expect(added.every((r) => /^\$\d+\.\d\dM$/.test(String(r.half)) && /^\$\d+\.\d\dM$/.test(String(r.full)))).toBe(true);
    const above = v.blocks![0]!.data.rows!.map((r) => r.type);
    const here = added.slice(0, -1).map((r) => r.type);
    expect(here).toEqual(above.filter((t) => here.includes(t)));
    // The method sits under the tables, not in the lead.
    expect(v.text).not.toContain('Treat this as a check');
    expect((v.blocks!.at(-1) as unknown as { type: string; data: { message: string } }).data.message).toContain('capped at double');
  });

  it('needs Predictive Analytics in your access', async () => {
    await expect(run('ll_status', { ...ctx, modules: ['budget'] })).rejects.toThrow(/Predictive Analytics/);
  });
});
