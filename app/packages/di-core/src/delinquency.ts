// Delinquency in depth: aging buckets, the 30+ and 60+ ratios over time, roll rates (how balances move
// from current to 30, 60, 90 days and charge-off each month), vintage performance, the worst branch and
// product segments, and the largest delinquent loans to work. From the month-end delinquency history
// and the open loans, under the viewer's purview; 60+ ties to the delinquency figures everywhere else.
import type { Pool } from '@dinext/tenant-db';
import { CeclService, type CeclWeights } from './cecl.ts';
import { ProfitabilityService } from './profitability.ts';
import { memberNumber } from './referrals.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const day = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);

export const DQ_BUCKETS = ['Current', '30–59 days', '60–89 days', '90–179 days', '180–359 days', '360+ days'] as const;
const OPEN = [...DQ_BUCKETS];
const DELINQUENT_30 = DQ_BUCKETS.slice(1);
const DELINQUENT_60 = DQ_BUCKETS.slice(2);
export const CHARGED_OFF = 'Charged off';
const label = (end: string) => new Date(`${end}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });

export interface DqScope {
  purviewBranches?: string[];
}

export class DelinquencyService {
  constructor(private readonly pool: Pool) {}

  /** Branch ids the viewer may see, or null for the whole institution. */
  private async branchIds(scope: DqScope) {
    if (!scope.purviewBranches) return null;
    const found = await rows<{ int_id: number }>(this.pool, 'SELECT int_id FROM cdm_location WHERE name IN (?)', [scope.purviewBranches.length ? scope.purviewBranches : ['']]);
    return found.map((r) => r.int_id);
  }

  private async where(scope: DqScope, alias: string) {
    const ids = await this.branchIds(scope);
    return ids ? { sql: ` AND ${alias}.branch_id IN (${ids.length ? ids.join(',') : '0'})`, ids } : { sql: '', ids };
  }

  async months(n = 13) {
    return (await rows<{ m: unknown }>(this.pool, 'SELECT DISTINCT month_end AS m FROM hist_loan_dq_month ORDER BY month_end DESC LIMIT ?', [n])).map((r) => day(r.m)).reverse();
  }

  /** The latest month-end by bucket, and by loan category within each bucket. */
  async aging(scope: DqScope = {}) {
    const w = await this.where(scope, 'q');
    const [latest] = (await this.months(1)) as [string];
    const data = await rows<{ c: string; b: string; bal: number; n: number }>(this.pool, `SELECT q.loan_category AS c, q.bucket AS b, SUM(q.balance) AS bal, SUM(q.loan_count) AS n FROM hist_loan_dq_month q WHERE q.month_end = ? AND q.bucket <> ?${w.sql} GROUP BY q.loan_category, q.bucket`, [latest, CHARGED_OFF]);
    const total = data.reduce((s, r) => s + Number(r.bal), 0);
    const buckets = OPEN.map((b) => {
      const rs = data.filter((r) => r.b === b);
      const balance = rs.reduce((s, r) => s + Number(r.bal), 0);
      return { bucket: b, balance, count: rs.reduce((s, r) => s + Number(r.n), 0), pct: total ? (balance / total) * 100 : 0 };
    });
    const categories = [...new Set(data.map((r) => r.c))].sort().map((c) => {
      const rs = data.filter((r) => r.c === c);
      const all = rs.reduce((s, r) => s + Number(r.bal), 0);
      const by = Object.fromEntries(OPEN.map((b) => [b, rs.filter((r) => r.b === b).reduce((s, r) => s + Number(r.bal), 0)]));
      const d30 = DELINQUENT_30.reduce((s, b) => s + by[b]!, 0);
      const d60 = DELINQUENT_60.reduce((s, b) => s + by[b]!, 0);
      return { category: c, balance: all, by, ratio30: all ? (d30 / all) * 100 : 0, ratio60: all ? (d60 / all) * 100 : 0 };
    });
    const d30 = buckets.slice(1).reduce((s, b) => s + b.balance, 0);
    const d60 = buckets.slice(2).reduce((s, b) => s + b.balance, 0);
    return { month: latest, label: label(latest), total, buckets, categories, ratio30: total ? (d30 / total) * 100 : 0, ratio60: total ? (d60 / total) * 100 : 0, delinquent30: d30, delinquent60: d60 };
  }

  /** The 30+ and 60+ ratios by month, and each bucket's balance. */
  async trend(scope: DqScope = {}, n = 13) {
    const w = await this.where(scope, 'q');
    const months = await this.months(n);
    const data = await rows<{ m: unknown; b: string; bal: number }>(this.pool, `SELECT q.month_end AS m, q.bucket AS b, SUM(q.balance) AS bal FROM hist_loan_dq_month q WHERE q.month_end >= ? AND q.bucket <> ?${w.sql} GROUP BY q.month_end, q.bucket`, [months[0], CHARGED_OFF]);
    return months.map((m) => {
      const rs = data.filter((r) => day(r.m) === m);
      const by = Object.fromEntries(OPEN.map((b) => [b, rs.filter((r) => r.b === b).reduce((s, r) => s + Number(r.bal), 0)]));
      const total = OPEN.reduce((s, b) => s + by[b]!, 0);
      return { month: m, label: label(m), total, by, ratio30: total ? (DELINQUENT_30.reduce((s, b) => s + by[b]!, 0) / total) * 100 : 0, ratio60: total ? (DELINQUENT_60.reduce((s, b) => s + by[b]!, 0) / total) * 100 : 0 };
    });
  }

  /**
   * Roll rates: of last month's balance in each status, the share in each status this month. Rolls
   * forward (current to 30, 30 to 60, 60 to 90 and on to charge-off) lead the delinquency ratio.
   */
  async rolls(scope: DqScope = {}, n = 6) {
    const w = await this.where(scope, 'r');
    const months = await this.months(n);
    const data = await rows<{ m: unknown; f: string; t: string; bal: number }>(this.pool, `SELECT r.month_end AS m, r.from_bucket AS f, r.to_bucket AS t, SUM(r.balance) AS bal FROM hist_loan_roll_month r WHERE r.month_end >= ?${w.sql} GROUP BY r.month_end, r.from_bucket, r.to_bucket`, [months[0]]);
    const rate = (m: string, from: string, to: string[]) => {
      const rs = data.filter((r) => day(r.m) === m && r.f === from);
      const all = rs.reduce((s, r) => s + Number(r.bal), 0);
      return all ? (rs.filter((r) => to.includes(r.t)).reduce((s, r) => s + Number(r.bal), 0) / all) * 100 : 0;
    };
    const latest = months[months.length - 1]!;
    const matrix = OPEN.slice(0, 5).map((from) => ({ from, to: Object.fromEntries([...OPEN, CHARGED_OFF].map((to) => [to, rate(latest, from, [to])])) }));
    // The forward rolls a collections team manages to, month by month.
    const KEY: [string, string, string[]][] = [
      ['Current to 30', 'Current', ['30–59 days']],
      ['30 to 60', '30–59 days', ['60–89 days']],
      ['60 to 90', '60–89 days', ['90–179 days']],
      ['90 to 180', '90–179 days', ['180–359 days']],
      ['90+ to charge-off', '180–359 days', [CHARGED_OFF]],
    ];
    const series = KEY.map(([name, from, to]) => ({ name, from, rates: months.map((m) => ({ month: m, label: label(m), rate: rate(m, from, to) })) }));
    const cure = months.map((m) => ({ month: m, rate: rate(m, '30–59 days', ['Current']) }));
    return { month: latest, label: label(latest), matrix, series, cure };
  }

  /** Delinquency by the year loans were made: whether newer lending performs worse. */
  async vintages(scope: DqScope = {}) {
    const w = await this.where(scope, 'q');
    const [latest] = (await this.months(1)) as [string];
    const data = await rows<{ v: number; b: string; bal: number; n: number }>(this.pool, `SELECT q.vintage_year AS v, q.bucket AS b, SUM(q.balance) AS bal, SUM(q.loan_count) AS n FROM hist_loan_dq_month q WHERE q.month_end = ? AND q.bucket <> ?${w.sql} GROUP BY q.vintage_year, q.bucket`, [latest, CHARGED_OFF]);
    return [...new Set(data.map((r) => Number(r.v)))].sort().map((v) => {
      const rs = data.filter((r) => Number(r.v) === v);
      const total = rs.reduce((s, r) => s + Number(r.bal), 0);
      const sum = (bs: readonly string[]) => rs.filter((r) => bs.includes(r.b)).reduce((s, r) => s + Number(r.bal), 0);
      return { vintage: v, balance: total, loans: rs.reduce((s, r) => s + Number(r.n), 0), ratio30: total ? (sum(DELINQUENT_30) / total) * 100 : 0, ratio60: total ? (sum(DELINQUENT_60) / total) * 100 : 0 };
    });
  }

  /** Branch and product pairs with the highest 60+ ratio, with the change over three months. */
  async segments(scope: DqScope = {}, limit = 8) {
    const w = await this.where(scope, 'q');
    const months = await this.months(4);
    const [first, last] = [months[0]!, months[months.length - 1]!];
    const data = await rows<{ m: unknown; br: string; c: string; b: string; bal: number }>(this.pool, `SELECT q.month_end AS m, loc.name AS br, q.loan_category AS c, q.bucket AS b, SUM(q.balance) AS bal FROM hist_loan_dq_month q JOIN cdm_location loc ON loc.int_id = q.branch_id WHERE q.month_end IN (?, ?) AND q.bucket <> ?${w.sql} GROUP BY q.month_end, loc.name, q.loan_category, q.bucket`, [first, last, CHARGED_OFF]);
    const ratio = (m: string, br: string, c: string) => {
      const rs = data.filter((r) => day(r.m) === m && r.br === br && r.c === c);
      const all = rs.reduce((s, r) => s + Number(r.bal), 0);
      return { all, r: all ? (rs.filter((r) => DELINQUENT_60.includes(r.b as (typeof DELINQUENT_60)[number])).reduce((s, r) => s + Number(r.bal), 0) / all) * 100 : 0 };
    };
    const pairs = [...new Set(data.map((r) => `${r.br}|${r.c}`))].map((k) => {
      const [br, c] = k.split('|') as [string, string];
      const now = ratio(last, br, c);
      const was = ratio(first, br, c);
      return { branch: br, category: c, balance: now.all, ratio60: now.r, changeBp: Math.round((now.r - was.r) * 100) };
    });
    // Material segments only: at least $1M outstanding.
    return pairs.filter((p) => p.balance >= 1_000_000).sort((a, b) => b.ratio60 - a.ratio60).slice(0, limit);
  }

  /**
   * Underwriting or collections (D2): of the loans 60+ days past due at the latest month-end, those that
   * reached 60 days in the last quarter against those already there three months before, with who made
   * the new ones (officer, channel, year made) and their credit score at origination against the book's.
   * New loans going bad points to underwriting; older ones not curing, to collections.
   */
  async newVsOlder(scope: DqScope & { branch?: string; category?: string } = {}) {
    const [m] = await rows<{ last: unknown }>(this.pool, 'SELECT MAX(month_end) AS last FROM hist_loan_account_month');
    if (!m?.last) return null;
    const last = day(m.last);
    const prior = new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)) - 3, 0)).toISOString().slice(0, 10);
    const w = await this.where(scope, 'l');
    const params: unknown[] = [prior, last];
    let extra = '';
    if (scope.branch) {
      extra += ' AND loc.name = ?';
      params.push(scope.branch);
    }
    if (scope.category) {
      extra += ' AND l.loan_category = ?';
      params.push(scope.category);
    }
    const LATE60 = "('60–89 days','90–179 days','180–359 days','360+ days')";
    const found = await rows<Record<string, unknown>>(
      this.pool,
      `SELECT l.loan_id, l.loan_category, l.is_indirect, YEAR(l.open_date) AS made, l.credit_score, h.balance, p0.delinquency_status AS before_status, e.display_name AS officer
         FROM hist_loan_account_month h JOIN cdm_loan l ON l.loan_id = h.loan_id JOIN cdm_location loc ON loc.int_id = l.branch_id
         LEFT JOIN hist_loan_account_month p0 ON p0.loan_id = h.loan_id AND p0.month_end = ?
         LEFT JOIN cdm_employee e ON e.employee_id = l.officer_id
        WHERE h.month_end = ? AND h.delinquency_status IN ${LATE60}${w.sql}${extra}`,
      params,
    );
    const isNew = (r: Record<string, unknown>) => !r.before_status || !(LATE60.includes(`'${String(r.before_status)}'`));
    const sum = (rs: Record<string, unknown>[]) => ({ count: rs.length, balance: rs.reduce((s, r) => s + Number(r.balance), 0) });
    const fresh = found.filter(isNew);
    const older = found.filter((r) => !isNew(r));
    const by = (rs: Record<string, unknown>[], key: (r: Record<string, unknown>) => string) => [...rs.reduce((acc, r) => acc.set(key(r), [...(acc.get(key(r)) ?? []), r]), new Map<string, Record<string, unknown>[]>())].map(([k, v]) => ({ key: k, ...sum(v) })).sort((a, b) => b.balance - a.balance);
    const avgScore = (rs: Record<string, unknown>[]) => {
      const s = rs.map((r) => Number(r.credit_score)).filter((x) => x > 0);
      return s.length ? Math.round(s.reduce((a, b) => a + b, 0) / s.length) : null;
    };
    const [book] = await rows<{ s: unknown }>(this.pool, `SELECT AVG(NULLIF(l.credit_score, 0)) AS s FROM cdm_loan l JOIN cdm_location loc ON loc.int_id = l.branch_id WHERE l.close_date IS NULL AND l.charge_off_date IS NULL${w.sql}${scope.branch ? ' AND loc.name = ?' : ''}${scope.category ? ' AND l.loan_category = ?' : ''}`, [...(scope.branch ? [scope.branch] : []), ...(scope.category ? [scope.category] : [])]);
    return {
      month: last,
      priorMonth: prior,
      fresh: { ...sum(fresh), avgScore: avgScore(fresh) },
      older: { ...sum(older), avgScore: avgScore(older) },
      bookScore: book?.s ? Math.round(Number(book.s)) : null,
      byOfficer: by(fresh, (r) => (r.officer as string | null) ?? 'No officer on file'),
      byChannel: by(fresh, (r) => (Number(r.is_indirect) ? 'Indirect' : 'Direct')),
      byYear: by(fresh, (r) => String(r.made ?? '—')),
      byCategory: by(fresh, (r) => r.loan_category as string),
      /** The loans behind each figure, so any of them can be opened. */
      loans: found.map((r) => ({ loanId: Number(r.loan_id), fresh: isNew(r), officer: (r.officer as string | null) ?? 'No officer on file', year: String(r.made ?? '—') })),
    };
  }

  /**
   * Credit quality by who made the loans (D4): open loans in a score band (below prime, under 680, by
   * default), by originating officer and by channel, with each one's 60+ rate against the band's.
   */
  async byOriginator(scope: DqScope & { minScore?: number; maxScore?: number } = {}) {
    const w = await this.where(scope, 'l');
    const lo = scope.minScore ?? 300;
    const hi = scope.maxScore ?? 679;
    const found = await rows<Record<string, unknown>>(
      this.pool,
      `SELECT COALESCE(e.display_name, 'No officer on file') AS officer, l.is_indirect, COUNT(*) AS n, SUM(l.balance) AS bal, SUM(CASE WHEN l.days_delinquent >= 60 THEN l.balance ELSE 0 END) AS d60
         FROM cdm_loan l LEFT JOIN cdm_employee e ON e.employee_id = l.officer_id
        WHERE l.close_date IS NULL AND l.charge_off_date IS NULL AND l.credit_score BETWEEN ? AND ?${w.sql}
        GROUP BY officer, l.is_indirect`,
      [lo, hi],
    );
    const roll = (key: (r: Record<string, unknown>) => string) => [...found.reduce((acc, r) => {
      const k = key(r);
      const x = acc.get(k) ?? { key: k, loans: 0, balance: 0, d60: 0 };
      x.loans += Number(r.n);
      x.balance += Number(r.bal);
      x.d60 += Number(r.d60);
      return acc.set(k, x);
    }, new Map<string, { key: string; loans: number; balance: number; d60: number }>()).values()].map((x) => ({ ...x, ratio60: x.balance ? (x.d60 / x.balance) * 100 : 0 })).sort((a, b) => b.d60 - a.d60);
    const all = roll(() => 'all')[0] ?? { key: 'all', loans: 0, balance: 0, d60: 0, ratio60: 0 };
    return { minScore: lo, maxScore: hi, total: all, byOfficer: roll((r) => r.officer as string), byChannel: roll((r) => (Number(r.is_indirect) ? 'Indirect' : 'Direct')) };
  }

  /** The largest delinquent loans today, to work: borrower, product, branch, days and balance. */
  async loans(scope: DqScope & { minDays?: number; category?: string; branch?: string; officer?: string; loanIds?: number[]; limit?: number; minScore?: number; maxScore?: number; indirect?: boolean; latestFirst?: boolean } = {}) {
    const w = await this.where(scope, 'l');
    const params: unknown[] = [scope.minDays ?? 60];
    let extra = '';
    if (scope.loanIds?.length) {
      extra += ' AND l.loan_id IN (?)';
      params.push(scope.loanIds);
    }
    if (scope.category) {
      extra += ' AND l.loan_category = ?';
      params.push(scope.category);
    }
    if (scope.branch) {
      extra += ' AND loc.name = ?';
      params.push(scope.branch);
    }
    // The loan officer who made it, by name on file.
    if (scope.officer) {
      extra += ' AND l.officer_id IN (SELECT e.employee_id FROM cdm_employee e WHERE e.display_name = ?)';
      params.push(scope.officer);
    }
    // A credit band, and direct or indirect: the loans behind a by-originator row.
    if (scope.maxScore !== undefined) {
      extra += ' AND l.credit_score BETWEEN ? AND ?';
      params.push(scope.minScore ?? 300, scope.maxScore);
    }
    if (scope.indirect !== undefined) {
      extra += ' AND l.is_indirect = ?';
      params.push(scope.indirect ? 1 : 0);
    }
    params.push(Math.min(100, scope.limit ?? 25));
    const found = await rows<Record<string, unknown>>(this.pool, `SELECT l.loan_id, l.party_id, p.first_name, p.last_name, l.loan_category, loc.name AS branch, l.balance, l.days_delinquent, l.is_indirect, l.open_date, l.credit_score FROM cdm_loan l JOIN cdm_party p ON p.party_id = l.party_id JOIN cdm_location loc ON loc.int_id = l.branch_id WHERE l.close_date IS NULL AND l.charge_off_date IS NULL AND l.days_delinquent >= ?${w.sql}${extra} ORDER BY ${scope.latestFirst ? 'l.days_delinquent DESC, ' : ''}l.balance DESC LIMIT ?`, params);
    return found.map((r) => {
      const days = Number(r.days_delinquent);
      return {
        loanId: Number(r.loan_id),
        partyId: Number(r.party_id),
        name: `${r.first_name as string} ${r.last_name as string}`,
        last4: memberNumber(Number(r.party_id)).slice(-4),
        category: r.loan_category as string,
        branch: r.branch as string,
        balance: Number(r.balance),
        days,
        bucket: days >= 360 ? '360+ days' : days >= 180 ? '180–359 days' : days >= 90 ? '90–179 days' : days >= 60 ? '60–89 days' : days >= 30 ? '30–59 days' : 'Current',
        channel: Number(r.is_indirect) ? 'Indirect' : 'Direct',
        opened: day(r.open_date),
        score: r.credit_score === null || r.credit_score === undefined ? null : Number(r.credit_score),
      };
    });
  }

  /**
   * Charge-offs and recoveries loan by loan, year to date through the latest Call Report quarter (ESP phase 2):
   * by category, the largest, and, for the whole institution, the Call Report lines they add up to.
   */
  async chargeOffs(scope: DqScope & { category?: string } = {}) {
    const has = await rows<{ n: number }>(this.pool, 'SELECT COUNT(*) AS n FROM cdm_loan_chargeoff').catch(() => null);
    if (!has) return null;
    const [q] = await rows<{ q: unknown }>(this.pool, 'SELECT MAX(quarter_end) AS q FROM cr_value').catch(() => []);
    const to = q?.q ? day(q.q) : null;
    if (!to) return null;
    const from = `${to.slice(0, 4)}-01-01`;
    const w = await this.where(scope, 'l');
    const cat = scope.category ? ' AND c.loan_category = ?' : '';
    const catParams = scope.category ? [scope.category] : [];
    const co = await rows<{ c: string; n: number; amt: number }>(this.pool, `SELECT c.loan_category AS c, COUNT(*) AS n, SUM(c.amount) AS amt FROM cdm_loan_chargeoff c JOIN cdm_loan l ON l.loan_id = c.loan_id WHERE c.charge_off_date BETWEEN ? AND ?${w.sql}${cat} GROUP BY c.loan_category`, [from, to, ...catParams]);
    const rec = await rows<{ c: string; amt: number }>(this.pool, `SELECT c.loan_category AS c, SUM(r.amount) AS amt FROM cdm_loan_recovery r JOIN cdm_loan_chargeoff c ON c.loan_id = r.loan_id JOIN cdm_loan l ON l.loan_id = c.loan_id WHERE r.recovery_date BETWEEN ? AND ?${w.sql}${cat} GROUP BY c.loan_category`, [from, to, ...catParams]);
    const cats = [...new Set([...co.map((x) => x.c), ...rec.map((x) => x.c)])];
    const byCategory = cats
      .map((c) => {
        const a = co.find((x) => x.c === c);
        const chargedOff = Number(a?.amt ?? 0);
        const recovered = Number(rec.find((x) => x.c === c)?.amt ?? 0);
        return { category: c, count: Number(a?.n ?? 0), chargedOff, recovered, net: chargedOff - recovered };
      })
      .sort((a, b) => b.net - a.net);
    const largest = (
      await rows<Record<string, unknown>>(
        this.pool,
        `SELECT c.loan_id, l.party_id, p.first_name, p.last_name, c.loan_category, loc.name AS branch, c.charge_off_date, c.amount, c.is_indirect,
                (SELECT COALESCE(SUM(r.amount), 0) FROM cdm_loan_recovery r WHERE r.loan_id = c.loan_id AND r.recovery_date <= ?) AS recovered
           FROM cdm_loan_chargeoff c JOIN cdm_loan l ON l.loan_id = c.loan_id JOIN cdm_party p ON p.party_id = l.party_id JOIN cdm_location loc ON loc.int_id = l.branch_id
          WHERE c.charge_off_date BETWEEN ? AND ?${w.sql}${cat} ORDER BY c.amount DESC LIMIT 15`,
        [to, from, to, ...catParams],
      )
    ).map((r) => ({ loanId: Number(r.loan_id), partyId: Number(r.party_id), name: `${r.first_name as string} ${r.last_name as string}`, last4: memberNumber(Number(r.party_id)).slice(-4), category: r.loan_category as string, branch: r.branch as string, date: day(r.charge_off_date), amount: Number(r.amount), recovered: Number(r.recovered), channel: Number(r.is_indirect) ? 'Indirect' : 'Direct' }));
    const [since] = await rows<{ n: number; amt: number | null }>(this.pool, `SELECT COUNT(*) AS n, SUM(c.amount) AS amt FROM cdm_loan_chargeoff c JOIN cdm_loan l ON l.loan_id = c.loan_id WHERE c.charge_off_date > ?${w.sql}${cat}`, [to, ...catParams]);
    const total = { count: byCategory.reduce((s, x) => s + x.count, 0), chargedOff: byCategory.reduce((s, x) => s + x.chargedOff, 0), recovered: byCategory.reduce((s, x) => s + x.recovered, 0), net: 0 };
    total.net = total.chargedOff - total.recovered;
    // The Call Report lines these add up to, for the whole institution only.
    let reported: { form: string; chargeOffs: number; recoveries: number } | null = null;
    if (!w.sql && !scope.category) {
      const cr = await rows<{ code: string; amount: number }>(this.pool, "SELECT code, amount FROM cr_value WHERE quarter_end = ? AND code IN ('550','551','RIAD4635','RIAD4605')", [to]);
      const v = (c: string) => cr.find((x) => x.code === c);
      if (v('RIAD4635')) reported = { form: 'FFIEC 051 RI-B', chargeOffs: Number(v('RIAD4635')!.amount), recoveries: Number(v('RIAD4605')?.amount ?? 0) };
      else if (v('550')) reported = { form: '5300 Schedule A', chargeOffs: Number(v('550')!.amount), recoveries: Number(v('551')?.amount ?? 0) };
    }
    return { from, to, byCategory, total, largest, reported, since: { count: Number(since?.n ?? 0), amount: Number(since?.amt ?? 0) } };
  }

  /** Net charge-offs and the allowance, from the latest 5300 when there is one, or from an earlier quarter's. */
  async losses(asOf?: string) {
    const cr = await rows<{ code: string; amount: number; q: unknown }>(this.pool, `SELECT code, amount, quarter_end AS q FROM cr_value WHERE quarter_end = ${asOf ? '?' : '(SELECT MAX(quarter_end) FROM cr_value)'} AND code IN ('550','551','025B','AS0048','041B','RIAD4635','RIAD4605','RCON2122','RCON3123','RCON1403','RCON1407')`, asOf ? [asOf] : []).catch(() => []);
    if (!cr.length) return null;
    const v = (c: string) => Number(cr.find((x) => x.code === c)?.amount ?? 0);
    const quarterEnd = day(cr[0]!.q);
    const months = Number(quarterEnd.slice(5, 7));
    // A bank files the FFIEC Call Report: RI-B charge-offs and recoveries, RC-C loans, RC-N noncurrent loans.
    if (cr.some((x) => x.code === 'RIAD4635')) {
      const [ye] = await rows<{ n: unknown }>(this.pool, "SELECT amount AS n FROM cr_value WHERE code = 'RCON2122' AND quarter_end = ?", [`${Number(quarterEnd.slice(0, 4)) - 1}-12-31`]).catch(() => []);
      const loans = v('RCON2122');
      const averageLoans = (loans + (Number(ye?.n ?? 0) || loans)) / 2;
      const net = v('RIAD4635') - v('RIAD4605');
      const nonperforming = v('RCON1403') + v('RCON1407');
      return { bank: true, quarterEnd, netChargeOffs: net, averageLoans, ncoRatio: ((net * (12 / months)) / averageLoans) * 100, allowance: v('RCON3123'), allowanceToLoans: (v('RCON3123') / loans) * 100, coverage: nonperforming ? v('RCON3123') / nonperforming : null, nonperforming, nplRatio: loans ? (nonperforming / loans) * 100 : null };
    }
    // NCUA's average loans: this quarter's 025B and last year-end's loans, averaged.
    const [ye] = await rows<{ n: unknown }>(this.pool, 'SELECT SUM(balance) AS n FROM hist_loan_month WHERE month_end = (SELECT MAX(month_end) FROM hist_loan_month WHERE month_end < ?)', [`${quarterEnd.slice(0, 4)}-01-01`]);
    const yearEnd = Number(ye?.n ?? 0) || v('025B');
    const averageLoans = (v('025B') + yearEnd) / 2;
    return { bank: false, quarterEnd, netChargeOffs: v('550') - v('551'), averageLoans, ncoRatio: (((v('550') - v('551')) * (12 / months)) / averageLoans) * 100, allowance: v('AS0048'), allowanceToLoans: (v('AS0048') / v('025B')) * 100, coverage: v('041B') ? v('AS0048') / v('041B') : null, nonperforming: null, nplRatio: null };
  }

  /**
   * A credit union's allowance at each quarter filed, oldest first, with what sets it beside the loans:
   * 60+ delinquency, loans, the year-to-date loan credit loss expense, charge-offs and recoveries, and the
   * earnings and net worth it comes out of. Empty for a bank, which has its own CECL work.
   */
  async allowanceQuarters() {
    const found = await rows<{ code: string; amount: number; q: unknown }>(this.pool, "SELECT code, amount, quarter_end AS q FROM cr_value WHERE code IN ('AS0048','041B','025B','IS0011','IS0017','550','551','661A','997','010') ORDER BY quarter_end").catch(() => []);
    const ends = [...new Set(found.map((r) => day(r.q)))];
    return ends.flatMap((quarterEnd) => {
      const v = (c: string) => Number(found.find((r) => r.code === c && day(r.q) === quarterEnd)?.amount ?? 0);
      if (!v('AS0048')) return [];
      return [{ quarterEnd, allowance: v('AS0048'), delinquent60: v('041B'), loans: v('025B'), loanExpenseYtd: v('IS0011'), totalExpenseYtd: v('IS0017'), chargeOffsYtd: v('550'), recoveriesYtd: v('551'), netIncomeYtd: v('661A'), netWorth: v('997'), assets: v('010') }];
    });
  }

  /** DI's own lifetime-loss estimate from the loan book, under the CFO's scenario weights or others. */
  async allowanceEstimate(weights?: CeclWeights) {
    return new CeclService(this.pool).estimate(weights);
  }

  /** DI's split of the filed allowance by loan type, for the whole book or a viewer's branches. */
  async allowanceByType(scope: DqScope = {}) {
    return new ProfitabilityService(this.pool, 'credit_union').allowance(scope.purviewBranches ?? undefined);
  }

  /** This year's plan and the peer median for the net charge-off ratio, with where each comes from. */
  async lossBenchmarks() {
    const found = await rows<{ kind: string; value: number; source: string }>(this.pool, "SELECT kind, value, source FROM fin_benchmark WHERE metric = 'net_charge_off_ratio'").catch(() => []);
    const of = (kind: string) => {
      const b = found.find((x) => x.kind === kind);
      return b ? { value: Number(b.value), source: b.source } : null;
    };
    return { plan: of('plan'), peer: of('peer') };
  }

  /** The net charge-off ratio at each quarter filed, year to date and annualized, oldest first. */
  async lossTrend() {
    const filed = await rows<{ q: unknown }>(this.pool, "SELECT DISTINCT quarter_end AS q FROM cr_value WHERE code IN ('550','RIAD4635') ORDER BY quarter_end").catch(() => []);
    const out: { quarterEnd: string; netYtd: number; averageLoans: number; ratio: number }[] = [];
    for (const f of filed) {
      const l = await this.losses(day(f.q));
      if (l) out.push({ quarterEnd: l.quarterEnd, netYtd: l.netChargeOffs, averageLoans: l.averageLoans, ratio: l.ncoRatio });
    }
    return out;
  }

  /** Net charge-offs (charged off less recovered) by loan category between two days. */
  private async netByCategory(scope: DqScope, from: string, to: string) {
    const w = await this.where(scope, 'l');
    const co = await rows<{ c: string; amt: number }>(this.pool, `SELECT c.loan_category AS c, SUM(c.amount) AS amt FROM cdm_loan_chargeoff c JOIN cdm_loan l ON l.loan_id = c.loan_id WHERE c.charge_off_date BETWEEN ? AND ?${w.sql} GROUP BY c.loan_category`, [from, to]);
    const rec = await rows<{ c: string; amt: number }>(this.pool, `SELECT c.loan_category AS c, SUM(r.amount) AS amt FROM cdm_loan_recovery r JOIN cdm_loan_chargeoff c ON c.loan_id = r.loan_id JOIN cdm_loan l ON l.loan_id = c.loan_id WHERE r.recovery_date BETWEEN ? AND ?${w.sql} GROUP BY c.loan_category`, [from, to]);
    const net = new Map<string, number>();
    for (const x of co) net.set(x.c, Number(x.amt));
    for (const x of rec) net.set(x.c, (net.get(x.c) ?? 0) - Number(x.amt));
    return net;
  }

  /**
   * Each loan category's net losses against its own average balance (the quarter end and the year end
   * before), year to date and annualized, beside the same period a year earlier. A category's points are
   * its net losses against all loans, so they add up to the whole ratio and show what moved it.
   */
  async lossByCategory(scope: DqScope = {}) {
    const has = await rows<{ n: number }>(this.pool, 'SELECT COUNT(*) AS n FROM cdm_loan_chargeoff').catch(() => null);
    if (!has) return null;
    const [q] = await rows<{ q: unknown }>(this.pool, 'SELECT MAX(quarter_end) AS q FROM cr_value').catch(() => []);
    if (!q?.q) return null;
    const to = day(q.q);
    const w = await this.where(scope, 'h');
    const period = async (end: string) => {
      const year = Number(end.slice(0, 4));
      const bal = await rows<{ m: unknown; c: string; bal: number }>(this.pool, `SELECT h.month_end AS m, h.loan_category AS c, SUM(h.balance) AS bal FROM hist_loan_month h WHERE h.month_end IN (?, ?)${w.sql} GROUP BY h.month_end, h.loan_category`, [`${year - 1}-12-31`, end]);
      if (!bal.some((b) => day(b.m) === end) || !bal.some((b) => day(b.m) !== end)) return null;
      const net = await this.netByCategory(scope, `${year}-01-01`, end);
      const annual = 12 / Number(end.slice(5, 7));
      const average = (category: string) => bal.filter((b) => b.c === category).reduce((s, b) => s + Number(b.bal), 0) / 2;
      const categories = [...new Set(bal.map((b) => b.c))];
      const total = categories.reduce((s, c) => s + average(c), 0);
      const netTotal = [...net.values()].reduce((s, v) => s + v, 0);
      return {
        end,
        net: netTotal,
        average: total,
        ratio: total ? ((netTotal * annual) / total) * 100 : 0,
        by: new Map(categories.map((c) => {
          const n = net.get(c) ?? 0;
          const a = average(c);
          return [c, { net: n, average: a, ratio: a ? ((n * annual) / a) * 100 : 0, points: total ? ((n * annual) / total) * 100 : 0 }];
        })),
      };
    };
    const now = await period(to);
    if (!now) return null;
    const before = await period(`${Number(to.slice(0, 4)) - 1}${to.slice(4)}`);
    return {
      to,
      priorTo: before?.end ?? null,
      total: { net: now.net, average: now.average, ratio: now.ratio, priorRatio: before?.ratio ?? null, priorNet: before?.net ?? null, priorAverage: before?.average ?? null },
      categories: [...now.by.entries()]
        .map(([category, x]) => {
          const p = before?.by.get(category);
          return { category, ...x, priorNet: p?.net ?? null, priorRatio: p?.ratio ?? null, change: p ? x.points - p.points : null };
        })
        .sort((a, b) => b.net - a.net),
    };
  }

  /**
   * Each quarter's own net charge-offs against its average loans, annualized, from the loan detail. Year
   * to date figures restart every January, so set side by side they look like a trend that isn't there.
   */
  async lossQuarterly(scope: DqScope = {}) {
    const months = await this.lossMonthly(scope, 36);
    if (!months) return [];
    const w = await this.where(scope, 'h');
    const bal = await rows<{ m: unknown; bal: number }>(this.pool, `SELECT h.month_end AS m, SUM(h.balance) AS bal FROM hist_loan_month h WHERE MONTH(h.month_end) IN (3, 6, 9, 12)${w.sql} GROUP BY h.month_end ORDER BY h.month_end`);
    // The first quarter end only opens the second quarter's average.
    return bal.slice(1).map((b, i) => {
      const end = day(b.m);
      const start = day(bal[i]!.m);
      const net = months.filter((x) => x.month > start && x.month <= end).reduce((s, x) => s + x.net, 0);
      const average = (Number(b.bal) + Number(bal[i]!.bal)) / 2;
      return { quarterEnd: end, net, averageLoans: average, ratio: average ? ((net * 4) / average) * 100 : 0 };
    });
  }

  /** 60+ delinquency and net charge-offs month by month, side by side, over the loan history. */
  async lossMonthly(scope: DqScope = {}, n = 24) {
    const has = await rows<{ n: number }>(this.pool, 'SELECT COUNT(*) AS n FROM cdm_loan_chargeoff').catch(() => null);
    if (!has) return null;
    const w = await this.where(scope, 'h');
    const bal = (await rows<{ m: unknown; bal: number; d60: number }>(this.pool, `SELECT h.month_end AS m, SUM(h.balance) AS bal, SUM(h.delinquent_60_balance) AS d60 FROM hist_loan_month h WHERE 1 = 1${w.sql} GROUP BY h.month_end ORDER BY h.month_end DESC LIMIT ?`, [n])).reverse();
    const out: { month: string; label: string; ratio60: number; net: number; lossRatio: number }[] = [];
    for (const [i, b] of bal.entries()) {
      const end = day(b.m);
      const net = [...(await this.netByCategory(scope, `${end.slice(0, 7)}-01`, end)).values()].reduce((s, v) => s + v, 0);
      const average = (Number(b.bal) + Number((bal[i - 1] ?? b).bal)) / 2;
      out.push({ month: end, label: label(end), ratio60: Number(b.bal) ? (Number(b.d60) / Number(b.bal)) * 100 : 0, net, lossRatio: average ? ((net * 12) / average) * 100 : 0 });
    }
    return out;
  }

}
