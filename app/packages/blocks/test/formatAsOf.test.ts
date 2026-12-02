// The card footer gives the day the data runs to, as the answer above it does, then the build.
import { describe, expect, it } from 'vitest';
import { formatAsOf } from '../src/format.ts';

describe('the card footer date', () => {
  it('names the data’s day before the build that loaded it', () => {
    expect(formatAsOf('2026-10-26T04:10:00-04:00', '2026-10-25')).toBe('Data as of 25 Oct 2026 · nightly build 26 Oct 2026 04:10');
  });
  it('says it once when the build ran the same day, and reads as before without a data day', () => {
    expect(formatAsOf('2026-10-26T04:10:00-04:00', '2026-10-26')).toBe('Data as of nightly build 26 Oct 2026 04:10');
    expect(formatAsOf('2026-10-26T04:10:00-04:00')).toBe('Data as of nightly build 26 Oct 2026 04:10');
    expect(formatAsOf('2026-10-25T00:00:00Z', '2026-10-25')).toBe('Data as of 25 Oct 2026');
  });
});
