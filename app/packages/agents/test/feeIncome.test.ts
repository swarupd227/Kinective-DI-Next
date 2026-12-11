import { describe, expect, it } from 'vitest';
import { validateBlock } from '@dinext/block-schemas';
import type { ActivityService } from '@dinext/di-core';
import { activityModule, INCOME_REQUEST, WHO_PAID } from '../src/activity.ts';
import type { ModuleContext } from '../src/moduleAgent.ts';

const ctx = { modules: ['activity'], runId: 'run_1', purviewBranches: null } as unknown as ModuleContext;
const kinds = (end: string, overdraft: number) => [
  { end, kind: 'Overdraft and NSF', amount: overdraft },
  { end, kind: 'Card and ATM', amount: 500_000 },
];
const svc = {
  feeIncome: async () => ({ asOf: '2026-09-30', income: 16_000_000, revenue: 75_000_000, opex: 50_000_000, kinds: [...kinds('2025-12-31', 600_000), ...kinds('2026-06-30', 540_000), ...kinds('2026-09-30', 500_000)], ledger: [{ gl: '4040', name: 'Fee income', now: 1_000_000, was: 1_040_000, ytd: 0, budget: 0 }, { gl: '4070', name: 'Interchange income', now: 1_900_000, was: 1_800_000, ytd: 0, budget: 0 }] }),
  fees: async () => ({ from: '2026-09-26', to: '2026-10-25', total: 64, byType: [{ name: 'Overdraft', fees: 2, accounts: 2, amount: 64 }], byBranch: [{ name: 'Westport', fees: 2, accounts: 2, amount: 64 }], byProduct: [] }),
  charged: async () => ({ from: '2026-09-26', to: '2026-10-25', people: 2, total: 64, withSavings: 1, members: [{ partyId: 1, name: 'Ann Lee', fees: 1, amount: 32, savings: 900 }] }),
} as unknown as ActivityService;

const mod = activityModule(svc, null, null, true);
const run = (name: string, args: unknown) => (mod.tools.find((t) => t.name === name)!.run as (a: unknown, c: ModuleContext) => Promise<{ text: string; blocks?: unknown[] }>)(args, ctx);

describe('fee income and overdraft exposure', () => {
  it('takes a credit union’s questions about non-interest income and overdraft', () => {
    for (const q of ['What share of our revenue is non-interest income, and how exposed are we to overdraft and NSF fees?', 'Where does our fee income come from?', 'How dependent are we on overdraft fees?', 'What happens if we eliminate overdraft fees?', 'What is our non-interest income?']) {
      expect(INCOME_REQUEST.test(q), q).toBe(true);
      expect(mod.plan(q, ctx), q).toMatchObject({ tool: 'act_income' });
    }
  });

  it('leaves budget, peer and why-did-it-move questions to their own agents', () => {
    for (const q of ['Did non-interest income drop, and why?', 'How is non-interest income against budget?', 'How does our fee income compare with peers?', 'Show overdraft fees by branch', 'How many checking accounts are enrolled in overdraft privilege?']) expect(INCOME_REQUEST.test(q), q).toBe(false);
  });

  it('does not take them for a bank', () => {
    const bank = activityModule(svc);
    expect(bank.request.test('Where does our fee income come from?')).toBe(false);
    expect(bank.tools.some((t) => t.name === 'act_income')).toBe(false);
  });

  it('says the share, the overdraft money and what losing it would do', async () => {
    const x = await run('act_income', {});
    expect(x.text).toContain('**Non-interest income is 21.3% of our revenue, $16.0M a year.**');
    expect(x.text).toContain('Overdraft and NSF fees are about $2.0M a year: 13% of non-interest income and 2.7% of revenue.');
    expect(x.text).toContain('Without overdraft and NSF fees, our efficiency ratio would rise from 66.7% to 68.5%');
    expect(x.text).toContain('down 17% since Q4 2025');
    expect(x.blocks).toHaveLength(2);
    for (const b of x.blocks!) expect(validateBlock(b).ok).toBe(true);
    expect(JSON.stringify(x.blocks![0])).toContain('Show%20overdraft%20fees%20by%20branch');
  });

  it('leads with overdraft when that is the question', async () => {
    expect(mod.plan('How dependent are we on overdraft fees?', ctx)).toEqual({ tool: 'act_income', args: { focus: 'overdraft' } });
    const x = await run('act_income', { focus: 'overdraft' });
    expect(x.text.startsWith('**Overdraft and NSF fees are about $2.0M a year')).toBe(true);
    expect(JSON.stringify(x.blocks![0])).toContain('Stop them all');
  });

  it('opens a branch into the people who paid', async () => {
    const byBranch = await run('act_fees', { type: 'Overdraft' });
    expect(JSON.stringify(byBranch.blocks![0])).toContain('Who%20paid%20overdraft%20fees%20at%20Westport');
    expect(WHO_PAID.test('Who paid overdraft fees at Westport?')).toBe(true);
    expect(mod.plan('Who paid overdraft fees at Westport?', ctx)).toEqual({ tool: 'act_who_paid', args: { type: 'Overdraft', branch: 'Westport' } });
    const who = await run('act_who_paid', { type: 'Overdraft', branch: 'westport' });
    expect(who.text).toContain('**2 members** paid overdraft fees at **Westport** from Sep 26 to Oct 25, 2026');
    expect(who.text).toContain('**1 of them have $500 or more in savings**');
    expect(validateBlock(who.blocks![0]).ok).toBe(true);
  });
});
