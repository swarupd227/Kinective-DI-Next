// Table block (FE-GEN-004): the client builds the grid from the declared columns only; the server
// never sends grid options. Lazy-loaded so AG Grid stays out of the shell's initial bundle.
import { lazy, Suspense, useMemo, useState, useSyncExternalStore } from 'react';
import type React from 'react';
import type { TableBlock } from '@dinext/block-schemas';
import { Download } from 'lucide-react';
import { Button, Menu, TextInput } from '@dinext/ui';
import { useBlockHost } from '../context.tsx';
import { formatDateCell, formatValue } from '../format.ts';
import styles from './TableView.module.css';
import { NoteValue } from './NoteValue.tsx';
import { ROW_INDEX, type RowNav } from './rowNav.ts';

// AG Grid (about 1 MB of code and styles) loads only when a grid is drawn: a phone shows most tables
// as cards and never needs it. preloadBlocks() fetches it ahead on a wider screen.
const DataGrid = lazy(() => import('./DataGrid.tsx'));
/** Rough grid heights, so the space is held while the grid loads and nothing jumps. */
const HEADER_PX = 48;
const ROW_PX = 40;

// Enough for a team or a branch list to read in the conversation without a scrollbar inside it.
const MAX_AUTO_HEIGHT_ROWS = 25;
// A list longer than this gets a search box, so a person can find one row without scrolling.
const SEARCH_FROM_ROWS = 12;
// On a phone a table of three or more columns reads as one card per row, not a grid scrolled sideways.
const PHONE = '(width <= 640px)';
const STACK_MAX_ROWS = 60;
const NUMERIC = new Set(['number', 'currency', 'percent', 'count', 'days']);

const canMatch = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function';
const watchPhone = (changed: () => void) => {
  if (!canMatch()) return () => {};
  const query = window.matchMedia(PHONE);
  query.addEventListener('change', changed);
  return () => query.removeEventListener('change', changed);
};
const isPhone = () => canMatch() && window.matchMedia(PHONE).matches;
/** Read on every draw, so a redraw during a resize can't miss the change. */
const usePhone = () => useSyncExternalStore(watchPhone, isPhone, () => false);

type Column = TableBlock['data']['columns'][number];
const cell = (c: Column, v: unknown) => (v === null || v === undefined || v === '' ? '—' : NUMERIC.has(c.type ?? 'text') && typeof v === 'number' ? formatValue(v, c.type as never, { decimals: c.type === 'percent' ? 2 : undefined }) : c.type === 'date' ? formatDateCell(v) : String(v));

type RowAction = NonNullable<TableBlock['data']['rowActions']>[number];

/** A link that opens in the host's router rather than reloading the page. */
const go = (link: string, onNavigate: ((link: string) => void) | undefined) => (e: React.MouseEvent) => {
  if (!onNavigate) return;
  e.preventDefault();
  onNavigate(link);
};

