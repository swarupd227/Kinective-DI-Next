// Stuck applications (Scenario 2, Ana at Westport): why each is stuck from the records, the offers
// that fit policy, and every action ending in a staff task. DI decides no credit and contacts nobody.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blockSchema } from '@dinext/block-schemas';
import { CalendarStore, counterOptions, monthlyPayment, StuckService, TaskService } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { draft, followUp, nextActions, STUCK_REQUEST, stuckModule, type StuckDeps } from '../src/index.ts';

const spec = stuckModule({ today: () => '2026-10-26' } as StuckDeps);
const POLICY = { maxDti: 45, rate: 10.9, term: 36, consolidationTerm: 60, payrollProvesIncome: 'unconfirmed' };

describe('asking about stuck applications', () => {
  it('picks a tool for each request', () => {
    const cases: [string, string][] = [
      ['Which applications are stuck, and why?', 'stk_queue'],
      ['Why is application #2693 stuck?', 'stk_application'],
      ['Show the evidence for application #1769', 'stk_application'],
      ['Show the options for application #2693', 'stk_counteroffer'],
      ['Send option B for application #2693 to underwriting', 'stk_send_counter'],
      ['Draft the call script for application #1769', 'stk_draft'],
      ['Draft the notice for application #2531', 'stk_draft'],
      ['Book a closing appointment for application #1769', 'stk_book'],
      ['Record that application #78 financed elsewhere with a dealer', 'stk_outcome'],
      ['Record that we couldn’t reach Jamie (application #1769)', 'stk_outcome'],
      ['Show our pull-through and why loans were lost', 'stk_results'],
    ];
    for (const [text, tool] of cases) {
      expect(STUCK_REQUEST.test(text), text).toBe(true);
      expect((spec.plan(text, {} as never) as { tool: string }).tool, text).toBe(tool);
    }
    expect(spec.plan('Record that application #78 financed elsewhere with a dealer', {} as never)).toMatchObject({ args: { application_id: 78, outcome: 'financed_elsewhere', lender_type: 'Dealer' } });
  });

  it('leaves the other pipeline questions to the pipeline agent', () => {
    for (const text of ['Show my stalled applications', 'Create follow-up tasks for my stalled applications', 'Which of my apps have sat in underwriting more than five days?', 'What is our approval rate?']) expect(STUCK_REQUEST.test(text), text).toBe(false);
  });
});

describe('offers that fit policy', () => {
  it('works payments and debt-to-income from the rate and term', () => {
    expect(monthlyPayment(8000, 10.9, 36)).toBeCloseTo(261.9, 0);
    const [asked, smaller, consolidate] = counterOptions({ amount: 8000, income: 2200, debt: 772, policy: POLICY, cards: [{ creditor: 'Discover Card', balance: 6500, apr: 24, payment: 195 }] });
    expect(asked).toMatchObject({ dti: 47, fits: false, payment: 262 });
    // The largest amount in $500 steps that fits.
    expect(smaller).toMatchObject({ amount: 6500, fits: true });
    expect(smaller!.dti).toBeLessThanOrEqual(45);
    // Paying off the card raises the monthly payment by about $120, not lowers it, and fits.
    expect(consolidate).toMatchObject({ amount: 14_500, months: 60, fits: true });
    expect(consolidate!.monthlyChange).toBeGreaterThan(110);
    expect(consolidate!.monthlyChange).toBeLessThan(130);
    expect(consolidate!.saves).toBeGreaterThan(800);
  });
});

