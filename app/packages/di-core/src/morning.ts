// A branch manager's morning (the Morning Briefing): who is moving money out of the branch, and the
// member appointments on the day, with whether each member has checking. Every figure is worked out
// here from the warehouse; the agents only word it. Nothing here contacts a member.
import type { Pool } from '@dinext/tenant-db';
import { memberNumber } from './relationship.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const day = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

/** Money out in 30 days that counts as leaving: at least this many dollars, and half of what was there. */
export const OUTFLOW_FLOOR = 1_000;
export const OUTFLOW_SHARE = 0.5;
/** On deposit, at least: the members worth a call. Below it, the list is mostly small accounts drifting. */
export const AT_STAKE_FLOOR = 25_000;
const WINDOW_DAYS = 30;

export interface MoneyLeaving {
  partyId: number;
  name: string;
  memberNumber: string;
  last4: string;
  /** Open deposits now: what could still follow. */
  deposits: number;
  /** Years since the member's first account. */
  years: number;
  /** Net dollars out of their shares in the last 30 days, when that counts as leaving. */
  outflow: number | null;
  signals: ('Direct deposit stopped' | 'Share closed' | 'Large withdrawal' | 'Balance down by half')[];
  /** The signals in words, with dates, for the card and the call notes. */
  reason: string;
  lastSignal: string;
}

export interface Appointment {
  eventId: number;
  startsAt: string;
  endsAt: string;
  title: string;
  owner: string;
  ownerUserId: string;
  partyId: number;
  member: string;
  memberNumber: string;
  hasChecking: boolean;
  deposits: number;
}

