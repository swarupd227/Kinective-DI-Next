// The net worth ratio from insight to action: what moved it, either side, a year ahead, the options,
// and every move handed to people for approval.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blockSchema } from '@dinext/block-schemas';
import { AlcoService, capitalOptions, depositRateMoves, holdingGrowthPct, NetWorthService, projectNetWorth, ratioBridge, TaskService, type CapitalQuarter } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { netWorthModule, netWorthWatch, NET_WORTH_REQUEST, scenarioIn, type NetWorthDeps } from '../src/netWorth.ts';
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
    expect((await run('nw_drivers', { expects: 'lower' })).text).toMatch(/^\*\*It isn’t trending lower on the filed 5300s\*\*.*faster than \d+\.\d% a year/);
    const shares = await run('nw_outlook', { asset_growth_pct: 15, of: 'shares' });
    expect(shares.text).toMatch(/^If shares grow \*\*15\.0% a year\*\* and total assets grow with them/);
    expect(JSON.stringify(shares.blocks![0]!.data.columns)).toContain('Shares +15%');
    expect((await run('nw_outlook', { asset_growth_pct: 15 })).text).toMatch(/fall below the board’s 10\.50% plan in \*\*Q\d 202\d\*\*/);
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
