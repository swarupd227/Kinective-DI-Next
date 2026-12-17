// Membership growth and penetration: the questions it answers, and a member book that behaves like a
// real credit union's on the seeded warehouse.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MembershipService } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { validateBlock, type Block } from '@dinext/block-schemas';
import { ageBand, bandHolding, membershipModule } from '../src/membership.ts';
import { GOAL_REQUEST } from '../src/index.ts';

describe('membership questions', () => {
  const spec = membershipModule({} as MembershipService);
  const plan = (t: string) => spec.plan!(t, {} as never);
  it('routes each question to the right tool', () => {
    expect(plan('How fast are we really growing?')).toEqual({ tool: 'mem_growth', args: {} });
    expect(plan('What is our member attrition rate?')).toEqual({ tool: 'mem_growth', args: {} });
    expect(plan('Why are members leaving?')).toEqual({ tool: 'mem_exits', args: {} });
    expect(plan('Which branches are growing?')).toEqual({ tool: 'mem_branches', args: {} });
    expect(plan('Show penetration by age band')).toEqual({ tool: 'mem_penetration', args: { focus: 'age' } });
    expect(plan('What share of members have direct deposit?')).toEqual({ tool: 'mem_penetration', args: { focus: 'overall' } });
    expect(plan('Are new members staying?')).toEqual({ tool: 'mem_new_members', args: {} });
  });

  it('answers the CEO’s questions about whether members choose us, each from its own tool', () => {
    const asks: [string, string][] = [
      ['Are we growing and are members choosing us?', 'mem_overview'],
      ['How healthy is our membership?', 'mem_overview'],
      ['What is our member age mix?', 'mem_age_mix'],
      ['How many new members are under 35?', 'mem_age_mix'],
      ['Are we getting younger members?', 'mem_age_mix'],
      ['What is our primary financial institution rate?', 'mem_primary'],
      ['What is our PFI rate?', 'mem_primary'],
      ['How many members use us as their main bank?', 'mem_primary'],
      ['What is our NPS?', 'mem_nps'],
      ['Are members satisfied?', 'mem_nps'],
      ['Where do members go when they leave?', 'mem_destinations'],
      ['Are we losing members to fintechs?', 'mem_destinations'],
    ];
    for (const [said, tool] of asks) {
      expect(spec.exact!.test(said), said).toBe(true);
      expect(plan(said), said).toEqual({ tool, args: {} });
    }
  });

  it('leaves the questions that already had an answer where they were', () => {
    // Growth of something else, a pace, a drill-down, and the branch targets are not the membership view.
    for (const said of ['Are we growing loans?', 'Are we growing deposits faster than peers?', 'How fast are we growing?', 'How fast are we really growing?', 'Show penetration by age band', 'Show members aged 25–34 by branch', 'Are the branches hitting their NPS targets?', 'What are the CEO’s targets for NPS?']) {
      expect(JSON.stringify(plan(said)), said).not.toMatch(/"tool":"mem_(overview|age_mix|primary|nps|destinations)"/);
    }
    expect(spec.exact!.test('Are the branches hitting their NPS targets?')).toBe(false);
    expect(plan('How fast are we growing?')).toEqual({ tool: 'mem_growth', args: {} });
    expect(plan('Why are members leaving?')).toEqual({ tool: 'mem_exits', args: {} });
  });

  it('puts a member who left in the same place every time, by the reason they gave', () => {
    const where = (id: number, reason: string) => MembershipService.destinationOf(id, reason);
    expect(where(123, 'Moved to a bank or fintech')).toBe(where(123, 'Moved to a bank or fintech'));
    const fintech = Array.from({ length: 2000 }, (_, i) => where(i + 1, 'Moved to a bank or fintech'));
    expect(fintech.every((w) => ['A national bank', 'A fintech or neobank', 'A local or regional bank'].includes(w!))).toBe(true);
    const share = fintech.filter((w) => w === 'A fintech or neobank').length / fintech.length;
    expect(share).toBeGreaterThan(0.34);
    expect(share).toBeLessThan(0.46);
    // A death or an inactive closure has nowhere to go, and a reason not given isn’t guessed.
    expect(where(5, 'Deceased')).toBeNull();
    expect(where(5, 'Inactive, closed by the credit union')).toBeNull();
    expect(where(5, 'Other or not given')).toBe('Not known');
  });

  it('takes a row to the next level', () => {
    expect(plan('Show membership at Eastgate')).toMatchObject({ tool: 'mem_drill', args: { branch: 'Eastgate' } });
    expect(plan('Show members who left: moved away')).toMatchObject({ tool: 'mem_drill', args: { reason: 'moved away' } });
    expect(plan('Show membership changes in Sep 2026')).toMatchObject({ tool: 'mem_drill', args: { month: 'Sep 2026' } });
    expect(plan('Show members aged 25–34 by branch')).toMatchObject({ tool: 'mem_drill', args: { age: '25–34' } });
    expect(spec.exact!.test('Show membership at Eastgate')).toBe(true);
    expect(plan('Show members aged 65+ at Eastgate without a loan')).toMatchObject({ tool: 'mem_drill', args: { age: '65+', no_loan_at: 'Eastgate' } });
  });

  it('reads an age band however it is typed, and refuses one it doesn’t keep', () => {
    for (const said of ['65+', '65 and over', '65 or older', 'over 65', '65 plus']) expect(ageBand(said), said).toBe('65+');
    for (const said of ['18–24', '18-24', '18 to 24']) expect(ageBand(said), said).toBe('18–24');
    for (const said of ['65', '65 ', '30', 'seniors']) expect(ageBand(said), said).toBeNull();
    // One age is answered with the band that holds it.
    expect([bandHolding('65'), bandHolding('30'), bandHolding('24'), bandHolding('12'), bandHolding('seniors')]).toEqual(['65+', '25–34', '18–24', null, null]);
  });

  it('leaves at-risk members and their follow-ups to the Relationship Manager and the Goal agent', () => {
    expect(spec.request.test('Why are members leaving?')).toBe(true);
    expect(spec.request.test('What are products per member?')).toBe(true);
    expect(spec.request.test('Find members at risk of leaving and draft follow-ups')).toBe(false);
    expect(GOAL_REQUEST.test('Find members at risk of leaving and draft follow-ups')).toBe(true);
    expect(spec.request.test('How many members do we have?')).toBe(false);
    expect(spec.request.test('Which branches are growing?')).toBe(true);
    expect(spec.request.test('Which branches are growing loans fastest?')).toBe(false);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('membership on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());

  it('grows 1–3% a year net, loses 5–8%, and the months add up', async () => {
    const svc = new MembershipService(pool);
    const g = await svc.growth();
    expect(g.netGrowthPct).toBeGreaterThan(0.5);
    expect(g.netGrowthPct).toBeLessThan(3);
    expect(g.attritionPct).toBeGreaterThan(5);
    expect(g.attritionPct).toBeLessThan(8);
    // Each month's members are last month's plus joins less exits.
    const [a, b] = g.months.slice(-2);
    expect(b!.members - a!.members).toBe(b!.joined - b!.left);
    // Branches add up to the institution.
    const bs = await svc.branches();
    expect(bs.reduce((s, x) => s + x.members, 0)).toBe(g.members);
  });

  it('says why members left, and a third leave in their first year', async () => {
    const x = await new MembershipService(pool).exits();
    expect(x.reasons.reduce((s, r) => s + r.count, 0)).toBe(x.total);
    expect(x.reasons[0]!.reason).toBe('Moved away');
    expect(x.firstYearPct).toBeGreaterThan(25);
    expect(x.firstYearPct).toBeLessThan(45);
  });

  it('has deeper relationships in mid-life than at either end, and seniors are least digital', async () => {
    const p = await new MembershipService(pool).penetration();
    const band = (b: string) => p.ages.find((a) => a.band === b)!;
    expect(band('35–49').loan).toBeGreaterThan(band('18–24').loan + 10);
    expect(band('35–49').loan).toBeGreaterThan(band('65+').loan + 10);
    expect(band('65+').digital).toBeLessThan(band('25–34').digital - 10);
    expect(p.now.productsPerMember).toBeGreaterThan(2);
    expect(p.now.productsPerMember).toBeLessThan(3);
    expect(p.now.checking).toBeGreaterThan(55);
    expect(p.ages.reduce((s, a) => s + a.members, 0)).toBe(p.now.members);
  });

  it('opens each row: a branch, a reason, a month and an age band, and each ties to its row', async () => {
    const svc = new MembershipService(pool);
    const spec = membershipModule(svc);
    const ctx = { modules: ['membership'], purviewBranches: null, runId: 'r' } as never;
    const run = (args: object) => spec.tools.find((t) => t.name === 'mem_drill')!.run(args as never, ctx) as Promise<{ text: string; blocks?: Block[] }>;
    const [bs, x, g] = await Promise.all([svc.branches(), svc.exits(), svc.growth()]);
    const b = await run({ branch: bs[0]!.branch });
    expect(b.text).toContain(bs[0]!.branch);
    const r = await run({ reason: x.reasons[0]!.reason });
    const d = await svc.exitDetail(x.reasons[0]!.reason);
    expect(d!.total).toBe(x.reasons[0]!.count);
    expect(d!.byBranch.reduce((s, y) => s + y.count, 0)).toBe(d!.total);
    expect(d!.tenure.reduce((s, y) => s + y.count, 0)).toBe(d!.total);
    const m = await run({ month: g.months.at(-1)!.label });
    const md = await svc.monthDetail(g.months.at(-1)!.month);
    expect(md!.branches.reduce((s, y) => s + y.joined, 0)).toBe(g.months.at(-1)!.joined);
    expect(md!.branches.reduce((s, y) => s + y.left, 0)).toBe(g.months.at(-1)!.left);
    const a = await run({ age: '25–34' });
    const pa = await svc.penetration({}, '25–34');
    expect(pa.branches.reduce((s, y) => s + y.members, 0)).toBe(pa.now.members);
    // From an age band's branch to the people: those with no loan, the largest depositors first.
    const people = await svc.withoutLoan('65+', bs[0]!.branch);
    expect(people!.total).toBeGreaterThanOrEqual(people!.reachable);
    expect(people!.members.every((x) => x.age >= 65)).toBe(true);
    expect(people!.members.map((x) => x.balance)).toEqual([...people!.members.map((x) => x.balance)].sort((x, y) => y - x));
    expect(await svc.withoutLoan('65+', bs[0]!.branch, { purviewBranches: [] })).toBeNull();
    const n = await run({ age: '65 and over', no_loan_at: bs[0]!.branch });
    expect(n.text).toContain('have no loan');
    expect((await run({ age: '65' })).text).toContain('65 falls in the 65+ band');
    expect((await run({ age: 'seniors' })).text).toContain('Which one do you mean?');
    for (const out of [b, r, m, a, n]) for (const bl of out.blocks ?? []) expect(validateBlock(bl)).toMatchObject({ ok: true });
  });

  it('says who is joining, who uses us as their main bank, how members score us and where leavers go', async () => {
    const svc = new MembershipService(pool);
    const a = await svc.ageMix();
    expect(a.now!.bands.reduce((s, b) => s + b.members, 0)).toBe(a.now!.total);
    expect(a.joined.bands.reduce((s, b) => s + b.count, 0)).toBe(a.joined.total);
    expect(a.joined.youngPct).toBeGreaterThanOrEqual(0);
    expect(a.joined.youngPct).toBeLessThanOrEqual(100);
    const p = await svc.primary();
    expect(p).not.toBeNull();
    expect(p!.all.pfi).toBeLessThanOrEqual(Math.min(p!.all.directDeposit, p!.all.card) + 0.001);
    expect(p!.branches.reduce((s, b) => s + b.members, 0)).toBe(p!.all.members);
    expect(p!.ages.reduce((s, b) => s + b.members, 0)).toBe(p!.all.members);
    const n = await svc.nps();
    expect(n).not.toBeNull();
    expect(n!.nps).toBeGreaterThanOrEqual(-100);
    expect(n!.nps).toBeLessThanOrEqual(100);
    expect(n!.branches.reduce((s, b) => s + b.responses, 0)).toBe(n!.responses);
    expect(n!.kinds.reduce((s, b) => s + b.responses, 0)).toBe(n!.responses);
    expect(n!.quarters.reduce((s, b) => s + b.responses, 0)).toBe(n!.responses);
    const d = await svc.destinations();
    expect(d.places.reduce((s, x) => s + x.count, 0)).toBe(d.named);
    expect(d.named).toBeLessThanOrEqual(d.left);
    // Every answer is a block the page can draw.
    const spec = membershipModule(svc);
    const ctx = { modules: ['membership'], purviewBranches: null, runId: 'r' } as never;
    for (const tool of ['mem_overview', 'mem_age_mix', 'mem_primary', 'mem_nps', 'mem_destinations']) {
      const out = (await spec.tools.find((t) => t.name === tool)!.run({} as never, ctx)) as { text: string; blocks?: Block[] };
      expect(out.text.length, tool).toBeGreaterThan(40);
      expect(out.blocks?.length, tool).toBeGreaterThan(0);
      for (const bl of out.blocks ?? []) expect(validateBlock(bl), tool).toMatchObject({ ok: true });
    }
  });

  it('keeps former members out of the member table', async () => {
    const [rows] = await pool.query('SELECT COUNT(*) AS n FROM cdm_party p JOIN cdm_membership_exit x ON x.party_id = p.party_id');
    expect(Number((rows as { n: number }[])[0]!.n)).toBe(0);
  });
});
