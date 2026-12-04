import { describe, expect, it } from 'vitest';
import { benchmarks } from '../src/benchmarks.ts';
import { CU_PEER_ORDER, NCUA_PEER_MEASURES, ncuaPeerMedian, ncuaPeerSource, ncuaPeersBeaten } from '../src/ncuaPeerSource.ts';

describe('peer figures from NCUA 5300 files', () => {
  it('has a median, a count and a source for every scorecard measure', () => {
    for (const m of CU_PEER_ORDER) {
      const found = NCUA_PEER_MEASURES[m]!;
      expect(found.cuts).toHaveLength(101);
      expect(Math.abs(found.cuts[50]! - found.median)).toBeLessThan(0.02);
      expect(ncuaPeerSource(m)).toMatch(/computed by DI from NCUA 5300 data$/);
    }
    const peers = benchmarks('credit_union').filter((r) => r[0] === 'peer');
    expect(peers.map((r) => [r[1], r[2]])).toEqual(CU_PEER_ORDER.map((m) => [m, ncuaPeerMedian(m)]));
    expect(peers.some((r) => /illustrative/.test(r[3]))).toBe(false);
  });

  it('ranks a figure by the share of peers it does better than, either way round', () => {
    const { cuts } = NCUA_PEER_MEASURES.return_on_assets!;
    expect(ncuaPeersBeaten('return_on_assets', cuts[100]! + 1, 'up')).toBe(99);
    expect(ncuaPeersBeaten('return_on_assets', cuts[0]! - 1, 'up')).toBe(0);
    expect(ncuaPeersBeaten('delinquency_ratio_60_plus', -1, 'down')).toBe(99);
    expect(ncuaPeersBeaten('delinquency_ratio_60_plus', 100, 'down')).toBe(0);
    expect(Math.abs(ncuaPeersBeaten('return_on_assets', ncuaPeerMedian('return_on_assets'), 'up')! - 50)).toBeLessThanOrEqual(2);
    expect(Math.abs(ncuaPeersBeaten('efficiency_ratio', ncuaPeerMedian('efficiency_ratio'), 'down')! - 50)).toBeLessThanOrEqual(2);
  });
});
