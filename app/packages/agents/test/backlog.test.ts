// The rest of the persona review's proposals: every report ends in an action, and DI says later
// whether it worked. Routing for each new request, the arithmetic behind the what-ifs, and the
// warehouse reads they rely on.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlcoService, CampaignService, FollowThroughService, MorningService, OperationsService, depositRateMoves, type DelinquencyService, type GovernanceService, type IrrService } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { campaignModule, delinquencyModule, followThroughModule, governanceModule, irrModule, moneyTrailModule, operationsModule, referralTypeFor, tierPath } from '../src/index.ts';

const pricing = {
  start: '2025-08-31', end: '2026-09-30', fedFundsThen: 4.33, fedFundsNow: 3.64, marketMoveBp: -69,
  products: [
    { category: 'Certificates', balance: 100_000_000, rateThen: 4.4, rateNow: 4.2, changeBp: -20, beta: 0.29 },
    { category: 'Money Market', balance: 50_000_000, rateThen: 2.0, rateNow: 1.5, changeBp: -50, beta: 0.72 },
  ],
  total: { rateThen: 3.6, rateNow: 3.3, changeBp: -30, beta: 0.43, repricingBp: -30, repricingBeta: 0.43 },
} as unknown as NonNullable<Awaited<ReturnType<AlcoService['pricing']>>>;

describe('which deposit rates to change (E6, D5)', () => {
  it('finds the products paying above where the beta says, and sizes the cut and its break-even', () => {
    const r = depositRateMoves(pricing);
    const cd = r.moves.find((m) => m.category === 'Certificates')!;
    // The beta says 4.40 − 0.43 × 0.69 = 4.10; it pays 4.20, so 10 bp above.
    expect(cd.implied).toBeCloseTo(4.1033, 3);
    expect(cd.excessBp).toBe(10);
    expect(cd.niiGain).toBe(100_000);
    // Money market passed on more than the beta: nothing to cut.
    expect(r.moves.find((m) => m.category === 'Money Market')!.cutBp).toBe(0);
    // Break-even: 0.10 / (0.10 + (3.89 − 4.10)) is floored at a 0.01 replacement gap, so most could leave.
    expect(cd.breakEvenPct).toBeGreaterThan(50);
  });

  it('prices a what-if cut for one product', () => {
    const r = depositRateMoves(pricing, { category: 'certificates', cutBp: 25 });
    expect(r.moves).toHaveLength(1);
    expect(r.moves[0]).toMatchObject({ category: 'Certificates', cutBp: 25, niiGain: 250_000 });
    expect(r.moves[0]!.newRate).toBeCloseTo(3.95);
  });

  it('routes both questions to rate risk', () => {
    const spec = irrModule({} as IrrService, async () => pricing);
    expect(spec.plan('Which deposit rates should we change?', {} as never)).toEqual({ tool: 'irr_rate_moves', args: {} });
    expect(spec.plan('What if certificate renewals were priced 25 bp lower?', {} as never)).toEqual({ tool: 'irr_rate_moves', args: { product: 'certificate', cut_bp: 25 } });
    expect(spec.request.test('What if certificate renewals were priced 25 bp lower?')).toBe(true);
  });
});

