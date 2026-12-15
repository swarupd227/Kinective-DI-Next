// Local economy: what a request is heard as, and what our counties' answer says.
import { describe, expect, it } from 'vitest';
import { ECONOMY_REQUEST, localEconomyModule } from '../src/localEconomy.ts';

describe('local economy requests', () => {
  it('hears a question about a place, and leaves scenarios and loans to others', () => {
    for (const said of ['How is the local economy in our counties?', 'What are home prices doing in King County, WA?', 'What is the median household income in Orleans Parish?', 'How is the economy in our markets?']) expect(said).toMatch(ECONOMY_REQUEST);
    for (const said of ['What if home prices fall 10% in our markets?', 'Stress our county for an economic shock', 'Which loans are exposed to local home prices?', 'What is our deposit market share?', 'What is member income?']) expect(said).not.toMatch(ECONOMY_REQUEST);
  });

  it('says where prices fell and how incomes compare', async () => {
    const county = (name: string, income: number, change: number) => ({ county: name, state: 'WA', income, income_year: 2025, poverty: '9.0', hpi: JSON.stringify([[2025, change]]), hpi_5y: '40.00', hpi_year: 2025 });
    const rows: Record<string, unknown> = { King: county('King', 129610, -1.2), Yakima: county('Yakima', 66857, 3.6), '': county('', 101963, 0) };
    const pool = {
      query: async (sql: string, params: string[] = []) => {
        if (sql.includes('MAX(year)')) return [[{ latest: 2026, first: 2025 }]];
        if (sql.includes('hist_deposit_month')) return [['King', 'Yakima'].map((name, i) => ({ county: name, state: 'WA', year: 2026, branches: 1, deposits: 200 - i }))];
        return [[rows[sql.includes("county = ''") ? '' : params[0]!]]];
      },
    };
    const module = localEconomyModule({ pool: pool as never });
    const answer = (await module.tools[0]!.run({} as never, { modules: ['economy'], runId: 'r' } as never)) as unknown as { text: string; blocks: { data: { rows: Record<string, string>[] } }[] };
    expect(answer.text).toBe('Home prices fell in 1 of our 2 counties in 2025, most in **King County** (−1.2%). Median household income runs from **$66,857** in Yakima County to **$129,610** in King County; the state’s is $101,963.');
    expect(answer.blocks[0]!.data.rows[1]).toMatchObject({ county: 'Yakima, WA', versus: '−34.4%', one: '+3.6%', five: '+40.0%' });
  });
});
