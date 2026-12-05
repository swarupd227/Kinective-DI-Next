// The net worth ratio from insight to action: what moved it, either side, a year ahead, the options,
// and every move handed to people for approval.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blockSchema } from '@dinext/block-schemas';
import { AlcoService, BudgetService, capitalOptions, depositRateMoves, holdingGrowthPct, IrrService, NetWorthDrillService, lossesToCross, NetWorthService, projectNetWorth, ratioBridge, recentPace, stressPace, TaskService, type CapitalQuarter } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { neededRoa, netWorthModule, netWorthWatch, NET_WORTH_REQUEST, scenarioIn, type NetWorthDeps } from '../src/netWorth.ts';
import { stressIn } from '../src/netWorthAsks.ts';
import { moveName } from '../src/netWorthWhatIf.ts';
import { boardScorecard } from '../src/scorecard.ts';
import { SemanticService } from '@dinext/semantic';
import { tiedNetWorth } from '../../tenant-db/src/capitalTie.ts';

const spec = netWorthModule({} as NetWorthDeps);
const toolFor = (text: string) => spec.plan(text, {} as never) as { tool: string; args: Record<string, unknown> };

describe('asking about the net worth ratio', () => {
  it('picks a tool for each request', () => {
    const cases: [string, string][] = [
      ['Why is our net worth ratio trending lower?', 'nw_drivers'],
      ['What moved our net worth ratio?', 'nw_drivers'],
      ['Why did our net worth ratio change?', 'nw_drivers'],
      ['Show net worth and total assets by quarter', 'nw_drivers'],
      ['What earned our net worth in Q2 2026?', 'nw_earnings'],
      ['What grew our total assets in Q3 2026?', 'nw_assets'],
      ['What drove total assets growth this quarter?', 'nw_assets'],
      ['Where is our net worth ratio heading?', 'nw_outlook'],
      ['What happens to our net worth ratio if shares grow 10%?', 'nw_outlook'],
      ['How are we doing against our net worth ratio target?', 'nw_target'],
      ['How can we improve our net worth ratio?', 'nw_options'],
      ['Add the net worth option to repay borrowings from cash to the ALCO agenda', 'nw_send'],
      ['Draft a board note on our net worth ratio', 'nw_note'],
      ['What have we done about our net worth ratio?', 'nw_actions'],
    ];
    for (const [text, tool] of cases) {
      expect(NET_WORTH_REQUEST.test(text), text).toBe(true);
      expect(toolFor(text).tool, text).toBe(tool);
    }
    expect(toolFor('What earned our net worth in Q2 2026?').args).toEqual({ quarter: 'Q2 2026' });
    expect(toolFor('What happens to our net worth ratio if shares grow 10%?').args).toEqual({ asset_growth_pct: 10, of: 'shares' });
    expect(toolFor('Put “repay borrowings from cash” on the ALCO agenda')).toEqual({ tool: 'nw_send', args: { option: 'borrowings' } });
    expect(NET_WORTH_REQUEST.test('Put “cut loan losses 15%” on the ALCO agenda')).toBe(true);
    // Another item for the ALCO agenda isn't a net worth option.
    expect(NET_WORTH_REQUEST.test('Put the certificate pricing on the ALCO agenda')).toBe(false);
    expect(toolFor('Add the net worth option to lower certificate rates 40 bp to the ALCO agenda').args).toEqual({ option: 'rates' });
    expect(toolFor('Add the net worth option to slow asset growth 1 point to the ALCO agenda').args).toEqual({ option: 'growth' });
  });

  it('leaves the filing, the odds and the plain figure to the agents that have them', () => {
    for (const text of ['What’s our net worth ratio?', 'Show our net worth ratio by quarter', 'How likely is our net worth ratio to fall below 10% next year?', 'Why did 997 go up?', 'How has return on assets trended?', 'Why did net interest income change?']) expect(NET_WORTH_REQUEST.test(text), text).toBe(false);
  });

  it('reads the CEO’s own questions, and never answers one with another', () => {
    const cases: [string, string, Record<string, unknown>?][] = [
      ['Show me how much of the drop in our net worth ratio came from growth and how much from earnings. Explain the earnings part line by line, show the trend for the last two years, project the next four quarters, and tell me what you recommend.', 'nw_brief', { expects: 'lower', quarters: 4 }],
      ['Brief me on our net worth ratio', 'nw_brief', {}],
      ['How much of the change in our net worth ratio came from growth and how much from earnings?', 'nw_drivers', {}],
      ['Where did our deposit growth come from this quarter: core shares or certificates, a promotion, large depositors or public units?', 'nw_deposits', {}],
      ['Will the new deposits stay, or is some of it seasonal or one-time money?', 'nw_stay', {}],
      ['Were there any one-time items in our earnings, like securities losses, a legal settlement, merger costs or a special dividend?', 'nw_one_time', {}],
      ['Show our net worth ratio for the last 12 quarters on one chart', 'nw_trend', { asked_quarters: 12 }],
      ['How far is our net worth ratio from 7%, the board floor and the risk-based capital requirement?', 'nw_target', { lines: true }],
      ['What happens to our net worth ratio under a stress case with higher loan losses and rates up 200 basis points?', 'nw_outlook', { losses_up_pct: 100, rates_bp: 200 }],
      ['What happens to our net worth ratio if loan losses triple?', 'nw_outlook', { losses_up_pct: 200, rates_bp: 0 }],
      ['What happens to our net worth ratio under a stress case?', 'nw_outlook', { losses_up_pct: 100, rates_bp: 200 }],
      ['What happens to our net worth ratio if rates fall 100 bp?', 'nw_outlook', { losses_up_pct: 0, rates_bp: -100 }],
      ['Project our net worth ratio over the next eight quarters', 'nw_outlook', {}],
      ['How do we compare with peers on net worth, and are they seeing the same pattern?', 'nw_target', { peer_trend: true }],
      ['Is subordinated debt an option for us?', 'nw_limits', { topic: 'sub_debt' }],
      ['What would selling $50 million of loans do to our net worth ratio?', 'nw_whatif', { move: 'loan_sale', amount: 50e6 }],
      ['What would we have to do if our net worth ratio fell below 7%?', 'nw_limits', { topic: 'below_7' }],
      ['Where can we defer or cut discretionary spending?', 'nw_spending', {}],
      ['How concentrated are our deposits in large depositors?', 'nw_deposits', { focus: 'concentration' }],
      ['Should we tighten underwriting on the portfolio causing the losses?', 'nw_losses', { focus: 'underwriting' }],
      ['How much of our asset growth is sitting in cash or low-yield investments, and what is it earning?', 'nw_parked', {}],
      ['Is our asset and loan growth ahead of the budget and the capital plan?', 'nw_plan', {}],
      ['Did the provision for credit losses jump, and which loan portfolio caused it?', 'nw_losses', {}],
      ['Did non-interest income drop, and why?', 'nw_fees', {}],
      ['Review fee income and non-interest income plans', 'nw_fees', {}],
      ['Should we cut certificate rates to slow deposit growth?', 'nw_whatif', { move: 'certificates' }],
      ['What would lowering certificate rates 50 bp do to our net worth ratio if 10% leaves?', 'nw_whatif', { move: 'certificates', cut_bp: 50, leave_pct: 10 }],
      ['Should we let wholesale or high-cost deposits run off?', 'nw_whatif', { move: 'runoff' }],
      ['Should we sell $75M of loans at 98?', 'nw_whatif', { move: 'loan_sale', amount: 75e6, price: 98 }],
      ['What if we price new loans 50 bp higher?', 'nw_whatif', { move: 'loan_rates', raise_bp: 50 }],
      ['How should we reprice loans and deposits to protect the margin?', 'nw_reprice', {}],
      ['Should we lower the asset growth target in the budget?', 'nw_growth', {}],
      ['Set the board’s net worth floor to 9.5%', 'nw_floor', { value: 9.5 }],
      ['Ask for an underwriting review of auto, indirect loans', 'nw_review', { portfolio: 'auto, indirect' }],
      ['Put the net worth what-if “sell $50.0M of loans at 98” on the ALCO agenda', 'nw_agenda', { move: 'loan_sale', amount: 50e6, price: 98 }],
      ['Brief the board and the supervisory committee on our net worth ratio', 'nw_note', { committee: true }],
      ['Draft a board note on our net worth ratio', 'nw_note', {}],
    ];
    for (const [text, tool, args] of cases) {
      expect(NET_WORTH_REQUEST.test(text), text).toBe(true);
      expect(toolFor(text).tool, text).toBe(tool);
      if (args) expect(toolFor(text).args, text).toEqual(args);
    }
    // The briefing, a stress and a limit are read word for word; odds still go to the simulation.
    expect(spec.exact!.test(cases[0]![0])).toBe(true);
    expect(spec.exact!.test('Is subordinated debt an option for us?')).toBe(true);
    expect(spec.exact!.test('How likely is our net worth ratio to fall below 7% under stress?')).toBe(false);
    expect(spec.exact!.test('What moved our net worth ratio?')).toBe(false);
  });

  it('reads whether the return on assets keeps up with growth', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['Is our ROA high enough to keep the net worth ratio steady if assets grow 6% a year?', { need_roa: true, asset_growth_pct: 6 }],
      ['Is ROA high enough to keep the net worth ratio steady while assets grow at the planned rate?', { need_roa: true, planned: true }],
      ['What return on assets do we need to hold our net worth ratio?', { need_roa: true, how_much: true }],
    ];
    for (const [text, args] of cases) {
      expect(NET_WORTH_REQUEST.test(text), text).toBe(true);
      expect(toolFor(text), text).toEqual({ tool: 'nw_outlook', args });
    }
  });

  it('reads a stress in plain words', () => {
    const usual = { lossesUpPct: 100, ratesBp: 200 };
    expect(stressIn('if loan losses rise 50%', usual)).toEqual({ lossesUpPct: 50, ratesBp: 0 });
    expect(stressIn('if losses double and rates fall 100 bp', usual)).toEqual({ lossesUpPct: 100, ratesBp: -100 });
    expect(stressIn('with a +300 basis point rate shock', usual)).toEqual({ lossesUpPct: 0, ratesBp: 300 });
    expect(stressIn('if shares grow 10%', usual)).toBeNull();
  });

  it('reads a what-if in plain words', () => {
    const pace = { roaPct: 0.9, growthPct: 4 };
    expect(scenarioIn('if deposits fall 5%', pace)).toEqual({ roaPct: 0.9, growthPct: -5 });
    expect(scenarioIn('if return on assets drops to 0.4%', pace)).toEqual({ roaPct: 0.4, growthPct: 4 });
    expect(scenarioIn('if earnings fall 50%', pace)).toEqual({ roaPct: 0.45, growthPct: 4 });
    expect(scenarioIn('where is it heading', pace)).toBeNull();
  });
});