describe('the requests that act', () => {
  it('routes an officer’s late loans to delinquency (A2)', () => {
    const spec = delinquencyModule({} as DelinquencyService);
    expect(spec.plan('Which loans made by Ana Ruiz are 30+ days past due?', {} as never)).toEqual({ tool: 'dq_loans', args: { min_days: 30, officer: 'Ana Ruiz' } });
  });

  it('refers campaign clickers, and builds an age-band audience (R1, D6)', () => {
    const spec = campaignModule({} as CampaignService);
    expect(spec.request.test('Refer the clickers who haven’t applied')).toBe(true);
    expect(spec.plan('Refer the clickers who haven’t applied', {} as never)).toEqual({ tool: 'cmp_refer_clickers', args: {} });
    expect(spec.plan('Build an audience of members aged 18–24 without a loan', {} as never)).toEqual({ tool: 'cmp_audience_prepare', args: { without_category: 'any loan', age_band: '18–24' } });
    expect(referralTypeFor('Auto loan Spring auto rate special')).toBe('auto_loan');
    expect(referralTypeFor('Home equity HELOC offer')).toBe('heloc');
  });

  it('tells users the data is stale (T1), and sets an AI budget (T3)', () => {
    const ops = operationsModule({} as OperationsService);
    expect(ops.request.test('Tell everyone the data is stale')).toBe(true);
    expect(ops.plan('Tell everyone the data is stale', {} as never)).toEqual({ tool: 'ops_notice_users', args: {} });
    const gov = governanceModule({} as GovernanceService, () => 2026);
    expect(gov.plan('Set the AI budget for Report Builder to $50 a month', {} as never)).toEqual({ tool: 'gov_budget_set', args: { agent: 'Report Builder', monthly_usd: 50 } });
    expect(gov.request.test('Show the AI budgets')).toBe(true);
  });

  it('asks where a member’s money goes (S2) and whether an action worked (F4, E3)', () => {
    const trail = moneyTrailModule({ morning: {} as MorningService });
    expect(trail.plan('Where is Aaron Ibrahim’s money going?', {} as never)).toEqual({ tool: 'trail_member', args: { member: 'Aaron Ibrahim' } });
    const ft = followThroughModule({} as FollowThroughService);
    expect(ft.plan('How are the loans we sent to collections doing?', {} as never)).toEqual({ tool: 'ft_collections', args: {} });
    expect(ft.plan('Did the retention calls work?', {} as never)).toEqual({ tool: 'ft_renewals', args: {} });
    for (const q of ['Are the retention calls effective?', 'How effective were our retention calls?', 'Have the retention calls helped?', 'Are retention calls worth it?', 'How did the retention calls go?', 'Did the calls keep the money?', 'What was the outcome of the retention calls?', 'Show retention call results']) {
      expect(ft.request.test(q), q).toBe(true);
      expect(ft.plan(q, {} as never), q).toEqual({ tool: 'ft_renewals', args: {} });
    }
    for (const q of ['Create retention calls for the at-risk certificates maturing in the next 30 days', 'Create retention calls for the top 10 members moving money out', 'Show my retention calls', 'Who needs a retention call?']) expect(ft.request.test(q), q).toBe(false);
  });

  it('shows the path to the next referral tier, or says new referrals are needed (S3)', () => {
    // A period still open: once it ends there is no next tier to chase.
    const card = { periodEnd: '2099-12-31', asOf: '2099-12-20', period: 'December 2099', goals: [{ goalId: 'REF', name: 'Referrals sold', unit: 'count', actual: 4, target: 6, pct: 67, pending: 0, qualifier: false, rule: { kind: 'tiered' }, next: { need: 2, amount: 50, pct: 100 } }] } as never;
    expect(tierPath(card, [], 'R-t')!.text).toContain('to meet the referral goal you need 2 new referrals');
    const open = [{ comId: 1, name: 'Ann Lee', typeLabel: 'Auto loan', stage: 'Loan App Taken', ageDays: 3, assignee: { employeeId: 2, name: 'Tom Walsh' }, queueName: 'Lending' }, { comId: 2, name: 'Bo Kim', typeLabel: 'HELOC', stage: 'Left Message', ageDays: 1, assignee: null, queueName: 'Lending' }] as never;
    const p = tierPath(card, open, 'R-t')!;
    expect(p.text).toContain('Ann Lee’s auto loan, at loan app taken with Tom Walsh');
    // A referral goal behind target shows the path even when the next tier belongs to another goal.
    const flat = { periodEnd: '2099-12-31', asOf: '2099-12-20', period: 'December 2099', goals: [{ goalId: 'CHK', name: 'New checking accounts', unit: 'count', actual: 11, target: 10, pct: 110, pending: 0, qualifier: false, rule: { kind: 'tiered' }, next: { need: 1, amount: 150, pct: 120 } }, { goalId: 'REF', name: 'Referrals sold', unit: 'count', actual: 4, target: 6, pct: 67, pending: 0, qualifier: false, rule: { kind: 'flat' }, next: null }] } as never;
    expect(tierPath(flat, open, 'R-t')!.text).toContain('You need 2 more referrals sold to meet the referral goal.');
    // Met, with no tier left to reach: nothing to show.
    const met = { periodEnd: '2099-12-31', asOf: '2099-12-20', period: 'December 2099', goals: [{ goalId: 'REF', name: 'Referrals sold', unit: 'count', actual: 7, target: 6, pct: 117, pending: 0, qualifier: false, rule: { kind: 'flat' }, next: null }] } as never;
    expect(tierPath(met, open, 'R-t')).toBeNull();
    expect(p.block!.data.items.map((i) => i.id)).toEqual(['c1', 'c2']);
    // An acronym keeps its capitals mid-sentence.
    expect(p.block!.data.items.map((i) => i.title)).toEqual(['Ann Lee: auto loan', 'Bo Kim: HELOC']);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('the warehouse behind them', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());

  it('follows a member’s money: direct deposits and regular payments by payee', async () => {
    const m = new MorningService(pool);
    const [hit] = await m.member('Aaron Ibrahim', ['Westport']);
    expect(hit).toBeDefined();
    const t = (await m.moneyTrail(hit!.partyId))!;
    expect(Array.isArray(t.deposits) && Array.isArray(t.payments) && Array.isArray(t.out30)).toBe(true);
    for (const d of t.deposits) expect(typeof d.stopped).toBe('boolean');
  });

  it('says nothing has been measured until a build runs after the action', async () => {
    const f = new FollowThroughService(pool);
    const c = await f.collections();
    if (c) expect(c.cured + c.paidOff + c.chargedOff + c.still).toBe(c.count);
    const r = await f.renewals();
    if (r) expect(r.renewed + r.left + r.items.filter((i) => i.state === 'Not matured yet').length).toBe(r.calls);
  });

  it('answers from the demo data patch, where it has run', async () => {
    const patched = await pool.query("SELECT 1 FROM meta_patch WHERE patch_id = 'f4-collections'").then(([r]) => (r as unknown[]).length > 0, () => false);
    if (!patched) return;
    const f = new FollowThroughService(pool);
    // A round sent in September, measured by a build since: some cured, some still past due.
    const c = (await f.collections('Dana Lee'))!;
    expect(c.buildSince).toBe(true);
    expect(c.cured).toBeGreaterThan(0);
    expect(c.still).toBeGreaterThan(0);
    // Certificates called in August have matured; most rolled over.
    const r = (await f.renewals())!;
    expect(r.renewed + r.left).toBeGreaterThan(0);
    expect(r.renewed).toBeGreaterThan(r.left);
    expect(r.left).toBeGreaterThan(0);
    expect(r.leftDollars).toBeGreaterThan(0);
    // Only calls about a certificate, each with a certificate to measure; those who left come first.
    expect(r.items.every((i) => i.matures && i.amount > 0)).toBe(true);
    expect(r.items[0]!.state).toBe('Left');
    // The rows the branch check turned away, with where they came from.
    const rej = (await new OperationsService(pool).rejects('Every loan has a branch'))!;
    expect(rej.total).toBe(312);
    expect(rej.items[0]!.file).toMatch(/^LOAN_EXTRACT_\d{8}\.csv$/);
    // Lift by age band from each campaign's control group.
    const [camp] = (await pool.query('SELECT name FROM cmp_campaign WHERE control_size > 0 LIMIT 1'))[0] as { name: string }[];
    const lift = (await new CampaignService(pool).liftByAge(camp!.name))!;
    expect(lift.items.some((x) => x.liftPts !== null)).toBe(true);
    // Suzanne has no checking, so the checking feed holds nothing of hers and her record agrees with itself.
    const m = new MorningService(pool);
    const [s] = await m.member('Suzanne Jackson', ['Westport']);
    const t = (await m.moneyTrail(s!.partyId))!;
    expect([...t.deposits, ...t.payments]).toEqual([]);
    // Large withdrawals are a money-leaving signal now.
    const l = (await m.moneyLeaving(['Westport']))!;
    expect(l.items.some((x) => x.signals.includes('Large withdrawal'))).toBe(true);
  });

  it('measures deposit rates against the beta on the real history', async () => {
    const pr = await new AlcoService(pool, 'credit_union').pricing();
    if (!pr) return;
    const r = depositRateMoves(pr);
    for (const m of r.moves) {
      expect(m.cutBp).toBeGreaterThanOrEqual(0);
      expect(m.breakEvenPct).toBeGreaterThanOrEqual(0);
      expect(m.breakEvenPct).toBeLessThanOrEqual(100);
    }
  });
});
