// Publishing a core pull as a build. A pull lands and is compared with DI; this puts a pull that
// passed its checks into the tables answers read, and records a new build, all in one transaction.
// If a check fails, or anything goes wrong part way, the last good build stays as it was. The latest
// build can be taken back: the rows it changed or removed are kept as they were.
//
// Only what the core sends is written. A column the mapping doesn't read (a credit score) keeps its
// value, and off-core loans, which come from servicers' spreadsheets, are never touched.
import type mysql from 'mysql2/promise';
import { landingTable, undoTable, type Pool } from '@dinext/tenant-db';
import { OFFCORE_PREFIX } from './offcore.ts';
import { CoreError } from './referrals.ts';
import type { PullResult, SourceConnection, SourceService, TableMap } from './sources.ts';

const rows = async <T>(on: Pool | mysql.PoolConnection, sql: string, params: unknown[] = []) => (await on.query(sql, params))[0] as T[];
const day = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);
const n = (x: number) => x.toLocaleString('en-US');
const usd = (x: number) => `$${Math.round(x).toLocaleString('en-US')}`;
const pct = (x: number) => `${(x * 100).toFixed(x > 0 && x < 0.001 ? 3 : 1)}%`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2026-10-25 as 25 Oct 2026. */
const shown = (iso: string) => (iso ? `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : '—');
const IDENT = /^[A-Za-z0-9_]{1,64}$/;

/** What a pull must stay within to be published. Beyond these, a person looks at the core first. */
export const BUILD_LIMITS = {
  /** Share of DI's records the pull may no longer have: more looks like a pull that was cut short. */
  removed: 0.01,
  /** Share of new records. */
  added: 0.05,
  /** How far total open loans or deposits may move. */
  balance: 0.05,
};

/** Build times are kept in the institution's time, at the fixed offset answers show them with. */
const OFFSET_HOURS = -4;
const localSql = (at = new Date()) => new Date(at.getTime() + OFFSET_HOURS * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

export interface BuildCheck {
  name: string;
  pass: boolean;
  found: string;
  needs: string;
}
export interface BuildTableChange {
  diTable: string;
  label: string;
  before: number;
  after: number;
  changed: number;
  added: number;
  removed: number;
}
export interface BuildTotals {
  loans: { before: number; after: number } | null;
  deposits: { before: number; after: number } | null;
}
export interface BuildPlan {
  connection: SourceConnection;
  pull: PullResult;
  /** The date of the data now, and after publishing. */
  asOf: { before: string; after: string | null };
  tables: BuildTableChange[];
  totals: BuildTotals;
  checks: BuildCheck[];
  ok: boolean;
}
export interface PublishedBuild {
  publishId: number;
  buildId: string;
  connection: string;
  syncRunId: number;
  asOf: string;
  previousAsOf: string;
  state: 'published' | 'taken_back';
  canUndo: boolean;
  tables: BuildTableChange[];
  totals: BuildTotals;
  publishedBy: string;
  publishedAt: string;
  undoneBy: string | null;
  undoneAt: string | null;
}

/** The last day of the month before a date: the latest month-end its data covers. */
const monthEndBefore = (iso: string) => new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, 0)).toISOString().slice(0, 10);
/** Rows the core owns: off-core loans share cdm_loan and are left alone. */
const coreRows = (diTable: string, alias: string) => (diTable === 'cdm_loan' ? `(${alias}.source IS NULL OR ${alias}.source NOT LIKE '${OFFCORE_PREFIX}%')` : '1 = 1');
const OPEN: Record<string, string> = { cdm_loan: 'close_date IS NULL AND charge_off_date IS NULL', cdm_deposit_account: 'close_date IS NULL' };

/** The names a table's statements are built from. They come from DI's mapping, and are checked all the same. */
function parts(map: TableMap) {
  const cols = map.columns.map((c) => c.di);
  for (const x of [map.diTable, map.key, ...cols]) if (!IDENT.test(x)) throw new CoreError('INVALID', `The mapping names a column DI can’t use: ${x}.`);
  const others = cols.filter((c) => c !== map.key);
  return { d: map.diTable, l: landingTable(map.diTable), u: undoTable(map.diTable), k: map.key, cols, others, same: others.map((c) => `l.${c} <=> d.${c}`).join(' AND ') || '1 = 1', core: coreRows(map.diTable, 'd') };
}

export class BuildService {
  constructor(
    private readonly pool: Pool,
    /** The build account's connections: the only ones that can write the tables answers read. */
    private readonly buildPool: () => Pool,
    private readonly sources: SourceService,
  ) {}

  private async currentAsOf() {
    const [b] = await rows<{ d: unknown }>(this.pool, "SELECT MAX(as_of_date) AS d FROM meta_build WHERE state = 'completed'");
    return day(b?.d);
  }

  /** The latest pull of any connection that started, whatever became of it: the landing tables hold its rows. */
  private async latestRun() {
    const [r] = await rows<{ id: number | null }>(this.pool, 'SELECT MAX(run_id) AS id FROM src_sync_run');
    return Number(r?.id ?? 0);
  }

  /** What publishing a connection's last pull would change, and whether it may. Changes nothing. */
  async plan(ref?: string | number): Promise<BuildPlan> {
    const connection = await this.sources.connection(ref ?? (await this.sources.connections()).find((c) => c.inUse)?.connectionId);
    if (!connection.inUse) throw new CoreError('INVALID', `Builds don’t use the ${connection.name} yet, so I can’t publish its pull. Ask me to “Use the ${connection.name} for the next build” first; that needs its own approval.`);
    const pull = await this.sources.lastPull(connection.connectionId);
    if (!pull) throw new CoreError('INVALID', `The ${connection.name} hasn’t pulled yet, so there’s nothing to publish. Pull from it first.`);
    const maps = await this.sources.mappedTables(connection);
    if (!maps.tables.length) throw new CoreError('INVALID', `The ${connection.name} has nothing mapped, so there’s nothing to publish.`);

    const before = await this.currentAsOf();
    const after = pull.processDate;
    const checks: BuildCheck[] = [];
    const add = (name: string, pass: boolean, found: string, needs: string) => checks.push({ name, pass, found, needs });

    const latest = await this.latestRun();
    add('Latest pull', latest === pull.runId, latest === pull.runId ? 'Nothing has been pulled since' : 'Another pull started after this one', 'The rows waiting are this pull’s');
    add('Mapping', maps.version === (pull.version ?? null), maps.version === (pull.version ?? null) ? `Version ${maps.version ?? '—'}, as pulled` : `Pulled with version ${pull.version ?? '—'}; now version ${maps.version ?? '—'}`, 'Unchanged since the pull');
    add('Date of the data', Boolean(after && after >= before), after ? `The core’s is ${shown(after)}; DI’s is ${shown(before)}` : 'The core doesn’t say what date its data is', `${shown(before)} or later`);
    const [hist] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_loan_month');
    const lastMonth = day(hist?.m);
    // A core sends where things stand today, not month-ends. Past a month DI has no history for, "last month" would be empty.
    if (after) add('Month-end history', monthEndBefore(after) <= lastMonth, `DI’s history runs to ${shown(lastMonth)}`, `${shown(monthEndBefore(after))} or later`);

    const tables: BuildTableChange[] = [];
    const totals: BuildTotals = { loans: null, deposits: null };
    let blank = 0;
    let clash = 0;
    const unmapped: string[] = [];
    for (const map of maps.tables) {
      const p = parts(map);
      const required = await rows<{ c: string; dflt: unknown }>(this.pool, "SELECT COLUMN_NAME AS c, COLUMN_DEFAULT AS dflt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND IS_NULLABLE = 'NO'", [p.d]);
      unmapped.push(...required.filter((r) => r.dflt === null && !p.cols.includes(r.c)).map((r) => `${map.label}: ${r.c}`));
      const must = required.map((r) => r.c).filter((c) => p.cols.includes(c));
      const [c] = await rows<Record<'landed' | 'blank' | 'in_di' | 'changed' | 'clash' | 'added' | 'removed', number>>(
        this.pool,
        `SELECT (SELECT COUNT(*) FROM ${p.l}) AS landed,
                (SELECT COUNT(*) FROM ${p.l} l WHERE ${must.map((x) => `l.${x} IS NULL`).join(' OR ') || '1 = 0'}) AS blank,
                (SELECT COUNT(*) FROM ${p.d} d WHERE ${p.core}) AS in_di,
                (SELECT COUNT(*) FROM ${p.l} l JOIN ${p.d} d ON d.${p.k} = l.${p.k} WHERE ${p.core} AND NOT (${p.same})) AS changed,
                (SELECT COUNT(*) FROM ${p.l} l JOIN ${p.d} d ON d.${p.k} = l.${p.k} WHERE NOT (${p.core})) AS clash,
                (SELECT COUNT(*) FROM ${p.l} l LEFT JOIN ${p.d} d ON d.${p.k} = l.${p.k} WHERE d.${p.k} IS NULL) AS added,
                (SELECT COUNT(*) FROM ${p.d} d LEFT JOIN ${p.l} l ON l.${p.k} = d.${p.k} WHERE ${p.core} AND l.${p.k} IS NULL) AS removed`,
      );
      const t: BuildTableChange = { diTable: p.d, label: map.label, before: Number(c!.in_di), after: Number(c!.landed), changed: Number(c!.changed), added: Number(c!.added), removed: Number(c!.removed) };
      tables.push(t);
      blank += Number(c!.blank);
      clash += Number(c!.clash);
      const base = Math.max(1, t.before);
      add(`${map.label}: records gone`, t.after > 0 && t.removed / base <= BUILD_LIMITS.removed, `${n(t.removed)} of ${n(t.before)} (${pct(t.removed / base)})`, `At most ${pct(BUILD_LIMITS.removed)}`);
      add(`${map.label}: new records`, t.added / base <= BUILD_LIMITS.added, `${n(t.added)} (${pct(t.added / base)})`, `At most ${pct(BUILD_LIMITS.added)}`);
      if (OPEN[p.d] && p.cols.includes('balance')) {
        const [s] = await rows<{ was: number | null; now: number | null }>(this.pool, `SELECT (SELECT SUM(d.balance) FROM ${p.d} d WHERE ${p.core} AND ${OPEN[p.d]}) AS was, (SELECT SUM(balance) FROM ${p.l} WHERE ${OPEN[p.d]}) AS now`);
        const sum = { before: Number(s?.was ?? 0), after: Number(s?.now ?? 0) };
        totals[p.d === 'cdm_loan' ? 'loans' : 'deposits'] = sum;
        const move = Math.abs(sum.after - sum.before) / Math.max(1, Math.abs(sum.before));
        add(`${map.label}: open balance`, move <= BUILD_LIMITS.balance, `${usd(sum.before)} to ${usd(sum.after)} (${pct(move)})`, `Moves at most ${pct(BUILD_LIMITS.balance)}`);
      }
    }
    add('Values DI needs', blank === 0 && !unmapped.length, unmapped.length ? `Not mapped: ${unmapped.slice(0, 4).join(', ')}` : blank ? `${n(blank)} rows have a blank or a code that isn’t mapped` : 'All there', 'No blanks or held codes');
    if (clash) add('Loan numbers', false, `${n(clash)} are already used by off-core loans`, 'None shared');
    const people = maps.tables.some((m) => m.diTable === 'cdm_party') ? landingTable('cdm_party') : 'cdm_party';
    const accounts = maps.tables.filter((m) => m.diTable !== 'cdm_party' && m.columns.some((c) => c.di === 'party_id'));
    if (accounts.length) {
      let orphans = 0;
      let already = 0;
      for (const m of accounts) {
        const p = parts(m);
        const [o] = await rows<{ now: number; was: number }>(this.pool, `SELECT (SELECT COUNT(*) FROM ${p.l} l LEFT JOIN ${people} q ON q.party_id = l.party_id WHERE q.party_id IS NULL) AS now, (SELECT COUNT(*) FROM ${p.d} d LEFT JOIN cdm_party q ON q.party_id = d.party_id WHERE ${p.core} AND q.party_id IS NULL) AS was`);
        orphans += Number(o!.now);
        already += Number(o!.was);
      }
      add('Accounts with an owner', orphans <= already, orphans ? `${n(orphans)} without one` : 'Every account has one', already ? `At most the ${n(already)} DI has now` : 'All of them');
    }
    return { connection, pull, asOf: { before, after }, tables, totals, checks, ok: checks.every((c) => c.pass) };
  }

  /** Takes the one build lock, so two builds, or a build and an undo, never overlap. */
  private async alone<T>(work: (conn: mysql.PoolConnection) => Promise<T>): Promise<T> {
    const conn = await this.buildPool().getConnection();
    try {
      const [l] = await rows<{ ok: number | null }>(conn, "SELECT GET_LOCK(CONCAT('di_build_', LEFT(SHA1(DATABASE()), 16)), 10) AS ok");
      if (Number(l?.ok) !== 1) throw new CoreError('INVALID', 'Another build is being published right now. Try again in a minute.');
      try {
        await conn.beginTransaction();
        const out = await work(conn);
        await conn.commit();
        return out;
      } catch (e) {
        await conn.rollback().catch(() => {});
        throw e;
      } finally {
        await conn.query("SELECT RELEASE_LOCK(CONCAT('di_build_', LEFT(SHA1(DATABASE()), 16)))").catch(() => {});
      }
    } finally {
      conn.release();
    }
  }

  /**
   * Publishes a pull that was approved, after checking it again. Once per approval: a second call
   * returns the first build. Readers see all of it or none of it.
   */
  async publish(p: { connectionId: number; runId: number }, owner: { userId: string; name: string }, meta: { approvalId: string }): Promise<PublishedBuild> {
    const done = (await this.builds()).find((b) => b.approvalId === meta.approvalId);
    if (done) return done;
    const plan = await this.plan(p.connectionId);
    if (plan.pull.runId !== p.runId) throw new CoreError('INVALID', 'There has been another pull since you approved this one, so nothing was published. Ask again to see what the latest pull would change.');
    const failed = plan.checks.filter((c) => !c.pass);
    if (failed.length) throw new CoreError('INVALID', `Nothing was published: ${failed.map((c) => `${c.name.toLowerCase()} (${c.found})`).join('; ')}. DI’s figures are still those of the last good build.`);
    const maps = (await this.sources.mappedTables(plan.connection)).tables;
    const at = localSql();
    const buildId = `bld_${at.replace(/\D/g, '')}`;
    await this.alone(async (conn) => {
      // Only the latest build can be taken back: this one's rows replace what the last one kept.
      await conn.query('DELETE FROM bld_added');
      await conn.query('UPDATE bld_run SET can_undo = 0 WHERE can_undo = 1');
      for (const map of maps) {
        const x = parts(map);
        await conn.query(`DELETE FROM ${x.u}`);
        const all = (await rows<{ c: string }>(conn, 'SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [x.d])).map((r) => r.c);
        await conn.query(`INSERT INTO ${x.u} (${all.join(', ')}) SELECT ${all.map((c) => `d.${c}`).join(', ')} FROM ${x.d} d LEFT JOIN ${x.l} l ON l.${x.k} = d.${x.k} WHERE ${x.core} AND (l.${x.k} IS NULL OR NOT (${x.same}))`);
        await conn.query(`INSERT INTO bld_added (di_table, record_id) SELECT ?, l.${x.k} FROM ${x.l} l LEFT JOIN ${x.d} d ON d.${x.k} = l.${x.k} WHERE d.${x.k} IS NULL`, [x.d]);
        await conn.query(`DELETE d FROM ${x.d} d LEFT JOIN ${x.l} l ON l.${x.k} = d.${x.k} WHERE ${x.core} AND l.${x.k} IS NULL`);
        if (x.others.length) await conn.query(`UPDATE ${x.d} d JOIN ${x.l} l ON l.${x.k} = d.${x.k} SET ${x.others.map((c) => `d.${c} = l.${c}`).join(', ')} WHERE ${x.core} AND NOT (${x.same})`);
        await conn.query(`INSERT INTO ${x.d} (${x.cols.join(', ')}) SELECT ${x.cols.map((c) => `l.${c}`).join(', ')} FROM ${x.l} l LEFT JOIN ${x.d} d ON d.${x.k} = l.${x.k} WHERE d.${x.k} IS NULL`);
        // DI must now hold exactly what the core sent, row for row, or none of this is kept.
        const [left] = await rows<{ landed: number; same: number; core: number }>(conn, `SELECT (SELECT COUNT(*) FROM ${x.l}) AS landed, (SELECT COUNT(*) FROM ${x.l} l JOIN ${x.d} d ON d.${x.k} = l.${x.k} WHERE ${x.core} AND ${x.same}) AS same, (SELECT COUNT(*) FROM ${x.d} d WHERE ${x.core}) AS core`);
        const expected = plan.tables.find((t) => t.diTable === x.d)!.after;
        if (Number(left!.landed) !== expected || Number(left!.same) !== expected || Number(left!.core) !== expected) throw new CoreError('INVALID', `${map.label} didn’t match the core after loading, so nothing was published. DI’s figures are still those of the last good build.`);
      }
      await conn.query("INSERT INTO meta_build (build_id, as_of_date, completed_at, state) VALUES (?, ?, ?, 'completed')", [buildId, plan.asOf.after, at]);
      await conn.query(
        "INSERT INTO bld_run (build_id, connection_id, connection_name, sync_run_id, as_of_date, previous_as_of, state, can_undo, detail, published_by, published_name, published_at, approval_id) VALUES (?, ?, ?, ?, ?, ?, 'published', 1, ?, ?, ?, ?, ?)",
        [buildId, plan.connection.connectionId, plan.connection.name, plan.pull.runId, plan.asOf.after, plan.asOf.before, JSON.stringify({ tables: plan.tables, totals: plan.totals, checks: plan.checks }), owner.userId, owner.name, at, meta.approvalId],
      );
      // A pull records itself before it lands anything, so one that began meanwhile shows here.
      if ((await this.latestRun()) !== p.runId) throw new CoreError('INVALID', 'Another pull started while this one was being published, so nothing was published. Ask again once it finishes.');
    });
    return (await this.builds()).find((b) => b.buildId === buildId)!;
  }

  /** Takes the latest build back: its new records go, and every row it changed or removed returns as it was. */
  async undo(p: { publishId: number }, owner: { name: string }, meta: { approvalId: string }): Promise<PublishedBuild> {
    const target = async () => (await this.builds()).find((b) => b.publishId === p.publishId);
    const b = await target();
    if (b?.state === 'taken_back' && b.undoApprovalId === meta.approvalId) return b;
    if (!b || b.state !== 'published' || !b.canUndo) throw new CoreError('INVALID', 'That build can’t be taken back any more: only the latest one can.');
    await this.alone(async (conn) => {
      const [still] = await rows<{ can_undo: number }>(conn, "SELECT can_undo FROM bld_run WHERE publish_id = ? AND state = 'published' FOR UPDATE", [p.publishId]);
      if (Number(still?.can_undo) !== 1) throw new CoreError('INVALID', 'That build can’t be taken back any more: only the latest one can.');
      for (const { diTable } of b.tables) {
        const [key] = await rows<{ c: string }>(conn, "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_KEY = 'PRI'", [diTable]);
        const all = (await rows<{ c: string }>(conn, 'SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [diTable])).map((r) => r.c).join(', ');
        const k = key!.c;
        await conn.query(`DELETE d FROM ${diTable} d JOIN bld_added a ON a.di_table = ? AND a.record_id = d.${k}`, [diTable]);
        await conn.query(`DELETE d FROM ${diTable} d JOIN ${undoTable(diTable)} u ON u.${k} = d.${k}`);
        await conn.query(`INSERT INTO ${diTable} (${all}) SELECT ${all} FROM ${undoTable(diTable)}`);
      }
      // The build's own record stays in bld_run; answers go back to the date of the build before it.
      await conn.query('DELETE FROM meta_build WHERE build_id = ?', [b.buildId]);
      await conn.query("UPDATE bld_run SET state = 'taken_back', can_undo = 0, undone_name = ?, undone_at = ?, undo_approval_id = ? WHERE publish_id = ?", [owner.name, localSql(), meta.approvalId, p.publishId]);
    });
    return (await target())!;
  }

  /** Builds published from a core, newest first. */
  async builds(): Promise<(PublishedBuild & { approvalId: string; undoApprovalId: string | null })[]> {
    const list = await rows<Record<string, unknown>>(this.pool, 'SELECT * FROM bld_run ORDER BY publish_id DESC LIMIT 60');
    return list.map((b) => {
      const detail = (typeof b.detail === 'string' ? JSON.parse(b.detail) : b.detail) as { tables: BuildTableChange[]; totals: BuildTotals };
      return {
        publishId: Number(b.publish_id),
        buildId: String(b.build_id),
        connection: String(b.connection_name),
        syncRunId: Number(b.sync_run_id),
        asOf: day(b.as_of_date),
        previousAsOf: day(b.previous_as_of),
        state: b.state as PublishedBuild['state'],
        canUndo: Number(b.can_undo) === 1,
        tables: detail.tables,
        totals: detail.totals,
        publishedBy: String(b.published_name),
        publishedAt: String(b.published_at).slice(0, 16),
        undoneBy: (b.undone_name as string | null) ?? null,
        undoneAt: b.undone_at ? String(b.undone_at).slice(0, 16) : null,
        approvalId: String(b.approval_id),
        undoApprovalId: (b.undo_approval_id as string | null) ?? null,
      };
    });
  }
}
