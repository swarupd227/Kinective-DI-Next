// Shared AG Grid host for in-canvas table blocks and workspace grids (FE-GEN-004, spec 8.11).
// AG Grid's JS theming injects <style> tags, which style-src 'self' forbids (spec 11.9), so the grid
// uses the static Quartz stylesheet with its variables mapped to design tokens in DataGrid.module.css.
import 'ag-grid-community/styles/ag-grid.min.css';
import 'ag-grid-community/styles/ag-theme-quartz.min.css';
import { useMemo } from 'react';
import clsx from 'clsx';
import { AgGridReact } from 'ag-grid-react';
import {
  CellStyleModule,
  ClientSideRowModelApiModule,
  ClientSideRowModelModule,
  ModuleRegistry,
  QuickFilterModule,
  RowAutoHeightModule,
  TextFilterModule,
  NumberFilterModule,
  ValidationModule,
  type ColDef,
  type ICellRendererParams,
} from 'ag-grid-community';
import { usePreferences } from '@dinext/ui';
import { formatDateCell, formatValue, type ColumnType } from '../format.ts';
import styles from './DataGrid.module.css';
import { NoteValue } from './NoteValue.tsx';
import { ROW_INDEX, type RowNav } from './rowNav.ts';

ModuleRegistry.registerModules([
  ClientSideRowModelModule,
  // resetRowHeights, which re-measures wrapped rows after a column resize (a phone's narrow grid).
  ClientSideRowModelApiModule,
  CellStyleModule,
  QuickFilterModule,
  RowAutoHeightModule,
  TextFilterModule,
  NumberFilterModule,
  ...(import.meta.env.DEV ? [ValidationModule] : []),
]);

const numeric = new Set<ColumnType>(['number', 'currency', 'percent', 'bp', 'count', 'days']);
const ROW_HEIGHT = { comfortable: 40, compact: 28 } as const;

export interface GridColumn {
  field: string;
  headerName: string;
  type?: ColumnType;
  pinned?: 'left' | 'right';
  hidden?: boolean;
  width?: number;
}

const WRAP_MAX_ROWS = 100;
/** Rough width of one character of grid text, and a cell's side padding, to size columns. */
const CHAR_PX = 8;
const CELL_PADDING_PX = 34;
/** The same for a row's action links, which are set smaller, and the space between two of them. */
const ACTION_CHAR_PX = 7.5;
const ACTION_GAP_PX = 12;
/** Text this short stays on one line; longer text wraps at word breaks. */
const SHORT_TEXT = 28;

/** The first column's value, as a link to the record the row stands for. */
function OpenCell(p: ICellRendererParams & { nav: RowNav }) {
  const link = p.nav.links[Number(p.data?.[ROW_INDEX])];
  const text = p.valueFormatted ?? (p.value === null || p.value === undefined || p.value === '' ? '—' : String(p.value));
  if (!link) return <>{text}</>;
  return (
    <a
      href={link}
      className={styles.open}
      onClick={(e) => {
        e.preventDefault();
        p.nav.onNavigate(link);
      }}
    >
      {text}
    </a>
  );
}

/** A cell whose value has a note in this row; the other rows of the column stay plain. */
function NoteCell(p: ICellRendererParams & { nav: RowNav; named?: string }) {
  const note = p.nav.notes?.[Number(p.data?.[ROW_INDEX])]?.[p.colDef?.field ?? ''];
  const text = p.valueFormatted ?? (p.value === null || p.value === undefined || p.value === '' ? '—' : String(p.value));
  return note ? <NoteValue float value={text} note={note} row={p.named ? String(p.data?.[p.named] ?? '') : undefined} /> : <>{text}</>;
}

/** Up to three things to do with the row. */
function ActionsCell(p: ICellRendererParams & { nav: RowNav; named?: string }) {
  const list = p.nav.actions[Number(p.data?.[ROW_INDEX])] ?? [];
  // Rows share their link words, so each link also says its row to a screen reader.
  const row = p.named ? String(p.data?.[p.named] ?? '') : '';
  return (
    <span className={styles.rowActions}>
      {list.map((a) => (
        <a
          key={a.link}
          href={a.link}
          className={styles.rowAction}
          aria-label={row ? `${a.label}: ${row}` : undefined}
          onClick={(e) => {
            e.preventDefault();
            p.nav.onNavigate(a.link);
          }}
        >
          {a.label}
        </a>
      ))}
    </span>
  );
}

export interface DataGridProps {
  columns: GridColumn[];
  rows: Record<string, string | number | boolean | null>[];
  /** Links and actions per row; rows must carry their position in `__row`. */
  nav?: RowNav;
  sort?: { field: string; dir: 'asc' | 'desc' }[];
  /** 'auto' grows with the rows (small in-canvas tables); 'fill' takes the container height. */
  layout?: 'auto' | 'fill';
  filters?: boolean;
  quickFilter?: string;
  ariaLabel: string;
}

