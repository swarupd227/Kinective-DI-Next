// Local economy: what a request is heard as, and what our counties' answer says.
import { describe, expect, it } from 'vitest';
import { ECONOMY_REQUEST, localEconomyModule } from '../src/localEconomy.ts';

describe('local economy requests', () => {
  it('hears a question about a place, and leaves scenarios and loans to others', () => {
    for (const said of ['How is the local economy in our counties?', 'What are home prices doing in King County, WA?', 'What is the median household income in Orleans Parish?', 'How is the economy in our markets?']) expect(said).toMatch(ECONOMY_REQUEST);
    for (const said of ['What if home prices fall 10% in our markets?', 'Stress our county for an economic shock', 'Which loans are exposed to local home prices?', 'What is our deposit market share?', 'What is member income?']) expect(said).not.toMatch(ECONOMY_REQUEST);
  });

  const county = (name: string, income: number, poverty: string, change: number) => ({ county: name, state: 'WA', income, income_year: 2025, poverty, hpi: JSON.stringify([[2020, 9], [2021, 16.2], [2025, change]]), hpi_5y: '40.40', hpi_year: 2025 });
  const moduleOf = (yakima: ReturnType<typeof county>) => {
    const rows: Record<string, unknown> = { King: county('King', 129610, '9.2', -1.2), Yakima: yakima, '': county('', 101963, '10.2', 0) };
    const pool = {
      query: async (sql: string, params: string[] = []) => {
        if (sql.includes('MAX(year)')) return [[{ latest: 2026, first: 2025 }]];
        if (sql.includes('hist_deposit_month')) return [['King', 'Yakima'].map((name, i) => ({ county: name, state: 'WA', year: 2026, branches: 1, deposits: [448e6, 131e6][i] }))];
        return [[rows[sql.includes("county = ''") ? '' : params[0]!]]];
      },
    };
    return localEconomyModule({ pool: pool as never });
  };
  type Answer = { text: string; suggestions: string[]; blocks: { data: { rows: Record<string, string>[] } }[] };
  const run = async (yakima: ReturnType<typeof county>, tool = 0, args = {}) => (await moduleOf(yakima).tools[tool]!.run(args as never, { modules: ['economy'], runId: 'r' } as never)) as unknown as Answer;

  it('leads with the weak county and what we hold there', async () => {
    const answer = await run(county('Yakima', 66857, '16.7', 3.6));
    expect(answer.text).toBe('**Yakima County** is our weak spot: household income is 34.4% below the state’s and poverty is 16.7% against the state’s 10.2%. We hold $131M of deposits there. Home prices fell in 1 of our 2 counties in 2025, most in **King County** (−1.2%).');
    const rows = answer.blocks[0]!.data.rows;
    expect(rows[1]).toMatchObject({ county: 'Yakima, WA', deposits: '$131M', versus: '−34.4%', one: '+3.6%', five: '+40%' });
    expect(rows[2]).toMatchObject({ county: 'WA (state)', income: '$101,963', poverty: '10.2%' });
    expect(answer.suggestions[1]).toBe('Who leads deposits in Yakima County, WA?');
  });

  it('says so when no county is behind the state', async () => {
    const answer = await run(county('Yakima', 110000, '8.0', 3.6));
    expect(answer.text).toMatch(/^All 2 of our counties are at or above the state on income and at or below it on poverty\./);
    // King fell in this data, so the price sentence names it rather than claiming a rise.
    expect(answer.text).toContain('Home prices fell in 1 of our 2 counties');
  });

  it('gives a county its five years in a line, matching the total', async () => {
    const answer = await run(county('Yakima', 66857, '16.7', 3.6), 1, { county: 'Yakima', state: 'WA' });
    expect(answer.text).toContain('34.4% below the state’s $101,963.');
    expect(answer.text).toContain('rose 3.6% in 2025 and rose 40% over five years. By year: 2021 +16.2%, 2025 +3.6%. We hold $131M of deposits there.');
  });
});