describe('wording and follow-ups', () => {
  const app = { applicationId: 1769, name: 'Jamie Russell', branch: 'Westport', product: 'Auto loan', amount: 18_800, applied: '2026-10-18', reason: 'shopping', rate: 7.49, term: 60, hold: { label: 'Proof of income hasn’t come in', nextStep: '' }, notice: { day: 7, due: '2026-11-17' } } as never;

  it('never tells the member what DI inferred', () => {
    for (const kind of ['script', 'message', 'notice'] as const) {
      const words = draft(kind, app, 'Ana Ruiz', 'Harborview Federal Credit Union');
      expect(words, kind).not.toMatch(/dealer|inquiry|Valley Motors|payment to/i);
    }
    // A letter with its own lines, ending on the sender, asking for a reply counted from its date.
    expect(draft('notice', app, 'Ana Ruiz', 'Harborview')).toMatch(/draft for compliance review, not sent[\s\S]*\n\nDear Jamie Russell,[\s\S]*within 14 days of the date of this notice[\s\S]*\n\nHarborview$/);
  });

  it('leaves a follow-up behind every outcome', () => {
    const me = { userId: 'user:6101', name: 'Ana Ruiz' };
    expect(followUp('financed_elsewhere', app, me, '2026-10-26').due).toBe('2026-12-25');
    expect(followUp('not_reached', app, me, '2026-10-26').due).toBe('2026-10-28');
    expect(followUp('withdrawn', app, me, '2026-10-26')).toMatchObject({ due: '2026-11-17' });
    expect(followUp('counter_accepted', app, me, '2026-10-26').owner.userId).toBe('team:underwriting');
  });

  it('offers at most two actions, the notice only near its deadline', () => {
    expect(nextActions({ applicationId: 1, reason: 'identity', notice: { day: 9, due: '2026-11-03' } }).map((a) => a.label)).toEqual(['Draft address message']);
    expect(nextActions({ applicationId: 1, reason: 'identity', notice: { day: 22, due: '2026-11-03' } }).map((a) => a.label)).toEqual(['Draft address message', 'Draft Reg B notice']);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA).then((ok) => ok && tenantPool(SCHEMA).query('SELECT 1 FROM lap_credit_policy LIMIT 1').then(() => true, () => false));

describe.skipIf(!up)('Ana’s stuck applications', () => {
  let pool: Pool;
  let deps: StuckDeps;
  const ctx = { user: { id: 'user:6101', name: 'Ana Ruiz' }, purviewBranches: ['Westport'], employeeId: 1, modules: ['stuck'], runId: 'R-stk', threadId: 't-stk' };
  const tool = (name: string) => stuckModule(deps).tools.find((t) => t.name === name)!;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
    deps = { stuck: new StuckService(pool), tasks: new TaskService(pool), calendar: new CalendarStore(pool), today: () => '2026-10-26', institution: 'Harborview Federal Credit Union' };
  });
  afterAll(async () => pool.end());

  it('puts the four with a clear reason first, in the order to work them', async () => {
    const { items } = await deps.stuck.queue({ employeeId: 1, branches: ['Westport'] });
    expect(items.slice(0, 4).map((a) => [a.name, a.reason])).toEqual([['Jamie Russell', 'shopping'], ['Patricia Lindqvist', 'structure'], ['Julian Mendoza', 'identity'], ['Gary Powell', 'unfunded']]);
    expect(items.every((a) => a.ownerId === 1)).toBe(true);
    const shown = (await tool('stk_queue').run({} as never, ctx)) as { text: string; blocks: unknown[] };
    expect(shown.text).toContain('1 may go to a dealer today');
    for (const b of shown.blocks) expect(blockSchema.safeParse(b).success).toBe(true);
  });

  it('shows the evidence and the offers behind a reason', async () => {
    const jamie = await deps.stuck.application(1769, { employeeId: 1, branches: ['Westport'] });
    expect(jamie!.payroll?.from).toBe('Coastal Energy Co');
    expect(jamie!.evidence.some((e) => /Valley Motors/.test(e.what))).toBe(true);
    const patricia = await deps.stuck.application(2693, { employeeId: 1, branches: ['Westport'] });
    expect(patricia!.options!.map((o) => [o.key, o.fits])).toEqual([['asked', false], ['smaller', true], ['consolidate', true]]);
    for (const [name, args] of [['stk_application', { application_id: 2531 }], ['stk_counteroffer', { application_id: 2693 }], ['stk_results', {}]] as const) {
      const shown = (await tool(name).run(args as never, ctx)) as { text: string; blocks?: unknown[] };
      expect(shown.text.length, name).toBeGreaterThan(40);
      for (const b of shown.blocks ?? []) expect(blockSchema.safeParse(b).success, name).toBe(true);
    }
  });

  it('gives a manager the officer to follow up with, not the officer’s work', async () => {
    const lead = { ...ctx, user: { id: 'user:5120', name: 'Marcus Reed' }, employeeId: 6, leads: true };
    const shown = (await tool('stk_queue').run({} as never, lead)) as { blocks: { data: { items: { subtitle: string; actions: { label: string }[] }[] } }[] };
    const first = shown.blocks[0]!.data.items[0]!;
    expect(first.subtitle).toMatch(/^With Ana Ruiz\. /);
    expect(first.actions.map((a) => a.label)).toEqual(['Follow up with Ana']);
    // On Home the doing is the button and the reasons the link; one card stands for every stuck application.
    const theirs = (await stuckModule(deps).today!(lead))!;
    expect(theirs.actions!.map((a) => a.label)).toEqual(['Follow up with Ana', 'See why']);
    const mine = (await stuckModule(deps).today!(ctx))!;
    expect(mine.actions!.map((a) => a.label)).toEqual(['Draft call script for Jamie', 'See why']);
    expect(mine).toMatchObject({ covers: 'applications', title: 'Stuck applications', badge: 'Dealer risk by noon' });
    expect(mine.why).toContain('(#1769)');
  });

  it('prepares every action for approval and refuses another officer’s applications', async () => {
    for (const [name, args] of [['stk_send_counter', { application_id: 2693, option: 'B' }], ['stk_draft', { application_id: 2531, kind: 'notice' }], ['stk_book', { application_id: 1769 }], ['stk_outcome', { application_id: 78, outcome: 'financed_elsewhere', lender_type: 'Dealer' }]] as const) {
      const out = (await tool(name).run(args as never, ctx)) as { change?: { summary: string } };
      expect(out.change?.summary, name).toBeTruthy();
    }
    await expect(tool('stk_application').run({ application_id: 1769 } as never, { ...ctx, employeeId: 2 })).rejects.toThrow(/isn’t one you can see/);
  });
});
