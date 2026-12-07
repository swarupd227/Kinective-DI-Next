import { describe, expect, it } from 'vitest';
import { peerLabel, STATES } from '@dinext/tenant-db';
import { besidePeers, scorecardHeadline, scorecardNote } from '../src/scorecard.ts';

describe('scorecard against peers', () => {
  it('reads a difference of up to 0.03 points as in line, either side', () => {
    expect(besidePeers(0.73, 0.7, 'down', 2)).toBe(0);
    expect(besidePeers(0.55, 0.54, 'down', 2)).toBe(0);
    expect(besidePeers(0.84, 0.81, 'up', 2)).toBe(0);
  });
  it('still tells better from worse beyond that', () => {
    expect(besidePeers(0.74, 0.7, 'down', 2)).toBe(-1);
    expect(besidePeers(3.18, 3.37, 'up', 2)).toBe(-1);
    expect(besidePeers(0.92, 0.81, 'up', 2)).toBe(1);
    expect(besidePeers(67.8, 71.2, 'down', 1)).toBe(1);
    // One-decimal measures get a band of 0.3: growth 5.0 against 5.2 is in line, 5.0 against 5.5 is not.
    expect(besidePeers(5.0, 5.2, 'up', 1)).toBe(0);
    expect(besidePeers(5.0, 5.5, 'up', 1)).toBe(-1);
  });
});

describe('the scorecard headline', () => {
  it('fits 300 characters however many measures are behind plan', () => {
    const behind = ['net interest margin (3.34% against 3.40%)', 'return on assets (0.99% against 1.00%)', 'loan growth (3.0% against 5.0%)', 'loan-to-deposit (76.3% against 80.0%)', 'net charge-offs (0.35% against 0.30%)', 'efficiency ratio (67.8% against 66.0%)', 'deposit growth (1.0% against 4.0%)'];
    for (let n = 0; n <= behind.length; n++) expect(scorecardHeadline(5, 10, 4, 9, behind.slice(0, n)).length, String(n)).toBeLessThanOrEqual(300);
  });
});

describe('the bank read', () => {
  it('names all five measures the demo bank is behind on', () => {
    const text = scorecardHeadline(5, 10, 4, 9, ['return on assets (0.99% vs 1.00%)', 'net interest margin (3.34% vs 3.40%)', 'loan growth (3.0% vs 5.0%)', 'loan-to-deposit (76.3% vs 80.0%)', 'net charge-offs to average loans (0.35% vs 0.30%)']);
    expect(text).toContain('net charge-offs to average loans');
    expect(text).not.toContain('more');
  });
});

describe('the note under the scorecard', () => {
  it('fits a block subtitle with the longest peer group', () => {
    for (const state of Object.keys(STATES)) expect(scorecardNote(peerLabel({ state, min: 12.25e9, max: 99.75e9 })).length, state).toBeLessThanOrEqual(200);
  });
});
