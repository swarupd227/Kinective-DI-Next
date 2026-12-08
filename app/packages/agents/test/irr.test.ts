// Interest rate risk: reading the shock from a question, and the model's behaviour on the warehouse.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IRR_LIMITS_BANK, IrrService, PerShareService } from '@dinext/di-core';
import { tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { irrModule, marginHistory, shockFrom } from '../src/irr.ts';

describe('the rate shock in a question', () => {
  it('reads basis points, percent and direction words, to the nearest modelled shock', () => {
    expect(shockFrom('What happens to NII if rates rise 200 bp?')).toBe(200);
    expect(shockFrom('NEV at plus 300 basis points')).toBe(300);
    expect(shockFrom('What if rates fall 1%?')).toBe(-100);
    expect(shockFrom('minus 240 bps')).toBe(-200);
    expect(shockFrom('rates drop 2 percent')).toBe(-200);
    expect(shockFrom('What is our interest rate risk?')).toBeNull();
  });

  it('routes the ALCO’s questions to the right tool', () => {
    const spec = irrModule({} as IrrService);
    const plan = (t: string) => spec.plan!(t, {} as never);
    expect(plan('What happens to NII if rates rise 200 bp?')).toEqual({ tool: 'irr_scenario', args: { shock_bp: 200 } });
    expect(plan('Show the repricing gap')).toEqual({ tool: 'irr_gap', args: {} });
    expect(plan('What drives our interest rate risk at plus 300 basis points?')).toEqual({ tool: 'irr_drivers', args: { shock_bp: 300 } });
    expect(plan('What assumptions does the model use?')).toEqual({ tool: 'irr_assumptions', args: {} });
    expect(plan('Are we within our rate risk limits?')).toEqual({ tool: 'irr_summary', args: {} });
  });

  it('hears the margin’s sensitivity to rates and answers it from the rate-shock figures', () => {
    const spec = irrModule({} as IrrService);
    const plan = (t: string) => spec.plan!(t, {} as never);
    for (const q of ['What is our net interest margin and how sensitive is it to a rate change?', 'How sensitive is NIM to rates?', 'What happens to our net interest margin if rates rise 1%?']) expect(spec.request.test(q), q).toBe(true);
    expect(plan('What happens to our net interest margin if rates rise 1%?')).toEqual({ tool: 'irr_scenario', args: { shock_bp: 100, margin: true } });
    expect(plan('How sensitive is our net interest margin to a rate change?')).toEqual({ tool: 'irr_summary', args: { margin: true } });
    const rows = [['2025-09-30', 3.26], ['2025-12-31', 3.24], ['2026-03-31', 3.2], ['2026-06-30', 3.16], ['2026-09-30', 3.18]].map(([period, value]) => ({ period: String(period), value: Number(value) }));
    expect(marginHistory(rows)).toBe('Net interest margin was **3.18%** in Q3 2026, down 8 bp from 3.26% in Q3 2025 and up 2 bp from Q2 2026.');
    // A plain margin trend stays with the analytics answer.
    expect(spec.request.test('How has our net interest margin changed, and why?')).toBe(false);
  });

  it('says where the margin stands when the question names it, whatever settings the model sends', async () => {
    const scenario = { shockBp: 100, niiChange: 1e5, niiPct: 0.1, nii: 5e7, nevChange: -1e7, nevPct: -4, nev: 3e8, nevRatio: 19, withinLimits: true };
    const analysis = { bank: false, totalAssets: 1e9, drivers: [], base: { nii: 4.99e7, nev: 3.1e8, nevRatio: 19.5 }, limits: { niiDeclinePct: 15, nevDeclinePct: 25, nevRatioMinPct: 7 }, scenarios: [scenario] };
    const spec = irrModule({ analysis: async () => analysis } as unknown as IrrService, undefined, null, async () => [{ period: '2026-06-30', value: 3.16 }, { period: '2026-09-30', value: 3.18 }]);
    const ctx = { user: { id: 'u', name: 'Dana Lee' }, modules: ['irr'], runId: 'r', threadId: 't' };
    type Out = { text: string; blocks: { title: string; data: { rows: Record<string, string>[] } }[] };
    const run = async (question: string, tool = 'irr_scenario') => (await spec.tools.find((x) => x.name === tool)!.run({ shock_bp: 100 } as never, { ...ctx, question })) as Out;
    const trend = await run('How is our net interest margin trending, and what happens if rates rise 1%?');
    expect(trend.text).toMatch(/^Net interest margin was \*\*3\.18%\*\* in Q3 2026, up 2 bp from Q2 2026\.\n\nIf rates rise 100 bp \(1 point\) at once, /);
    expect(trend.text).toMatch(/That lifts the margin by about \*\*1\.0 bp\*\*\.\n\nNet economic value \(NEV\) falls \*\*\$10\.0M \(−4\.0%\)\*\*[^\n]*\(limit −25%\), leaving an NEV ratio of 19\.0% \(limit: at least 7%\)\. Both are within/);
    expect(trend.blocks[0]!.data.rows[0]).toMatchObject({ today: '$49.9M', after: '$50.0M', change: '+$0.1M (+0.1%)' });
    expect(trend.blocks[0]!.data.rows.map((r) => r.measure)).toEqual(['Net int. income', 'Margin', 'Net econ. value', 'NEV ratio']);
    expect(trend.blocks[0]!.data.rows[1]).toMatchObject({ today: '3.18%', after: '3.19%', change: '+1.0 bp' });
    expect((await run('What happens to NII if rates rise 100 bp?')).text).toMatch(/^If rates rise 100 bp/);
    // A sensitivity question leads with the effect, whichever tool the model picked.
    for (const tool of ['irr_scenario', 'irr_summary']) {
      expect((await run('How sensitive is our net interest margin to a rate change?', tool)).text).toMatch(/^A 100 bp \(1 point\) rise in rates barely moves our margin: up about \*\*1\.0 bp\*\* \(net interest income \+\$0\.1M, \+0\.1%\)\. The margin is \*\*3\.18%\*\*, up 2 bp on the quarter\./);
    }
  });

  it('answers whether money moving into certificates is squeezing the margin', async () => {
    const product = (category: string, balanceThen: number, balance: number, rateThen: number, rateNow: number) => ({ category, balanceThen, balance, rateThen, rateNow, changeBp: 0, beta: null });
    const pr = { start: '2025-08-31', end: '2026-09-30', products: [product('Certificates', 400e6, 520e6, 4.44, 4.05), product('Share Savings', 1100e6, 1080e6, 0.9, 0.7)], total: { repricingBp: -26, mixBp: 16, rateNow: 2.29 } };
    const quarters = (values: number[]) => async () => ['2025-09-30', '2025-12-31', '2026-03-31', '2026-06-30', '2026-09-30'].map((period, i) => ({ period, value: values[i]! }));
    const analysis = { bank: false, totalAssets: 1.86e9, drivers: [] };
    const spec = irrModule({ analysis: async () => analysis } as unknown as IrrService, (async () => pr) as never, null, quarters([3.26, 3.24, 3.2, 3.16, 3.18]), quarters([2.15, 2.2, 2.25, 2.27, 2.24]));
    const asked = 'Are members moving money into higher-rate certificates, and is that squeezing our margin?';
    for (const q of [asked, 'Why did our cost of funds go up?', 'Is the shift to certificates raising our cost of funds?', 'Is our cost of funds rising because of rate or mix?']) {
      expect(spec.exact!.test(q), q).toBe(true);
      expect(spec.plan!(q, {} as never), q).toEqual({ tool: 'irr_funding_cost', args: {} });
    }
    // The plain figures stay with the analytics answer, and certificate renewals with retention.
    for (const q of ['What is our cost of funds and how has it changed?', 'How has the cost of shares and deposits changed by share category?', 'How has our share mix shifted toward certificates?', 'Which certificates mature in the next 90 days and are at risk?']) expect(spec.exact!.test(q), q).toBe(false);
    const ctx = { user: { id: 'u', name: 'Dana Lee' }, modules: ['irr'], runId: 'r', threadId: 't', question: asked };
    for (const tool of ['irr_funding_cost', 'irr_pricing', 'irr_summary']) {
      const r = (await spec.tools.find((x) => x.name === tool)!.run({} as never, ctx)) as { text: string };
      expect(r.text).toMatch(/^Yes\. Members are moving into certificates: 26\.7% of shares in August 2025, before the latest round of rate cuts, and 32\.5% in September 2026\./);
      expect(r.text).toMatch(/lowered the cost of shares \*\*26 bp\*\*; the shift gave back \*\*16 bp\*\* of that, so it fell only 10 bp, to 2\.29%\./);
      expect(r.text).toMatch(/costs about \*\*\$2\.6M a year\*\* at today’s balances, roughly \*\*14 bp\*\* of margin\. The margin is \*\*3\.18%\*\*, down 8 bp in a year\./);
      expect(r.text).toMatch(/call report’s cost of funds, 2\.24% \(up 9 bp in a year\), is a year-to-date average/);
    }
  });

  it('hears a bank CFO’s Fed questions, at once or gradually', () => {
    const spec = irrModule({} as IrrService);
    const plan = (t: string) => spec.plan!(t, {} as never);
    for (const q of ['What happens to our value if the Fed hikes 200 bps?', 'Interest Rate Risk (IRR) / EVE & NII Sensitivity: What happens to your value if Fed hikes 200bps? This is your ALCO report.', 'What if the Fed raises rates 200 bp gradually over a year?', 'What if the Fed cuts 100 bp?', 'Are we within our rate risk limits?', 'Show our EVE sensitivity']) expect(spec.request.test(q), q).toBe(true);
    expect(plan('What happens to our value if the Fed hikes 200 bps?')).toEqual({ tool: 'irr_scenario', args: { shock_bp: 200 } });
    expect(plan('What if the Fed raises rates 200 bp gradually over a year?')).toEqual({ tool: 'irr_scenario', args: { shock_bp: 200, ramp: true } });
    expect(plan('What if the Fed cuts 100 bp?')).toEqual({ tool: 'irr_scenario', args: { shock_bp: -100 } });
    expect(plan('What does a gradual rate rise do to NII?')).toEqual({ tool: 'irr_scenario', args: { shock_bp: 200, ramp: true } });
    // Book value and bond losses stay with their own agents.
    expect(spec.request.test('What are our unrealized losses on securities?')).toBe(false);
  });

  it('hears how to get back inside a limit, or more room under it (E1)', () => {
    const spec = irrModule({} as IrrService);
    const plan = (t: string) => spec.plan!(t, {} as never);
    for (const q of ['How do we get EVE back inside its limit?', 'How do we get more room under the EVE limit?', 'How do we get NEV back inside its limit?']) {
      expect(spec.request.test(q), q).toBe(true);
      expect(plan(q)).toEqual({ tool: 'irr_breach_response', args: {} });
    }
  });
});

describe.skipIf(!(await warehouseAvailable('dinext_t_test_bank')))('a bank’s EVE and NII sensitivity', () => {
  it('says EVE, holds each shock to its own limit, ramps over a year and ties a rise to tangible book value', async () => {
    const pool = tenantPool('dinext_t_test_bank');
    try {
      const svc = new IrrService(pool);
      const a = await svc.analysis();
      expect(a.bank).toBe(true);
      expect(a.ev).toBe('EVE');
      for (const s of a.scenarios.filter((x) => x.shockBp)) {
        expect(s.nevLimitPct).toBe(IRR_LIMITS_BANK.eveDeclinePct[Math.abs(s.shockBp)]);
        expect(s.niiLimitPct).toBe(IRR_LIMITS_BANK.niiDeclinePct[Math.abs(s.shockBp)]);
        const used = Math.max(-s.niiPct / s.niiLimitPct, -s.nevPct / s.nevLimitPct);
        expect(s.status).toBe(used > 1 ? 'Breach' : used >= 0.85 ? 'Watch' : 'Within');
      }
      // With variable commercial lines repricing (each loan's own rate type), +400 bp comes close to the limit without breaching it.
      expect(a.scenarios.find((x) => x.shockBp === 400)!.status).toBe('Watch');
      // A gradual rise takes a different first year from an immediate one (which way depends on how much reprices at
      // once: with variable commercial lines, an immediate rise lifts their income sooner); by the second year rates
      // are the same either way.
      const at = (s: number, ramp: boolean) => a.ramps.find((r) => r.shockBp === s && r.ramp === ramp)!;
      expect(at(200, true).year1Pct).toBeLessThan(0);
      expect(at(200, true).year1Pct).not.toBeCloseTo(at(200, false).year1Pct, 2);
      expect(at(200, true).year2Pct).toBeCloseTo(at(200, false).year2Pct, 6);
      // The instant first year matches the 12-month shock.
      expect(at(200, false).year1Pct).toBeCloseTo(a.scenarios.find((x) => x.shockBp === 200)!.niiPct, 0);
      expect(a.driversByShock[-100]!.find((d) => d.name === 'First mortgages')!.nevChange).toBeGreaterThan(0);

      const spec = irrModule(svc, undefined, new PerShareService(pool));
      const ctx = { user: { id: 'u', name: 'Elena Ortiz' }, modules: ['irr'], runId: 'r', threadId: 't' };
      const tool = (n: string) => spec.tools.find((t) => t.name === n)!;
      const r = (await tool('irr_scenario').run({ shock_bp: 200 } as never, ctx)) as { text: string; blocks: { title: string }[] };
      expect(r.text).toMatch(/^If rates rise 200 bp \(2 points\) at once, net interest income over the next 12 months falls/);
      expect(r.text).toMatch(/\n\nThe bank’s economic value of equity \(EVE\) falls \*\*\$\d+\.\dM \(−\d+\.\d%\)\*\*/);
      expect(r.text).not.toMatch(/\bNII\b/);
      const value = (await tool('irr_scenario').run({ shock_bp: 200 } as never, { ...ctx, question: 'What happens to our value if the Fed hikes 200 bp?' })) as { text: string };
      expect(value.text).toMatch(/^If rates rise 200 bp \(2 points\) at once, the bank’s economic value of equity/);
      expect(r.text).toMatch(/within the board’s −20% limit/);
      expect(r.text).toMatch(/gradually over a year/);
      expect(r.text).toMatch(/tangible book value \*\*\$\d\.\d\d a share\*\*/);
      expect(r.text).not.toMatch(/\bNEV\b/);
      expect(r.text).toMatch(/That (?:trims|lifts) the margin by about \*\*\d+(?:\.\d)? bp\*\*\.|margin about where it is/);
      expect(r.blocks.map((b) => b.title)).toEqual(['If rates rise 200 bp', 'What drives the change in EVE at +200 bp']);
      const slow = (await irrModule(svc, undefined, null, async () => [{ period: '2026-09-30', value: 3.34 }]).tools.find((x) => x.name === 'irr_scenario')!.run({ shock_bp: 200, ramp: true } as never, { ...ctx, question: 'What happens to our margin if rates rise 200 bp gradually over a year?' })) as { text: string; blocks: { data: { rows: Record<string, string>[] } }[] };
      expect(slow.text).toMatch(/^If the Fed raised rates 200 bp \(2 points\) gradually over a year, our margin would be (?:up|down) about \*\*[\d.]+ bp\*\* in the first year and (?:up|down) about \*\*[\d.]+ bp\*\* in the second/);
      expect(slow.blocks[0]!.data.rows.map((x) => x.measure)).toEqual(['NII, gradual yr 1', 'NII, gradual yr 2', 'NIM, gradual yr 1', 'NIM, gradual yr 2', 'NII at once', 'NIM at once', 'EVE']);
      const sum = (await tool('irr_summary').run({} as never, ctx)) as { text: string; blocks: unknown[] };
      expect(sum.text).toMatch(/economic value of equity \(EVE\)/);
      expect(sum.text).not.toMatch(/NEV ratio/);
      expect(sum.blocks).toHaveLength(2);

      // +400 bp uses most of its EVE limit, so DI sizes three moves with the same model to win back room (E1).
      const room = (await svc.breachResponse())!;
      expect(room).toMatchObject({ ev: 'EVE', breached: false, shockBp: 400, limitPct: 35 });
      expect(room.options.map((o) => o.id)).toEqual(['sell_fixed', 'term_funding', 'shorten_investments']);
      for (const o of room.options.filter((x) => x.reaches)) {
        expect(o.evPct).toBeGreaterThanOrEqual(room.targetPct);
        expect(o.evPct).toBeLessThan(room.targetPct + 1);
      }
      const shown = (await tool('irr_breach_response').run({} as never, ctx)) as { text: string; blocks: { title: string; data: { rowActions?: { actions?: { label: string; link: string }[] }[] } }[] };
      expect(shown.text).toMatch(/^EVE at \+400 bp is \*\*−31\.\d%\*\*, inside its −35% limit but using \d+% of it\./);
      expect(shown.text).toMatch(/the choice is the ALCO’s\.$/);
      expect(shown.blocks[0]!.title).toBe('More room under the EVE limit at +400 bp');
      expect(shown.blocks[0]!.data.rowActions![0]!.actions![0]!.link).toMatch(/^\/c\/new\?q=Create%20a%20task%20to%20propose%20to%20ALCO/);
    } finally {
      await pool.end();
    }
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA);

describe.skipIf(!up)('interest rate risk on the warehouse', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
  });
  afterAll(async () => pool.end());

  it('loses NEV as rates rise, on a mortgage-heavy book, and reads the 5300 for investments', async () => {
    const a = await new IrrService(pool).analysis();
    expect(a.fromCallReport).toBe(true);
    const at = (s: number) => a.scenarios.find((x) => x.shockBp === s)!;
    // Fixed-rate mortgages and investments lose value as rates rise; NEV falls with each step up.
    expect(at(100).nevChange).toBeLessThan(0);
    expect(at(300).nevChange).toBeLessThan(at(100).nevChange);
    const mortgages = a.drivers.find((d) => d.name === 'First mortgages')!;
    expect(mortgages.nevChange).toBeLessThan(0);
    // Low-rate savings are worth more to the credit union when rates rise.
    expect(a.drivers.find((d) => d.name === 'Savings')!.nevChange).toBeGreaterThan(0);
    // The base is the base; the gap's bands add up to every position's balance.
    expect(a.base.niiChange).toBe(0);
    const assets = a.drivers.filter((d) => d.side === 'asset').reduce((s, d) => s + d.balance, 0);
    expect(a.gap.reduce((s, g) => s + g.assets, 0)).toBeCloseTo(assets, -3);
    expect(a.assumptions.map(([k]) => k)).toContain('Model of record');
  });
});
