// The Morning Briefing (Maria's write-up, for Marcus at Westport): what happened at the branch said in
// a few sentences from the figures, and every part ending in something to do. DI never contacts a
// member: calls and offers are staff tasks.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blockSchema } from '@dinext/block-schemas';
import { GoalsService, IssueService, MorningService, OnboardingService, ReferralService, TaskService, workToday, type Scorecard } from '@dinext/di-core';
import { ensureDemoAppointments, tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { appointmentList, morningList, morningModule, morningSummary, openingLine, pace, readMorning, type MorningDeps } from '../src/index.ts';

const spec = morningModule({ today: () => '2026-10-26' } as MorningDeps);

describe('asking for the morning', () => {
  it('routes each request to its tool', () => {
    const cases: [string, unknown][] = [
      ['Give me my morning briefing', { tool: 'mb_briefing', args: {} }],
      ['Who is moving money out of my branch?', { tool: 'mb_money_leaving', args: {} }],
      ['Create retention calls for the top 10 members moving money out', { tool: 'mb_retention_calls', args: { top: 10 } }],
      ['Create a retention call for Aaron Ibrahim', { tool: 'mb_retention_calls', args: { members: ['Aaron Ibrahim'] } }],
      ['Assign a retention call for Aaron Ibrahim to Caleb Santos', { tool: 'mb_retention_calls', args: { members: ['Aaron Ibrahim'], assign_to: 'Caleb Santos' } }],
      ['Remind Sofia Ruiz to offer checking to Amber Jensen at 11 am', { tool: 'mb_checking_flag', args: { member: 'Amber Jensen' } }],
      ['Take ownership of issue 3300', { tool: 'mb_issue_take', args: { issue_id: 3300 } }],
      ['Show today’s appointments', { tool: 'mb_appointments', args: {} }],
    ];
    for (const [q, want] of cases) {
      expect(spec.request.test(q), q).toBe(true);
      expect(spec.plan(q, {} as never), q).toEqual(want);
    }
  });

  it('writes an opening line for the reason the money is leaving, for staff to use', () => {
    expect(openingLine({ name: 'Aaron Ibrahim', signals: ['Direct deposit stopped'] }, 'Westport', 'Caleb Santos')).toBe('“Hi Aaron, it’s Caleb at Westport. I noticed your direct deposit stopped coming to us, and wanted to check everything’s all right and whether we can help.”');
    expect(openingLine({ name: 'Ana Bell', signals: ['Share closed'] }, 'Westport')).toContain('[your name]');
  });

  it('measures a month against how much of it has gone', () => {
    const card = { periodEnd: '2026-10-31', asOf: '2026-10-25', goals: [{ name: 'Funded loan dollars', unit: 'currency', actual: 310_000, target: 400_000, qualifier: false }, { name: 'Member survey score', unit: 'score', actual: 76, target: 80, qualifier: false }, { name: 'Referrals sold', unit: 'count', actual: 7, target: 6, qualifier: false }] } as unknown as Scorecard;
    const p = pace(card);
    expect(p.elapsed).toBeCloseTo(25 / 31);
    // Survey scores aren't paced, and someone past their target isn't behind.
    expect(p.behind).toEqual([{ name: 'Funded loan dollars', unit: 'currency', actual: 310_000, expected: 322_581, short: 12_581 }]);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA).then((ok) => ok && tenantPool(SCHEMA).query('SELECT 1 FROM cal_event LIMIT 1').then(() => true, () => false));

describe.skipIf(!up)('Marcus’s morning at Westport', () => {
  let pool: Pool;
  let deps: MorningDeps;
  const ctx = { user: { id: 'user:5120', name: 'Marcus Reed' }, purviewBranches: ['Westport'], employeeId: 6, leads: true, modules: ['morning', 'records-members'], runId: 'R-mb', threadId: 't-mb' };
  beforeAll(async () => {
    pool = tenantPool(SCHEMA);
    const day = await workToday(pool);
    await ensureDemoAppointments(pool, day);
    deps = { morning: new MorningService(pool), issues: new IssueService(pool), goals: new GoalsService(pool), referrals: new ReferralService(pool, 'credit_union'), tasks: new TaskService(pool), people: new OnboardingService(pool), memberLink: (id) => `/members/m${id}`, today: () => day };
  });
  afterAll(async () => pool.end());

  it('adds the day’s appointments once, however often the app starts', async () => {
    expect(await ensureDemoAppointments(pool, deps.today())).toBe(0);
    const list = await deps.morning.appointments(['Westport'], deps.today());
    expect(list.length).toBeGreaterThanOrEqual(3);
    expect(list.filter((a) => !a.hasChecking).length).toBeGreaterThanOrEqual(2);
  });

  it('reads the morning and says it in a few sentences, every card ending in something to do', { timeout: 90_000 }, async () => {
    const m = await readMorning(deps, ctx);
    expect(m.leaving!.count).toBeGreaterThan(0);
    // Most at stake first: more on deposit and longer standing.
    const w = (x: { deposits: number; years: number; outflow: number | null }) => x.deposits * (1 + Math.min(x.years, 20) / 10) + (x.outflow ?? 0);
    for (const [i, x] of m.leaving!.items.entries()) if (i) expect(w(m.leaving!.items[i - 1]!)).toBeGreaterThanOrEqual(w(x));
    expect(m.overdueIssue?.overdue).toBe(true);
    const text = morningSummary(m, { stalled: { count: 4, noFollowUp: 2 } });
    expect(text.split(/(?<![A-Z])\.\s/).length).toBeLessThanOrEqual(5);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(text).toContain(m.leaving!.items[0]!.name);
    expect(text).toContain('4 applications have stalled, 2 with no follow-up yet.');
    const cards = morningList(m, 'R-mb')!;
    expect(blockSchema.safeParse(cards).success).toBe(true);
    for (const c of cards.data.items) expect(c.actions?.length ?? 0, c.title).toBeLessThanOrEqual(2);
    // A person behind has buttons only when they have a member to prepare for; coaching is offered once, under the list.
    for (const c of cards.data.items.filter((c) => !c.id.startsWith('mb_pace_'))) expect(c.actions?.length, c.title).toBeGreaterThan(0);
    expect(cards.data.listActions?.map((a) => a.label)).toEqual(['Send coaching notes to everyone behind']);
    const issue = cards.data.items.find((c) => c.id === 'mb_issue')!;
    expect(issue.actions!.map((a) => a.label)).toContain('Take ownership');
    const apts = appointmentList(m, 'R-mb', deps.memberLink)!;
    expect(blockSchema.safeParse(apts).success).toBe(true);
    for (const a of apts.data.items) expect(a.link).toMatch(/^\/members\/m\d+$/);
    expect(apts.data.items.some((a) => a.actions!.some((x) => x.label === 'Flag no checking'))).toBe(true);
  });

  it('prepares retention calls as staff tasks, with the reason and an opening line', async () => {
    const out = (await spec2().tools.find((t) => t.name === 'mb_retention_calls')!.run({ top: 3, assign_to: 'Caleb Santos' } as never, ctx as never)) as { change: { changes: { after: string }[]; records: number; apply: { items: { notes: string }[]; assigneeEmployeeId: number } } };
    expect(out.change.records).toBeGreaterThan(0);
    expect(out.change.apply.assigneeEmployeeId).toBe(5);
    for (const c of out.change.changes) expect(c.after).toBe('Retention call → Caleb Santos');
    for (const i of out.change.apply.items) expect(i.notes).toMatch(/Opening: “Hi \w+, it’s Caleb at Westport\./);
  });

  it('prepares taking on the complaint, and a checking task for whoever meets a member without it', async () => {
    const m = await readMorning(deps, ctx);
    const take = (await spec2().tools.find((t) => t.name === 'mb_issue_take')!.run({ issue_id: m.overdueIssue!.issueId } as never, ctx as never)) as { change: { changes: { before: string; after: string }[] } };
    expect(take.change.changes[0]!.after).toBe('Marcus Reed');
    const none = m.appointments.find((a) => !a.hasChecking)!;
    const flag = (await spec2().tools.find((t) => t.name === 'mb_checking_flag')!.run({ member: none.member } as never, ctx as never)) as { change: { apply: { owner: { name: string }; title: string } } };
    expect(flag.change.apply.owner.name).toBe(none.owner);
    expect(flag.change.apply.title).toMatch(new RegExp(`^Offer checking to ${none.member} at \\d`));
  });

  it('is only for someone who manages one branch', async () => {
    await expect(readMorning(deps, { ...ctx, modules: [] })).rejects.toThrow(/branch managers/);
    await expect(readMorning(deps, { ...ctx, purviewBranches: undefined })).rejects.toThrow(/one branch/);
  });

  const spec2 = () => morningModule(deps);
});