const quarter = (end: string, netWorth: number, assets: number, income: number): CapitalQuarter => ({ end, label: end, netWorth, assets, ratio: Math.round((netWorth / assets) * 10_000) / 100, loans: assets * 0.65, investments: assets * 0.27, cash: assets * 0.05, shares: assets * 0.88, borrowings: 20, flows: { interestIncome: income * 5, interestCost: income * 2, netInterest: income * 3, creditLoss: income / 4, otherIncome: income, expense: income * 2.75, netIncome: income, chargeOffs: income / 4 } });

describe('the arithmetic', () => {
  const a = quarter('2026-06-30', 100, 1000, 2);
  const b = quarter('2026-09-30', 102, 1050, 2);

  it('splits a change into net worth growth and asset growth that add to what the ratios show', () => {
    const bridge = ratioBridge(a, b);
    expect(bridge.change).toBe(Math.round((b.ratio - a.ratio) * 100));
    expect(bridge.fromNetWorth + bridge.fromAssets).toBe(bridge.change);
    expect(bridge.fromNetWorth).toBeGreaterThan(0);
    expect(bridge.fromAssets).toBeLessThan(0);
  });

  it('holds the ratio level at the break-even growth, and lets it fall above it', () => {
    const holds = holdingGrowthPct(b, 0.8);
    expect(projectNetWorth(b, { roaPct: 0.8, growthPct: holds }).at(-1)!.ratio).toBeCloseTo(b.ratio, 1);
    expect(projectNetWorth(b, { roaPct: 0.8, growthPct: holds + 5 }).at(-1)!.ratio).toBeLessThan(b.ratio);
    expect(projectNetWorth(b, { roaPct: 0.8, growthPct: 0 }).map((p) => p.label)).toEqual(['Q4 2026', 'Q1 2027', 'Q2 2027', 'Q3 2027']);
  });

  it('sizes options largest first and leaves out a rate cut there isn’t', () => {
    const q = [quarter('2025-09-30', 94, 960, 2), quarter('2025-12-31', 96, 975, 2), quarter('2026-03-31', 98, 990, 2), a, b];
    const none = capitalOptions(q, null);
    expect(none.map((o) => o.key)).not.toContain('rates');
    expect([...none].sort((x, y) => y.bp - x.bp)).toEqual(none);
    expect(capitalOptions(q, { category: 'Certificate', cutBp: 25, niiGain: 3, breakEvenPct: 12 })[0]!.key).toBeDefined();
    expect(none.every((o) => o.bp > 0 && o.cost.length > 5)).toBe(true);
  });

  it('takes dearer losses and the rate move out of the return, later years too', () => {
    const q = [quarter('2025-09-30', 94, 960, 2), quarter('2025-12-31', 96, 975, 2), quarter('2026-03-31', 98, 990, 2), a, b];
    const pace = recentPace(q)!;
    const losses = stressPace(q, pace, { lossesUpPct: 100, ratesBp: 0 }, null);
    expect(losses.losses).toBeCloseTo(2, 5);
    expect(losses.roaPct).toBeLessThan(pace.roaPct);
    expect(losses.laterRoaPct).toBe(losses.roaPct);
    const rates = stressPace(q, pace, { lossesUpPct: 0, ratesBp: 200 }, { year1Pct: 0, year2Pct: -10 });
    expect(rates.roaPct).toBe(pace.roaPct);
    expect(rates.laterRoaPct).toBeLessThan(pace.roaPct);
    const two = projectNetWorth(b, rates, 8);
    const plain = projectNetWorth(b, pace, 8);
    expect(two[3]!.ratio).toBe(plain[3]!.ratio);
    expect(two[7]!.ratio).toBeLessThan(plain[7]!.ratio);
    // The losses that would take it under a floor do, and a little less doesn't.
    const floor = b.ratio - 1;
    const over = lossesToCross(q, pace, { lossesUpPct: 0, ratesBp: 0 }, null, floor)!;
    const under = (pct: number) => projectNetWorth(b, stressPace(q, pace, { lossesUpPct: pct, ratesBp: 0 }, null), 8).some((p) => p.ratio < floor);
    expect(under(over)).toBe(true);
    expect(under(over - 2)).toBe(false);
  });

  it('works earlier net worth back from the income since, across a new year', () => {
    const tied = tiedNetWorth([{ end: '2025-09-30', netWorth: 1, incomeYtd: 90 }, { end: '2025-12-31', netWorth: 1, incomeYtd: 125 }, { end: '2026-03-31', netWorth: 1, incomeYtd: 30 }, { end: '2026-06-30', netWorth: 1000, incomeYtd: 62 }]);
    expect(tied).toEqual([903, 938, 968, 1000]);
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA).then((ok) => ok && new NetWorthService(tenantPool(SCHEMA)).loaded());

describe.skipIf(!up)('Dana’s net worth ratio', () => {
  let pool: Pool;
  let deps: NetWorthDeps;
  const ctx = { user: { id: 'user:9229', name: 'Dana Lee' }, modules: ['networth'], runId: 'R-nw', threadId: 't-nw' };
  const run = async (name: string, args: Record<string, unknown> = {}) => netWorthModule(deps).tools.find((t) => t.name === name)!.run(args as never, ctx) as Promise<{ text: string; blocks?: { title?: string; data: Record<string, unknown> }[]; change?: { summary: string; blocks?: unknown[] } }>;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
    deps = {
      capital: new NetWorthService(pool),
      tasks: new TaskService(pool),
      rateCut: async () => {
        const pr = await new AlcoService(pool, 'credit_union').pricing();
        const top = pr ? depositRateMoves(pr).moves.find((m) => m.cutBp > 0) : null;
        return top ? { category: top.category, cutBp: top.cutBp, niiGain: top.niiGain, breakEvenPct: top.breakEvenPct } : null;
      },
      rateShock: async (bp) => {
        const r = (await new IrrService(pool).analysis()).ramps.find((x) => x.shockBp === bp && !x.ramp);
        return r ? { year1Pct: r.year1Pct, year2Pct: r.year2Pct } : null;
      },
      drill: new NetWorthDrillService(pool),
      scorecard: async () => (await boardScorecard(await SemanticService.create(pool, 'test_cu', 'credit_union'), pool, 'credit_union')).rows,
      depositMoves: async () => {
        const pr = await new AlcoService(pool, 'credit_union').pricing();
        return pr ? depositRateMoves(pr).moves.filter((m) => m.cutBp > 0).map((m) => ({ category: m.category, cutBp: m.cutBp, niiGain: m.niiGain, breakEvenPct: m.breakEvenPct })) : [];
      },
      budgetLines: (year) => new BudgetService(pool).lines(year),
      today: () => '2026-10-26',
    };
  });
  afterAll(async () => pool.end());

  it('ties every quarter’s change in net worth to that quarter’s net income', async () => {
    const q = await deps.capital.quarters();
    expect(q.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < q.length; i += 1) expect(Math.abs(q[i]!.netWorth - q[i - 1]!.netWorth - q[i]!.flows!.netIncome), q[i]!.label).toBeLessThan(5);
  });

  it('answers every question with figures and blocks that are well formed', async () => {
    for (const [name, args] of [['nw_drivers', {}], ['nw_earnings', {}], ['nw_assets', {}], ['nw_outlook', {}], ['nw_outlook', { asset_growth_pct: 15 }], ['nw_target', {}], ['nw_options', {}], ['nw_actions', {}]] as const) {
      const shown = await run(name, args);
      expect(shown.text.length, name).toBeGreaterThan(60);
      expect(shown.text, name).not.toMatch(/NaN|undefined|Infinity/);
      for (const b of shown.blocks ?? []) expect(blockSchema.safeParse(b).success, name).toBe(true);
    }
    const drivers = await run('nw_drivers');
    expect(drivers.text).toContain('all of it net income');
    // The sentence's parts are the table's columns added up.
    const parts = (drivers.blocks![0]!.data.rows as { earned: string; assets: string }[]).reduce((s, r) => [s[0]! + Number(r.earned.replace('−', '-').replace(' bp', '')), s[1]! + Number(r.assets.replace('−', '-').replace(' bp', ''))], [0, 0]);
    expect(drivers.text).toContain(`Net worth growth added ${parts[0]} bp and asset growth took back ${Math.abs(parts[1]!)} bp`);
    // A question that assumes a fall is put right before anything else.
    expect(toolFor('Why is our net worth ratio trending lower?').args).toEqual({ expects: 'lower' });
    expect((await run('nw_drivers', { expects: 'lower' })).text).toMatch(/^\*\*It isn’t trending lower\*\* \(it last dipped in Q3 2024\).*faster than \d+\.\d% a year/);
    const shares = await run('nw_outlook', { asset_growth_pct: 15, of: 'shares' });
    expect(shares.text).toMatch(/^If shares grow \*\*15\.0% a year\*\* and total assets grow with them/);
    expect(JSON.stringify(shares.blocks![1]!.data.columns)).toContain('Shares +15%');
    expect((await run('nw_outlook', { asset_growth_pct: 15 })).text).toMatch(/fall below the board’s 10\.50% plan in \*\*Q\d 202\d\*\*/);
  });

  it('briefs the CEO in one answer: the split, the earnings, the trend, a stress and a recommendation', async () => {
    const four = await run('nw_brief', { expects: 'lower', quarters: 4 });
    expect(four.text).toMatch(/\*\*Next four quarters:\*\* at the recent pace Q4 2026 10\.71%, Q1 2027 [\d.]+%, Q2 2027 [\d.]+%, Q3 2027 [\d.]+%\./);
    expect(four.text).not.toContain('Next eight quarters');
    const brief = await run('nw_brief', { expects: 'lower' });
    expect(brief.text).toMatch(/^\*\*It didn’t drop\. The ratio is 10\.58%, up \d+ bp since Q3 2025:\*\*/);
    expect(brief.text).toContain('**Earnings:** Q3 2026 earned');
    expect(brief.text).toContain('**Trend:** over the last two years it rose or held in every quarter. Further back it dipped in Q2 2024 and Q3 2024; the chart shows all 12 quarters on file.');
    expect(brief.text).toContain('Without one-time items (core system conversion costs, −$180K), net income was $4.40M.');
    expect(brief.text).toContain('illustrative history');
    expect((brief as unknown as { sources: { label: string }[] }).sources.map((x) => x.label)).toEqual(expect.arrayContaining(['Earlier quarters (illustrative)', 'Peer median (NCUA 5300)', 'One-time items (illustrative)']));
    expect(brief.text).toMatch(/Under stress \(loan losses double and rates rise 200 bp\) it still rises, more slowly: \d+\.\d\d% and \d+\.\d\d%/);
    expect(brief.text).toContain('**DI’s recommendation:**');
    expect(brief.text).not.toMatch(/NaN|undefined|Infinity/);
    expect(brief.blocks!.map((b) => b.title)).toEqual(['Net worth ratio: to date, and ahead', 'What moved the ratio, quarter by quarter', 'What earned it: Q3 2026 against Q2 2026', 'Options, sized for Q3 2027']);
    for (const b of brief.blocks!) expect(blockSchema.safeParse(b).success, b.title).toBe(true);

    const stress = await run('nw_outlook', { losses_up_pct: 100, rates_bp: 200 });
    expect(stress.text).toMatch(/^\*\*Under stress \(loan losses double and rates rise 200 bp\) it still rises, more slowly:\*\* from 10\.58%/);
    expect((await run('nw_outlook', { losses_up_pct: 300, rates_bp: 0 })).text).toMatch(/^\*\*Under stress \([^)]+\) it falls:\*\*/);
    // Estimates are drawn dashed, beside the plan and peer lines.
    const drawn = stress.blocks![0]!.data as { series: { comparison?: boolean }[]; markLines: { label: string }[] };
    expect(drawn.series.map((x) => Boolean(x.comparison))).toEqual([false, true, true]);
    expect(drawn.markLines.map((x) => x.label)).toEqual(['Plan 10.50%', 'Peer median 10.85% (Q2 2026)']);
    expect(stress.text).toContain('DI’s rate model');
    for (const b of stress.blocks!) expect(blockSchema.safeParse(b).success, b.title).toBe(true);
    expect((await run('nw_outlook', { rates_bp: 400 })).text).toContain('Rates are left out');

    expect((await run('nw_trend', { asked_quarters: 12 })).text).toMatch(/^\*\*The ratio went from 10\.05% in Q4 2023 to 10\.58% in Q3 2026, 12 quarters\.\*\* It dipped in Q2 2024 and Q3 2024/);
    expect((await run('nw_trend', { asked_quarters: 20 })).text).toMatch(/^\*\*DI has 12 quarters on file, not the 20 asked\.\*\*/);
    const peers = await run('nw_target', { peer_trend: true });
    expect(peers.text).toMatch(/^\*\*We have been below the peer median in every one of \d+ quarters, by \d+ to \d+ bp\.\*\* The dip was ours: peers rose while we fell\.[\s\S]*the peer median up \d+ bp[\s\S]*Q2 2026/);
    expect((peers.blocks![0] as { subtitle?: string }).subtitle).toMatch(/NCUA 5300 data\. Our figures are demo data/);
    for (const b of peers.blocks!) expect(blockSchema.safeParse(b).success, b.title).toBe(true);
    // Two lines without a projection still need a legend.
    expect((peers.blocks![0]!.data as { legend?: boolean }).legend).toBe(true);
    expect((await run('nw_target', { lines: true })).text).toMatch(/^\*\*358 bp above NCUA’s 7%[\s\S]*no separate board floor[\s\S]*CCULR elected/);

    const pca = await run('nw_limits', { topic: 'below_7' });
    expect(pca.text).toMatch(/^\*\*None of this applies today: at 10\.58% we are 358 bp above[\s\S]*compliance or counsel confirms/);
    expect(JSON.stringify(pca.blocks![0]!.data.rows)).toMatch(/0\.1% of total assets[\s\S]*within 45 days/);
    expect((await run('nw_limits', { topic: 'sub_debt' })).text).toMatch(/^\*\*As the rule reads, it would not raise our ratio today\.\*\*[\s\S]*702\.2[\s\S]*CCULR[\s\S]*Counsel should confirm/);
    const note = (await run('nw_note', { committee: true })) as unknown as { change: { summary: string; apply: { notes: string } } };
    expect(note.change.summary).toContain('board and supervisory committee');
    expect(note.change.apply.notes).toContain('DI’s recommendation');
    expect(note.change.apply.notes).toMatch(/358 bp above the 7% well-capitalized line.*earnings added 94 bp, asset growth took away 38 bp.*a thin margin/);
    // The saved task holds 500 characters: the whole note has to fit.
    expect(note.change.apply.notes.length).toBeLessThanOrEqual(500);
  });

  it('says whether the return on assets is enough at a growth rate, and what it would take', async () => {
    const q = await deps.capital.quarters();
    const holds = await run('nw_outlook', { need_roa: true, asset_growth_pct: 6 });
    expect(holds.text).toMatch(/^\*\*(Yes|No)\.\*\* To hold the net worth ratio at [\d.]+% while total assets grow 6\.0% a year, we need a return on assets of about \*\*0\.6\d%\*\*/);
    expect(holds.text).not.toMatch(/NaN|undefined|Infinity/);
    const need = neededRoa(q.at(-1)!, 6);
    expect(projectNetWorth(q.at(-1)!, { roaPct: need, growthPct: 6 }).at(-1)!.ratio).toBeCloseTo(q.at(-1)!.ratio, 1);
    for (const block of holds.blocks!) expect(blockSchema.safeParse(block).success).toBe(true);
    expect((holds.blocks![1]!.data.markLines as { tone?: string }[]).map((m) => m.tone)).toEqual(['neutral', 'neutral']);
    expect((await run('nw_outlook', { need_roa: true, asset_growth_pct: 30 })).text).toMatch(/^\*\*No\.\*\*[\s\S]*short of that/);
    const much = await run('nw_outlook', { need_roa: true, how_much: true });
    expect(much.text).toMatch(/^\*\*About [\d.]+%\*\*[\s\S]*You named no growth rate/);
    expect(JSON.stringify(holds.blocks![0]!.data)).toContain('Assets +6.0% a year (asked)');
    const planned = await run('nw_outlook', { need_roa: true, planned: true });
    expect(planned.text).toMatch(/plan grows shares 4\.5%[\s\S]*\*\*0\.47%\*\*/);
  });

  it('answers each follow-up from the accounts, loans and ledger', async () => {
    const asks: [string, Record<string, unknown>, RegExp][] = [
      ['nw_one_time', {}, /^\*\*Without one-time items, Q3 2026 earned \$4\.40M, not \$4\.22M\.\*\*[\s\S]*special dividend[\s\S]*illustrative/],
      ['nw_fees', {}, /Overdraft and NSF fees were \$\d+K in Q3 2026, down \$\d+K on Q2 2026/],
      ['nw_deposits', {}, /^\*\*Deposits grew \$[\d.]+M in Q3 2026: certificates \+\$[\d.]+M[\s\S]*more than \$250K[\s\S]*certificate special[\s\S]*no account is marked as public-unit money/],
      ['nw_deposits', { focus: 'concentration' }, /^\*\*[\d,]+ members hold more than \$250K each/],
      ['nw_stay', {}, /^\*\*Q3 2026’s \+\$[\d.]+M is (?:much like|more than|less than)[\s\S]*mature in Q4 2026/],
      ['nw_parked', {}, /^\*\*\$[\d.]+M of the \$[\d.]+M asset growth[\s\S]*\(\d+%\) went into investments and cash\*\*[\s\S]*cost of funds/],
      ['nw_plan', {}, /^\*\*Loan growth is behind \([\d.]+% against 4\.0% planned\) and share growth is ahead[\s\S]*no line for total assets[\s\S]*isn’t outrunning capital/],
      ['nw_losses', {}, /^\*\*Credit loss expense was \$1\.72M in Q3 2026, up \$167K[\s\S]*earlier quarters? on file[\s\S]*Net charge-offs were[\s\S]*lost the most, \$\d+K/],
      ['nw_losses', { focus: 'underwriting' }, /^\*\*Whether to tighten underwriting is for its policy owners/],
      ['nw_fees', {}, /^\*\*Non-interest income [\s\S]*budget[\s\S]*Overdraft/],
      ['nw_spending', {}, /^\*\*Discretionary spending is \$[\d.]+M[\s\S]*management’s call/],
      ['nw_whatif', { move: 'certificates' }, /^\*\*Lowering certificate rates 25 bp[\s\S]*moves the ratio [+−]\d+ bp by Q3 2027/],
      ['nw_whatif', { move: 'runoff' }, /^\*\*Letting \$25\.00M of certificates leave/],
      ['nw_whatif', { move: 'loan_sale' }, /^\*\*Selling \$50\.00M of loans at 100 moves the ratio \+\d+ bp[\s\S]*kept as cash/],
      ['nw_whatif', { move: 'loan_rates' }, /^\*\*Pricing new loans 25 bp higher/],
      ['nw_reprice', {}, /^\*\*The net interest margin is \d\.\d\d%, \d+ bp (?:below|above) the 3\.25% plan\*\*[\s\S]*The largest move is to/],
      ['nw_growth', {}, /^\*\*Each point less asset growth adds about \d+ bp/],
    ];
    for (const [name, args, says] of asks) {
      const shown = await run(name, args);
      expect(shown.text, `${name} ${JSON.stringify(args)}`).toMatch(says);
      expect(shown.text, name).not.toMatch(/NaN|undefined|Infinity/);
      // Each follow-up names its own sources, never just the module's.
      expect((shown as { sources?: unknown[] }).sources?.length, name).toBeGreaterThan(0);
      for (const b of shown.blocks ?? []) {
        expect(blockSchema.safeParse(b).success, `${name} ${b.title}`).toBe(true);
        expect(JSON.stringify(b.data), `${name} ${b.title}`).not.toMatch(/NaN|undefined|Infinity/);
      }
    }
  });

  it('prepares the follow-ups’ hand-offs for approval', async () => {
    for (const args of [{ move: 'certificates', cut_bp: 25, leave_pct: 5 }, { move: 'runoff', amount: 25e6 }, { move: 'loan_sale', amount: 50e6, price: 98 }, { move: 'loan_rates', raise_bp: 25 }, { move: 'deposit_rate', category: 'share savings', cut_bp: 15 }, { move: 'spending' }] as const) {
      // The words on the card's button name the same move again.
      const to = args.move === 'spending' ? 'management' : 'ALCO';
      expect(toolFor(`Put the net worth what-if “${moveName(args)}” on the ${to} agenda`)).toEqual({ tool: 'nw_agenda', args });
      expect((await run('nw_agenda', args)).change?.summary).toMatch(new RegExp(`^Add to the ${to} agenda:`));
    }
    expect((await run('nw_review', { portfolio: 'auto, indirect' })).change?.summary).toBe('Ask lending leadership to review auto, indirect underwriting');
    expect((await run('nw_floor', { value: 9.5 })).change?.summary).toBe('Record the board’s net worth floor: 9.50%');
  });

  it('prepares each option and the board note for approval, and refuses someone without the module', async () => {
    const options = (await run('nw_options')).blocks![0]!.data.rowActions as { actions: { link: string }[] }[];
    for (const row of options) {
      const ask = decodeURIComponent(row.actions[0]!.link.split('q=')[1]!);
      const planned = toolFor(ask);
      expect(planned.tool, ask).toBe('nw_send');
      const out = await run('nw_send', planned.args);
      expect(out.change?.summary, ask).toMatch(/^Add to the ALCO agenda:/);
    }
    expect((await run('nw_note')).change?.blocks?.length).toBe(1);
    await expect(netWorthModule(deps).tools[0]!.run({} as never, { ...ctx, modules: [] })).rejects.toThrow(/leadership and finance/);
    const watch = await netWorthWatch(deps.capital);
    expect(watch).toMatchObject({ title: 'Net worth ratio 10.58%', badge: { label: 'Thin margin' }, actions: [{ label: 'What moved it?' }, { label: 'See options' }] });
  });
});