const SIGNAL: Record<string, MoneyLeaving['signals'][number]> = { DD_STOPPED: 'Direct deposit stopped', SHARE_CLOSED: 'Share closed', LARGE_WITHDRAWAL: 'Large withdrawal' };
const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export class MorningService {
  constructor(private readonly pool: Pool) {}

  private async asOf() {
    const [b] = await rows<{ d: unknown }>(this.pool, "SELECT MAX(as_of_date) AS d FROM meta_build WHERE state = 'completed'").catch(() => []);
    return b?.d ? day(b.d) : null;
  }

  /**
   * Members of these branches whose money is leaving: direct deposit stopped, a share closed or a large
   * withdrawal in the last 30 days, or their shares down by half. Longer-standing members with more on
   * deposit come first: they are the ones a call can keep.
   */
  async moneyLeaving(branches: string[]) {
    const asOf = await this.asOf();
    if (!asOf || !branches.length) return null;
    const alerts = await rows<{ party_id: number; code: string; d: unknown; description: string }>(
      this.pool,
      `SELECT x.party_id, t.code, MAX(x.event_date) AS d, MIN(x.description) AS description FROM (
          SELECT a.primary_party_id AS party_id, aa.type_id, aa.description, aa.event_date FROM cdm_account_alert aa JOIN cdm_account a ON a.account_number = aa.account_number
          UNION ALL SELECT pa.party_id, pa.type_id, pa.description, pa.event_date FROM cdm_person_alert pa) x
         JOIN cdm_alert_type t ON t.type_id = x.type_id JOIN cdm_party p ON p.party_id = x.party_id JOIN cdm_location l ON l.int_id = p.primary_branch_id
        WHERE l.name IN (?) AND t.code IN ('DD_STOPPED', 'SHARE_CLOSED', 'LARGE_WITHDRAWAL') AND x.event_date > DATE_SUB(?, INTERVAL ${WINDOW_DAYS} DAY) AND x.event_date <= ?
        GROUP BY x.party_id, t.code`,
      [branches, asOf, asOf],
    ).catch(() => null);
    if (!alerts) return null;
    const outflows = await rows<{ party_id: number; out30: unknown; d: unknown }>(
      this.pool,
      `SELECT t.party_id, -SUM(t.amount) AS out30, MAX(t.posted) AS d FROM cdm_share_transaction t JOIN cdm_party p ON p.party_id = t.party_id JOIN cdm_location l ON l.int_id = p.primary_branch_id
        WHERE l.name IN (?) AND t.posted > DATE_SUB(?, INTERVAL ${WINDOW_DAYS} DAY) AND t.posted <= ? GROUP BY t.party_id HAVING out30 >= ?`,
      [branches, asOf, asOf, OUTFLOW_FLOOR],
    ).catch(() => []);
    const ids = [...new Set([...alerts.map((a) => Number(a.party_id)), ...outflows.map((o) => Number(o.party_id))])];
    if (!ids.length) return { asOf, days: WINDOW_DAYS, count: 0, deposits: 0, items: [] as MoneyLeaving[] };
    const people = await rows<{ party_id: number; first_name: string; last_name: string; deposits: unknown; shares: unknown; since: unknown }>(
      this.pool,
      `SELECT p.party_id, p.first_name, p.last_name,
              COALESCE(SUM(CASE WHEN d.close_date IS NULL THEN d.balance END), 0) AS deposits,
              COALESCE(SUM(CASE WHEN d.close_date IS NULL AND d.deposit_category IN ('Share Savings', 'Checking', 'Money Market') THEN d.balance END), 0) AS shares,
              MIN(d.open_date) AS since
         FROM cdm_party p LEFT JOIN cdm_deposit_account d ON d.party_id = p.party_id WHERE p.party_id IN (?) GROUP BY p.party_id, p.first_name, p.last_name`,
      [ids],
    );
    const byParty = new Map(people.map((p) => [Number(p.party_id), p]));
    const out = new Map(outflows.map((o) => [Number(o.party_id), { amount: Number(o.out30), date: day(o.d) }]));
    const items: MoneyLeaving[] = [];
    for (const id of ids) {
      const p = byParty.get(id);
      if (!p) continue;
      const mine = alerts.filter((a) => Number(a.party_id) === id);
      const flow = out.get(id);
      const shares = Number(p.shares);
      // Down by half: what left is at least half of what was there 30 days ago (now plus what left).
      const halved = flow && flow.amount >= OUTFLOW_SHARE * (shares + flow.amount) ? flow : null;
      if (!mine.length && !halved) continue;
      if (Number(p.deposits) < AT_STAKE_FLOOR) continue;
      const signals = [...mine.map((a) => SIGNAL[a.code]!), ...(halved ? (['Balance down by half'] as const) : [])];
      const words = [...mine.map((a) => `${SIGNAL[a.code]!.toLowerCase()} ${short(day(a.d))}`), ...(halved ? [`${usd(halved.amount)} out of their shares in ${WINDOW_DAYS} days`] : [])];
      const dates = [...mine.map((a) => day(a.d)), ...(halved ? [halved.date] : [])].sort();
      const since = p.since ? day(p.since) : asOf;
      const years = Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(since)) / (365.25 * 86_400_000)));
      const num = memberNumber(id);
      items.push({ partyId: id, name: `${p.first_name} ${p.last_name}`, memberNumber: num, last4: num.slice(-4), deposits: Math.round(Number(p.deposits)), years, outflow: halved ? Math.round(halved.amount) : null, signals, reason: `${words.join('; ').replace(/^./, (c) => c.toUpperCase())}.`, lastSignal: dates[dates.length - 1]! });
    }
    // More on deposit and longer standing first: weight dollars by tenure, capped at 20 years.
    const weight = (m: MoneyLeaving) => m.deposits * (1 + Math.min(m.years, 20) / 10) + (m.outflow ?? 0);
    items.sort((a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name));
    return { asOf, days: WINDOW_DAYS, count: items.length, deposits: items.reduce((n, m) => n + m.deposits, 0), items };
  }

  /** One member of these branches by name: exactly one, or a question back. */
  async member(name: string, branches: string[] | undefined) {
    const words = name.trim().split(/\s+/);
    const found = await rows<{ party_id: number; first_name: string; last_name: string; branch: string }>(
      this.pool,
      `SELECT p.party_id, p.first_name, p.last_name, l.name AS branch FROM cdm_party p JOIN cdm_location l ON l.int_id = p.primary_branch_id WHERE p.last_name = ?${words.length > 1 ? ' AND p.first_name = ?' : ''}${branches ? ' AND l.name IN (?)' : ''} LIMIT 5`,
      [words.at(-1), ...(words.length > 1 ? [words[0]] : []), ...(branches ? [branches.length ? branches : ['']] : [])],
    );
    return found.map((r) => ({ partyId: Number(r.party_id), name: `${r.first_name} ${r.last_name}`, branch: r.branch, last4: memberNumber(Number(r.party_id)).slice(-4) }));
  }

  /**
   * Where a member's money goes (S2): direct deposits by who pays them and whether they stopped,
   * regular payments out by payee, and the last 30 days of transfers and withdrawals by kind.
   */
  async moneyTrail(partyId: number) {
    const asOf = await this.asOf();
    if (!asOf) return null;
    const feed = await rows<{ txn_type: string; counterparty: string; n: number; total: unknown; first: unknown; last: unknown; avg: unknown }>(
      this.pool,
      `SELECT txn_type, counterparty, COUNT(*) AS n, SUM(amount) AS total, MIN(post_date) AS first, MAX(post_date) AS last, AVG(amount) AS avg FROM cdm_transaction
        WHERE party_id = ? AND post_date > DATE_SUB(?, INTERVAL 180 DAY) GROUP BY txn_type, counterparty ORDER BY ABS(SUM(amount)) DESC`,
      [partyId, asOf],
    ).catch(() => []);
    const recent = await rows<{ code: string; description: string; channel: string; n: number; total: unknown }>(
      this.pool,
      `SELECT t.code, c.description, t.channel, COUNT(*) AS n, -SUM(t.amount) AS total FROM cdm_share_transaction t JOIN cdm_transaction_code c ON c.code = t.code
        WHERE t.party_id = ? AND t.amount < 0 AND t.posted > DATE_SUB(?, INTERVAL ${WINDOW_DAYS} DAY) GROUP BY t.code, c.description, t.channel ORDER BY total DESC LIMIT 8`,
      [partyId, asOf],
    ).catch(() => []);
    const stoppedBy = (last: string) => (Date.parse(asOf) - Date.parse(last)) / 86_400_000 > 35;
    const deposits = feed.filter((f) => f.txn_type === 'DD').map((f) => ({ from: f.counterparty, each: Math.round(Number(f.avg)), last: day(f.last), stopped: stoppedBy(day(f.last)) }));
    const payments = feed.filter((f) => f.txn_type === 'ACH' && Number(f.total) < 0).map((f) => ({ to: f.counterparty, each: Math.round(-Number(f.avg)), times: Number(f.n), last: day(f.last), monthly: Number(f.n) >= 3 }));
    const out30 = recent.map((r) => ({ kind: r.description, channel: r.channel, count: Number(r.n), amount: Math.round(Number(r.total)) }));
    return { asOf, deposits, payments, out30 };
  }

  /** Member appointments on a day at these branches, earliest first, with whether each member has checking. */
  async appointments(branches: string[], on: string) {
    if (!branches.length) return [];
    const found = await rows<Record<string, unknown>>(
      this.pool,
      `SELECT e.event_id, DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i') AS starts_at, DATE_FORMAT(e.ends_at, '%Y-%m-%d %H:%i') AS ends_at, e.title, e.owner_name, e.owner_user_id, p.party_id, p.first_name, p.last_name,
              EXISTS (SELECT 1 FROM cdm_deposit_account d WHERE d.party_id = p.party_id AND d.deposit_category = 'Checking' AND d.close_date IS NULL) AS has_checking,
              (SELECT COALESCE(SUM(d.balance), 0) FROM cdm_deposit_account d WHERE d.party_id = p.party_id AND d.close_date IS NULL) AS deposits
         FROM cal_event e JOIN cdm_party p ON p.party_id = e.party_id JOIN cdm_location l ON l.int_id = p.primary_branch_id
        WHERE e.status = 'Scheduled' AND DATE(e.starts_at) = ? AND l.name IN (?) ORDER BY e.starts_at, e.event_id`,
      [on, branches],
    ).catch(() => []);
    return found.map((r): Appointment => {
      const id = Number(r.party_id);
      return { eventId: Number(r.event_id), startsAt: String(r.starts_at), endsAt: String(r.ends_at), title: String(r.title), owner: String(r.owner_name), ownerUserId: String(r.owner_user_id), partyId: id, member: `${r.first_name} ${r.last_name}`, memberNumber: memberNumber(id), hasChecking: Boolean(Number(r.has_checking)), deposits: Math.round(Number(r.deposits)) };
    });
  }
}
