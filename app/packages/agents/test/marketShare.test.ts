// Deposit market share: what a request is heard as, and how a county is ranked.
import { describe, expect, it } from 'vitest';
import { MARKET_REQUEST, marketShareModule, percent, points, rank, readCounty } from '../src/marketShare.ts';

describe('market share requests', () => {
  it('hears a market share ask, and leaves loans and depositors to others', () => {
    for (const said of ['What is our deposit market share?', 'Show our market share', 'Who leads deposits in King County, WA?', 'Who has the most deposits in Cook County, Illinois?']) expect(said).toMatch(MARKET_REQUEST);
    for (const said of ['What is our mortgage market share?', 'Who are our largest depositors?', 'What is our loan market share?']) expect(said).not.toMatch(MARKET_REQUEST);
  });

  it('reads the county and state', () => {
    expect(readCounty('Who leads deposits in King County, WA?')).toEqual({ county: 'King', state: 'WA' });
    expect(readCounty('deposit market share in St. Louis County Missouri')).toEqual({ county: 'St. Louis', state: 'MO' });
    expect(readCounty('Who leads deposits in Kanawha County, West Virginia?')).toEqual({ county: 'Kanawha', state: 'WV' });
    expect(readCounty('Who leads deposits in Orleans Parish?')).toEqual({ county: 'Orleans' });
    expect(readCounty('What is our deposit market share?')).toBeNull();
  });

  it('ranks banks by deposits, counting our money in the total', () => {
    const row = (cert: string, deposits: number, year = 2026) => ({ year, cert, name: cert, branches: 1, deposits });
    const { banks, total } = rank([row('a', 100), row('b', 300), row('c', 999, 2022)], 2026, 100);
    expect(total).toBe(500);
    expect(banks.map((b) => [b.cert, b.share])).toEqual([['b', 60], ['a', 20]]);
  });

  it('opens with our share of all our counties, and says which one is losing', async () => {
    const county = (name: string, year: number, deposits: number) => ({ county: name, state: 'WA', year, branches: 1, deposits });
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('MAX(year)')) return [[{ latest: 2026, first: 2022 }]];
        if (sql.includes('hist_deposit_month')) return [[county('King', 2026, 100_000), county('King', 2025, 100_000), county('Pierce', 2026, 50_000), county('Pierce', 2025, 80_000)]];
        return [[2025, 2026].map((year) => ({ year, cert: '1', name: 'First Bank', branches: 3, deposits: 900 }))];
      },
    };
    const answer = async (institutionType: 'credit_union' | 'bank') => (await marketShareModule({ pool: pool as never, institutionType }).tools[0]!.run({} as never, { modules: ['market'], runId: 'r' } as never)) as unknown as { text: string; suggestions: string[] };
    const { text, suggestions } = await answer('credit_union');
    expect(text).toMatch(/^Among banks and us \(credit unions aren’t in the FDIC’s figures\), we hold \*\*7\.7%\*\* of deposits across our 2 counties/);
    expect(text).toContain('**Pierce County** is the only one where our share fell since 2025 (−2.9 pts).');
    expect(suggestions).toEqual(['Who leads deposits in King County, WA?', 'Who leads deposits in Pierce County, WA?']);
    expect((await answer('bank')).text).toMatch(/^We hold \*\*7\.7%\*\* of bank deposits/);
  });

  it('rounds to one decimal, and calls no change no change', () => {
    expect([percent(0.51), percent(0.01), points(0.02), points(-0.4), points(4.12)]).toEqual(['0.5%', '<0.1%', 'No change', '−0.4 pts', '+4.1 pts']);
  });

  it('names who leads each of our counties, with their share', async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('MAX(year)')) return [[{ latest: 2026, first: 2026 }]];
        if (sql.includes('hist_deposit_month')) return [[{ county: 'King', state: 'WA', year: 2026, branches: 2, deposits: 100_000 }]];
        return [[{ year: 2026, cert: '1', name: 'First Bank, National Association', branches: 3, deposits: 300 }]];
      },
    };
    const module = marketShareModule({ pool: pool as never });
    const answer = await module.tools[0]!.run({} as never,{ modules: ['market'], runId: 'r' } as never);
    const table = (answer as unknown as { blocks: { data: { rows: Record<string, string>[] } }[] }).blocks[0]!;
    expect(table.data.rows[0]!.leader).toBe('First Bank (75.0%)');
  });
});
