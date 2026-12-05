import { describe, expect, it } from 'vitest';
import { besidePeers } from '../src/scorecard.ts';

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
  });
});
