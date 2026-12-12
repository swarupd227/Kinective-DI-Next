// Deposit market share: what a request is heard as, and how a county is ranked.
import { describe, expect, it } from 'vitest';
import { MARKET_REQUEST, rank, readCounty } from '../src/marketShare.ts';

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
});