/** One card per row: the first column is the card's title, the rest are label and value. */
function Stacked({ columns, rows, label, nav, onNavigate }: { columns: Column[]; rows: Record<string, unknown>[]; label: string; nav: (RowAction | undefined)[]; onNavigate?: (link: string) => void }) {
  const [first, ...rest] = columns;
  return (
    <ul className={styles.stack} aria-label={label}>
      {rows.map((r, i) => {
        const row = nav[Number(r[ROW_INDEX] ?? i)];
        const title = first ? cell(first, r[first.field]) : '';
        return (
          <li key={i} className={styles.card}>
            <strong className={styles.cardTitle}>
              {row?.link ? (
                <a href={row.link} className={styles.cardOpen} onClick={go(row.link, onNavigate)}>
                  {title}
                </a>
              ) : (
                title
              )}
            </strong>
            <dl className={styles.pairs}>
              {rest.map((c) => (
                <div key={c.field} className={styles.pair}>
                  <dt>{c.headerName}</dt>
                  <dd className={NUMERIC.has(c.type ?? 'text') ? 'dn-num' : undefined}>
                    {row?.notes?.[c.field] ? <NoteValue value={String(cell(c, r[c.field]))} note={row.notes[c.field]!} row={String(title)} /> : cell(c, r[c.field])}
                  </dd>
                </div>
              ))}
            </dl>
            {!!row?.actions?.length && (
              <div className={styles.cardActions}>
                {row.actions.map((a) => (
                  <a key={a.link} href={a.link} className={styles.cardAction} aria-label={`${a.label}: ${title}`} onClick={go(a.link, onNavigate)}>
                    {a.label}
                  </a>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default function TableView({ block }: { block: TableBlock }) {
  const { columns, rows: raw = [], sort, rowActions, tableActions } = block.data;
  const [query, setQuery] = useState('');
  const host = useBlockHost();
  const listActions = host.onNavigate ? (tableActions ?? []) : [];
  // Each row keeps its position, so its link and actions follow it through sorting and search.
  const rows = useMemo(() => (rowActions?.length ? raw.map((r, i) => ({ ...r, [ROW_INDEX]: i })) : raw), [raw, rowActions]);
  const nav = useMemo<RowNav | undefined>(
    () => (rowActions?.length && host.onNavigate ? { links: rowActions.map((a) => a?.link), actions: rowActions.map((a) => a?.actions), notes: rowActions.map((a) => a?.notes), onNavigate: host.onNavigate } : undefined),
    [rowActions, host.onNavigate],
  );
  const [exporting, setExporting] = useState(false);
  const phone = usePhone();
  const autoHeight = rows.length <= MAX_AUTO_HEIGHT_ROWS;
  const visible = columns.filter((c) => !c.hidden);
  const stacked = phone && visible.length >= 3 && rows.length <= STACK_MAX_ROWS;
  const q = query.trim().toLowerCase();
  const found = q ? rows.filter((r) => visible.some((c) => String(r[c.field] ?? '').toLowerCase().includes(q))) : rows;
  // Only the first letter is lowered, so names and initials in a title keep their capitals.
  const name = (block.title ?? 'this table').replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
  return (
    <div className={styles.wrap}>
      {/* What can be done with the whole list, before the rows themselves (F2). */}
      {listActions.length > 0 && rows.length > 0 && (
        <div className={styles.listActions}>
          {listActions.map((a, i) => (
            <Button key={a.link} size="sm" variant={i === 0 ? 'primary' : 'secondary'} onClick={() => host.onNavigate!(a.link)}>
              {a.label}
            </Button>
          ))}
        </div>
      )}
      {(rows.length > SEARCH_FROM_ROWS || (host.onExportTable && rows.length > 0)) && (
        <div className={styles.tools}>
          {rows.length > SEARCH_FROM_ROWS && (
            <TextInput label={`Search ${name}`} hideLabel type="search" placeholder={`Search ${name}`} value={query} onChange={(e) => setQuery(e.target.value)} className={styles.search} />
          )}
          {/* Any table DI shows can leave as a file: the host writes it and logs the export. */}
          {host.onExportTable && rows.length > 0 && (
            <Menu
              trigger={
                <Button size="sm" variant="ghost" icon={<Download size={14} aria-hidden />} busy={exporting} aria-label={`Export ${name}`}>
                  Export
                </Button>
              }
              items={(['xlsx', 'csv'] as const).map((f) => ({
                id: f,
                label: f === 'xlsx' ? 'Excel (.xlsx)' : 'CSV',
                onSelect: () => {
                  setExporting(true);
                  void host.onExportTable!(block, f).finally(() => setExporting(false));
                },
              }))}
            />
          )}
        </div>
      )}
      {stacked ? (
        <Stacked columns={visible} rows={found} label={block.title ?? 'Table'} nav={nav ? (rowActions ?? []) : []} onNavigate={host.onNavigate} />
      ) : (
        <div className={autoHeight ? undefined : styles.fixed}>
          <Suspense fallback={<div className={styles.loading} style={autoHeight ? { height: HEADER_PX + Math.max(rows.length, 1) * ROW_PX } : undefined} role="status" aria-label={`Loading ${name}`} />}>
            <DataGrid columns={columns} rows={rows} nav={nav} sort={sort} layout={autoHeight ? 'auto' : 'fill'} quickFilter={query.trim() || undefined} ariaLabel={block.title ?? 'Table'} />
          </Suspense>
        </div>
      )}
      {block.data.rowCount > rows.length && (
        <p className={styles.more}>
          Showing {rows.length.toLocaleString()} of {block.data.rowCount.toLocaleString()} rows. Open the grid to see them all.
        </p>
      )}
    </div>
  );
}
