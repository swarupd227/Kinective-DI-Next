import { describe, expect, it } from 'vitest';
import { coveredSources } from '../src/frame/coveredSources.ts';

const block = (id: string, ...labels: string[]) => ({ id, provenance: { sources: labels.map((label) => ({ kind: 'table', label })) } });

describe('coveredSources', () => {
  it('names each source once when another card lists them all', () => {
    expect([...coveredSources([block('text', 'a', 'b'), block('chart', 'b'), block('table', 'a', 'b')])]).toEqual(['text', 'chart']);
  });
  it('drops a shorter list that follows the full one', () => {
    expect([...coveredSources([block('table', 'a', 'b'), block('chart', 'b')])]).toEqual(['chart']);
  });
  it('keeps the labels no other card carries', () => {
    expect([...coveredSources([block('text', 'a', 'b'), block('chart', 'c')])]).toEqual([]);
    expect([...coveredSources([block('one', 'a'), block('none')])]).toEqual([]);
  });
});
