import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TableBlock } from '@dinext/block-schemas';
import { aboutPeople, linkPeople, moduleTable } from '../src/moduleAgent.ts';

// The drill-down rule: a row that is a person opens that person's record.
const table = () => moduleTable({ agent: 'A', sources: [] }, 'T', 'R', 'x.y', [{ field: 'name', headerName: 'Borrower', type: 'text' }], [{ name: 'Ana' }, { name: 'Bo' }]);
const link = (id: number) => `/members/${id}`;
const actionsOf = (b: unknown) => (b as TableBlock).data.rowActions;

describe('drill-down on rows that are people', () => {
  it('opens each person’s record for those allowed to see it, and puts no id in the rows', () => {
    const out = linkPeople(aboutPeople(table(), [7, undefined]), ['records-members'], link);
    expect(actionsOf(out)).toEqual([{ link: '/members/7' }, {}]);
    expect(JSON.stringify((out as TableBlock).data.rows)).not.toContain('7');
    expect(actionsOf(linkPeople(aboutPeople(table(), [7, 8]), [], link))).toBeUndefined();
  });

  it('is applied to every table with a column of members', () => {
    // A table naming members must say who they are (aboutPeople) or give its rows links itself (withRowActions).
    const dir = join(import.meta.dirname, '../src');
    const missing: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const lines = readFileSync(join(dir, file), 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!/moduleTable\(.*headerName: '(Borrower|Member|Applicant|Customer)'/.test(line)) return;
        const near = lines.slice(Math.max(0, i - 1), i + 4).join('\n');
        if (!/aboutPeople\(|withRowActions\(|bare\(table\)/.test(near)) missing.push(`${file}:${i + 1}`);
      });
    }
    expect(missing).toEqual([]);
  });
});
