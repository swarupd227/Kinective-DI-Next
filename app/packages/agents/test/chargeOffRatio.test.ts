// The net charge-off ratio: against plan and peers, quarter by quarter, by loan type and beside
// delinquency, with the chance of exceeding plan left to the simulation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DelinquencyService } from '@dinext/di-core';
import type { ChartBlock, TableBlock } from '@dinext/block-schemas';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { delinquencyModule, LOSS_RATIO } from '../src/delinquency.ts';
import { SIMULATION_REQUEST, simulationModule } from '../src/simulationAgent.ts';

describe('net charge-off questions', () => {
  const spec = delinquencyModule({} as DelinquencyService);
  const tool = (t: string) => (spec.plan(t, {} as never) as { tool: string }).tool;

  it('answers each in code, with the right tool', () => {
    const asks: [string, string][] = [
      ['What is our net charge-off ratio?', 'dq_losses'],
      ['How does our net charge-off ratio compare with plan and peers?', 'dq_losses'],
      ['How are net charge-offs doing against the budget?', 'dq_losses'],
      ['What is our NPL ratio and net charge-off rate?', 'dq_losses'],
      ['Show the net charge-off ratio trend over the last eight quarters', 'dq_loss_trend'],
      ['Why did our net charge-off ratio change?', 'dq_loss_trend'],
      ['Net charge-off ratio by loan type', 'dq_loss_types'],
      ['Does our delinquency lead our charge-offs?', 'dq_loss_monthly'],
      ['Show delinquency 60+ and net charge-offs by month for the last two years', 'dq_loss_monthly'],
    ];
    for (const [q, t] of asks) {
      expect(LOSS_RATIO.test(q), q).toBe(true);
      expect(tool(q), q).toBe(t);
    }
  });

  it('leaves loan detail, other measures and chances to others', () => {
    for (const q of ['Which loans were charged off this year?', 'Show charge-offs and recoveries by loan type', 'How likely is our net charge-off ratio to exceed plan next year?', 'What are the odds net charge-offs beat the budget?', 'Did net charge-offs hurt earnings this quarter?', 'Show the board scorecard with net charge-offs', 'What are our roll rates?']) expect(LOSS_RATIO.test(q), q).toBe(false);
  });

  it('sends the chance of exceeding plan to the simulation', () => {
    const sim = simulationModule({} as never);
    for (const q of ['How likely is our net charge-off ratio to exceed plan next year?', 'What are the odds net charge-offs beat the budget?']) {
      expect(SIMULATION_REQUEST.test(q), q).toBe(true);
      expect(sim.plan(q, {} as never)).toEqual({ tool: 'sim_budget', args: { focus: 'net_charge_off_ratio' } });
    }
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('net charge-offs on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());
  const ctx = { user: { id: 'u_dana', name: 'Dana Lee' }, modules: ['delinquency'], runId: 'R-nco', threadId: 't' };
  type View = { text: string; blocks: (TableBlock | ChartBlock)[] };
  const run = async (n: string, c: object = ctx) => (await delinquencyModule(new DelinquencyService(pool)).tools.find((t) => t.name === n)!.run({} as never, c as never)) as View;
  const table = (v: View, title: RegExp) => v.blocks.find((b): b is TableBlock => b.type === 'table' && title.test(b.title ?? ''))!;

  it('sets the ratio against plan and peers, saying the peer figure is illustrative', async () => {
    const v = await run('dq_losses');
    expect(v.text).toMatch(/annualized \*\*\d\.\d\d%\*\* of average loans/);
    expect(v.text).toMatch(/\*\*(level with|\d+ bp (below|above))\*\* the 0\.55% plan and \*\*(level with|\d+ bp (below|above))\*\* the 0\.72% peer median \(an illustrative figure\)/);
    expect(v.blocks.map((b) => b.type)).toEqual(['table', 'chart']);
    // The axis starts at zero, so a few basis points don't look like a cliff.
    expect((v.blocks[1] as ChartBlock).data.axes!.y![0]!.fromZero).toBe(true);
  });

  it('has a quarterly trend whose last point is the headline, and loan types that add up to the change', async () => {
    const svc = new DelinquencyService(pool);
    const trend = await svc.lossTrend();
    expect(trend.length).toBeGreaterThanOrEqual(5);
    expect(trend.at(-1)!.ratio).toBeCloseTo((await svc.losses())!.ncoRatio, 6);
    const by = (await svc.lossByCategory())!;
    // The loan detail ties to the Call Report, so the types' points are the whole ratio.
    expect(by.categories.reduce((s, c) => s + c.points, 0)).toBeCloseTo(by.total.ratio, 6);
    expect(by.categories.reduce((s, c) => s + c.change!, 0)).toBeCloseTo(by.total.ratio - by.total.priorRatio!, 6);
    expect(by.total.net).toBeCloseTo(trend.at(-1)!.netYtd, 0);
    expect(by.total.ratio).toBeCloseTo(trend.at(-1)!.ratio, 2);
    const v = await run('dq_loss_trend');
    expect(v.text).toMatch(/a year earlier \([+−]?\d+ bp\)/);
    // Each quarter on its own, and the year to date's four quarters-so-far add up to the filed net.
    const quarters = await svc.lossQuarterly();
    expect(quarters.filter((q) => q.quarterEnd.startsWith('2026')).reduce((s, q) => s + q.net, 0)).toBeCloseTo(trend.at(-1)!.netYtd, 0);
    expect(v.blocks[0]!.title).toBe('Net charge-off ratio by quarter');
  });

  it('gives each loan type its own ratio', async () => {
    const t = table(await run('dq_loss_types'), /by loan type/);
    expect(t.data.rows!.map((r) => r.category)).toEqual(expect.arrayContaining(['Auto', 'Credit card', 'Mortgage', 'All loans']));
  });

  it('puts delinquency beside losses and states no lag', async () => {
    const v = await run('dq_loss_monthly');
    expect(v.text).toContain('DI doesn’t state a lag');
    expect(table(v, /Month by month/).data.rows).toHaveLength(24);
  });

  it('keeps a branch to its own loan types and says the ratio is the institution’s', async () => {
    const own = { ...ctx, purviewBranches: ['Westport'] };
    expect((await run('dq_losses', own)).text).toContain('whole institution’s figures');
    expect((await run('dq_loss_types', own)).text).toMatch(/^At Westport, /);
    // Why it changed is the branch's from the first word to the last table.
    const why = await run('dq_loss_trend', own);
    expect(why.text).toMatch(/^At Westport, the net charge-off ratio/);
    expect(why.blocks.map((b) => b.title)).toEqual([expect.stringContaining('at Westport'), expect.stringContaining('at Westport')]);
    // Nothing reads as "$0K", and the branch's own ratio is one button away.
    expect(JSON.stringify(why.blocks)).not.toContain('$0K');
    expect(((await run('dq_losses', own)) as View & { suggestions: string[] }).suggestions[0]).toBe('Why did Westport’s net charge-off ratio change?');
    const monthly = await run('dq_loss_monthly', own);
    expect(monthly.blocks.flatMap((x) => x.provenance.sources.map((y) => y.label))).not.toContain('Call Report values');
    expect((why.blocks[0] as ChartBlock).data.series.map((x) => x.name)).toEqual(['Ours', 'Institution plan 0.55%', 'Institution peers 0.72%']);
    const svc = new DelinquencyService(pool);
    expect((await svc.lossByCategory({ purviewBranches: ['Westport'] }))!.total.average).toBeLessThan((await svc.lossByCategory())!.total.average);
  });
});