export default function DataGrid({ columns, rows, nav, sort, layout = 'auto', filters = false, quickFilter, ariaLabel }: DataGridProps) {
  const { density, resolvedTheme } = usePreferences();
  const firstShown = columns.find((c) => !c.hidden)?.field;
  const anyActions = !!nav?.actions.some((a) => a?.length);
  // The actions column asks only for the room its widest row of links needs, so short links don't push a table into scrolling sideways.
  const actionsWidth = Math.min(180, Math.max(110, ...(nav?.actions ?? []).map((a) => Math.round((a ?? []).reduce((n, x) => n + x.label.length * ACTION_CHAR_PX, 0)) + Math.max(0, (a?.length ?? 0) - 1) * ACTION_GAP_PX + CELL_PADDING_PX)));

  const columnDefs = useMemo<ColDef[]>(
    () => [
      ...columns.map((c): ColDef => {
        const type = c.type ?? 'text';
        const isNum = numeric.has(type);
        // Long text gets more of the width, so it wraps less than the short columns beside it.
        const sample = rows.slice(0, WRAP_MAX_ROWS);
        const longest = isNum ? 0 : Math.max(0, ...sample.map((r) => String(r[c.field] ?? '').length));
        const format = (v: unknown) => formatValue(v as number | null, type, { decimals: type === 'percent' ? 2 : undefined });
        // The widest thing that shouldn't break: a whole number, a short value such as a name or a date
        // ("Paul Lindqvist (…9364)"), or the longest single word of longer text.
        const keepWhole = (s: string) => (s.length <= SHORT_TEXT ? s.length : Math.max(0, ...s.split(/\s+/).map((w) => w.length)));
        // The header's longest word counts too, so "Component" never breaks as "Comp / onent".
        const headerWord = Math.max(0, ...c.headerName.split(/\s+/).map((w) => w.length));
        const unbroken = Math.max(headerWord, ...sample.map((r) => (isNum ? format(r[c.field]).length : keepWhole(String(r[c.field] ?? '')))));
        return {
          field: c.field,
          headerName: c.headerName,
          pinned: c.pinned,
          hide: c.hidden,
          flex: Math.min(3, Math.max(1, Math.round(longest / 16))),
          // A pinned column doesn't flex, so it takes its stated width rather than the grid's default of 200.
          width: c.pinned ? c.width : undefined,
          // A column narrows only as far as its widest number or word, so values are never cut to "…";
          // a crowded grid scrolls sideways instead.
          // Short phrases are capped at 200px so a six-column report table fits its card; past that
          // they wrap at word breaks.
          // A table with many columns can say how narrow one may go, and its values wrap there.
          minWidth: c.width ?? Math.min(200, Math.max(64, Math.round(unbroken * CHAR_PX) + CELL_PADDING_PX)),
          sort: sort?.find((s) => s.field === c.field)?.dir,
          type: isNum ? 'rightAligned' : undefined,
          // A column's own cellClass replaces the one from its type, so the alignment is repeated here.
          cellClass: isNum ? ['dn-num', 'ag-right-aligned-cell'] : undefined,
          // A long name wraps rather than cutting off. A very large grid keeps its rows even, to stay fast.
          wrapText: !isNum && rows.length <= WRAP_MAX_ROWS,
          autoHeight: !isNum && rows.length <= WRAP_MAX_ROWS,
          filter: filters ? (isNum ? 'agNumberColumnFilter' : 'agTextColumnFilter') : false,
          valueFormatter: isNum ? (p) => format(p.value) : type === 'date' ? (p) => formatDateCell(p.value) : undefined,
          // The first column names the row, so it opens the record the row stands for.
          ...(nav && c.field === firstShown && nav.links.some(Boolean) ? { cellRenderer: OpenCell, cellRendererParams: { nav } } : {}),
          ...(nav?.notes?.some((n) => n?.[c.field]) ? { cellRenderer: NoteCell, cellRendererParams: { nav, named: firstShown } } : {}),
        };
      }),
      ...(nav && anyActions
        ? [{ colId: 'row_actions', headerName: 'Next step', sortable: false, resizable: true, minWidth: actionsWidth, flex: 2, wrapText: true, autoHeight: true, cellRenderer: ActionsCell, cellRendererParams: { nav, named: firstShown } } satisfies ColDef]
        : []),
    ],
    [columns, rows, sort, filters, nav, firstShown, anyActions, actionsWidth],
  );

  return (
    <div
      role="region"
      aria-label={ariaLabel}
      className={clsx('ag-theme-quartz', resolvedTheme === 'dark' && 'ag-theme-quartz-dark', styles.grid, layout === 'fill' && styles.fill)}
    >
      <AgGridReact
        theme="legacy"
        rowData={rows}
        columnDefs={columnDefs}
        rowHeight={ROW_HEIGHT[density]}
        headerHeight={ROW_HEIGHT[density]}
        domLayout={layout === 'auto' ? 'autoHeight' : 'normal'}
        defaultColDef={{ sortable: true, resizable: true, suppressMovable: true, wrapHeaderText: true, autoHeaderHeight: true }}
        quickFilterText={quickFilter}
        // Flex columns settle after the first layout; wrapped rows are measured again so text isn't cut off.
        onFirstDataRendered={(e) => e.api.resetRowHeights()}
        onGridSizeChanged={(e) => e.api.resetRowHeights()}
        onColumnResized={(e) => e.finished && e.api.resetRowHeights()}
        ensureDomOrder
        suppressDragLeaveHidesColumns
        enableCellTextSelection
        animateRows={false}
      />
    </div>
  );
}
