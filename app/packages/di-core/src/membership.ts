// Membership growth and member penetration: who joined, who left and why, net growth and the annual
// attrition rate over time and by branch; and how deep relationships are, as the share of members with
// checking, a loan, direct deposit and active digital banking, and products per member, by branch and age
// band. From the month-end member history and the closed-membership extract, under the viewer's purview.
import type { Pool } from '@dinext/tenant-db';
import { outreachSuppression } from './suppression.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const day = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
const label = (end: string) => new Date(`${end}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const pct = (n: number, d: number) => (d ? (n / d) * 100 : 0);

export const MEMBER_AGE_BANDS = ['18–24', '25–34', '35–49', '50–64', '65+'] as const;
/** Typical ranges for a credit union, used to say whether a figure is ordinary. */
export const MEMBERSHIP_BENCHMARKS = { attritionPct: [5, 8] as [number, number], netGrowthPct: [1, 3] as [number, number] };

export interface MembershipScope {
  purviewBranches?: string[];
}

interface Depth {
  members: number;
  checking: number;
  loan: number;
  directDeposit: number;
  digital: number;
  productsPerMember: number;
}

const depth = (r: { m: number; c: number; l: number; dd: number; dg: number; p: number }): Depth => {
  const m = Number(r.m);
  return { members: m, checking: pct(Number(r.c), m), loan: pct(Number(r.l), m), directDeposit: pct(Number(r.dd), m), digital: pct(Number(r.dg), m), productsPerMember: m ? Number(r.p) / m : 0 };
};
const DEPTH_SQL = 'SUM(member_count) AS m, SUM(with_checking) AS c, SUM(with_loan) AS l, SUM(with_direct_deposit) AS dd, SUM(digital_active) AS dg, SUM(product_count) AS p';

export class MembershipService {
  constructor(private readonly pool: Pool) {}

  private async where(scope: MembershipScope, alias: string) {
    if (!scope.purviewBranches) return '';
    const found = await rows<{ int_id: number }>(this.pool, 'SELECT int_id FROM cdm_location WHERE name IN (?)', [scope.purviewBranches.length ? scope.purviewBranches : ['']]);
    return ` AND ${alias}.branch_id IN (${found.length ? found.map((r) => r.int_id).join(',') : '0'})`;
  }

  /** Joins, exits and members at each month-end, and the year's net growth and attrition. */
  async growth(scope: MembershipScope = {}) {
    const w = await this.where(scope, 'h');
    const data = await rows<{ m: unknown; members: number; joined: number; left: number }>(this.pool, `SELECT h.month_end AS m, SUM(h.member_count) AS members, SUM(h.new_member_count) AS joined, SUM(h.closed_member_count) AS \`left\` FROM hist_party_month h WHERE 1 = 1${w} GROUP BY h.month_end ORDER BY h.month_end`);
    const months = data.map((r) => ({ month: day(r.m), label: label(day(r.m)), members: Number(r.members), joined: Number(r.joined), left: Number(r.left), net: Number(r.joined) - Number(r.left) }));
    const year = months.slice(-12);
    const latest = months.at(-1)!;
    const yearAgo = months.at(-13) ?? months[0]!;
    const avg = year.reduce((s, m) => s + m.members, 0) / Math.max(1, year.length);
    const joined = year.reduce((s, m) => s + m.joined, 0);
    const left = year.reduce((s, m) => s + m.left, 0);
    // The prior twelve months, for whether growth is speeding up or slowing.
    const before = months.slice(-24, -12);
    const priorNet = before.length >= 6 ? (before.reduce((s, m) => s + m.net, 0) * 12) / before.length : null;
    return {
      months,
      latest,
      members: latest.members,
      joined,
      left,
      net: joined - left,
      netGrowthPct: pct(latest.members - yearAgo.members, yearAgo.members),
      attritionPct: pct(left, avg),
      grossAddPct: pct(joined, avg),
      priorNet,
      fromLabel: yearAgo.label,
    };
  }

  /** Net growth and attrition by branch over the last twelve months. */
  async branches(scope: MembershipScope = {}) {
    const w = await this.where(scope, 'h');
    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    const end = day(last!.m);
    const data = await rows<{ branch: string; joined: number; left: number; avg: number; now_n: number; then_n: number }>(
      this.pool,
      `SELECT b.name AS branch, SUM(h.new_member_count) AS joined, SUM(h.closed_member_count) AS \`left\`, AVG(h.member_count) AS avg,
         SUM(CASE WHEN h.month_end = ? THEN h.member_count ELSE 0 END) AS now_n,
         (SELECT SUM(x.member_count) FROM hist_party_month x WHERE x.branch_id = h.branch_id AND x.month_end = DATE_SUB(?, INTERVAL 12 MONTH)) AS then_n
       FROM hist_party_month h JOIN cdm_location b ON b.int_id = h.branch_id
       WHERE h.month_end > LAST_DAY(DATE_SUB(?, INTERVAL 12 MONTH))${w}
       GROUP BY b.name, h.branch_id ORDER BY b.int_id`,
      [end, end, end],
    );
    return data.map((r) => ({ branch: r.branch, members: Number(r.now_n), joined: Number(r.joined), left: Number(r.left), net: Number(r.joined) - Number(r.left), netGrowthPct: pct(Number(r.now_n) - Number(r.then_n ?? r.now_n), Number(r.then_n ?? r.now_n)), attritionPct: pct(Number(r.left), Number(r.avg)) }));
  }

  /** Why members left over the last twelve months, and how long they had been members. */
  async exits(scope: MembershipScope = {}) {
    const w = await this.where(scope, 'x');
    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    const end = day(last!.m);
    const data = await rows<{ reason: string; n: number; firstYear: number }>(
      this.pool,
      `SELECT x.reason, COUNT(*) AS n, SUM(DATEDIFF(x.close_date, x.join_date) < 366) AS firstYear FROM cdm_membership_exit x
       WHERE x.close_date > LAST_DAY(DATE_SUB(?, INTERVAL 12 MONTH)) AND x.close_date <= ?${w} GROUP BY x.reason ORDER BY n DESC`,
      [end, end],
    );
    const total = data.reduce((s, r) => s + Number(r.n), 0);
    const firstYear = data.reduce((s, r) => s + Number(r.firstYear), 0);
    return { total, firstYearPct: pct(firstYear, total), reasons: data.map((r) => ({ reason: r.reason, count: Number(r.n), pct: pct(Number(r.n), total) })) };
  }

  /**
   * The members of an age band at one branch with no open loan: how many, how many can be contacted, and
   * those with the most on deposit. Null when the band or the branch isn't one the viewer has.
   */
  async withoutLoan(band: string, branch: string, scope: MembershipScope = {}, limit = 25) {
    if (!(MEMBER_AGE_BANDS as readonly string[]).includes(band) || (scope.purviewBranches && !scope.purviewBranches.includes(branch))) return null;
    const [low, high] = band.endsWith('+') ? [parseInt(band, 10), 150] : band.split('–').map(Number);
    const age = 'TIMESTAMPDIFF(YEAR, p.birth_date, (SELECT MAX(month_end) FROM hist_member_month))';
    const found = await rows<{ party_id: number; name: string; age: number; joined: unknown; balance: unknown; accounts: unknown }>(
      this.pool,
      `SELECT p.party_id, CONCAT(p.first_name, ' ', p.last_name) AS name, ${age} AS age, p.join_date AS joined, COALESCE(d.balance, 0) AS balance, COALESCE(d.accounts, 0) AS accounts
       FROM cdm_party p JOIN cdm_location b ON b.int_id = p.primary_branch_id
       LEFT JOIN (SELECT party_id, SUM(balance) AS balance, COUNT(*) AS accounts FROM cdm_deposit_account WHERE close_date IS NULL GROUP BY party_id) d ON d.party_id = p.party_id
       WHERE p.is_member = 1 AND b.name = ? AND ${age} BETWEEN ? AND ?
         AND NOT EXISTS (SELECT 1 FROM cdm_loan l WHERE l.party_id = p.party_id AND l.close_date IS NULL)
       ORDER BY balance DESC, p.party_id`,
      [branch, low, high],
    );
    const suppressed = await outreachSuppression(this.pool);
    const living = found.filter((m) => suppressed(m.party_id) !== 'deceased');
    const reachable = living.filter((m) => !suppressed(m.party_id));
    return {
      total: living.length,
      reachable: reachable.length,
      members: reachable.slice(0, limit).map((m) => ({ partyId: m.party_id, name: m.name, age: Number(m.age), since: day(m.joined).slice(0, 4), accounts: Number(m.accounts), balance: Number(m.balance) })),
    };
  }

  /** Relationship depth at the latest month-end: overall, by branch and by age band, with a year earlier. */
  async penetration(scope: MembershipScope = {}, band?: string) {
    const w = (await this.where(scope, 'h')) + (band && (MEMBER_AGE_BANDS as readonly string[]).includes(band) ? ` AND h.age_band = '${band}'` : '');
    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_member_month');
    const end = day(last!.m);
    type Row = { m: number; c: number; l: number; dd: number; dg: number; p: number };
    const [now] = await rows<Row>(this.pool, `SELECT ${DEPTH_SQL} FROM hist_member_month h WHERE h.month_end = ?${w}`, [end]);
    const [then] = await rows<Row>(this.pool, `SELECT ${DEPTH_SQL} FROM hist_member_month h WHERE h.month_end = LAST_DAY(DATE_SUB(?, INTERVAL 12 MONTH))${w}`, [end]);
    const byBranch = await rows<Row & { branch: string }>(this.pool, `SELECT b.name AS branch, ${DEPTH_SQL} FROM hist_member_month h JOIN cdm_location b ON b.int_id = h.branch_id WHERE h.month_end = ?${w} GROUP BY b.name, b.int_id ORDER BY b.int_id`, [end]);
    const byAge = await rows<Row & { band: string }>(this.pool, `SELECT h.age_band AS band, ${DEPTH_SQL} FROM hist_member_month h WHERE h.month_end = ?${w} GROUP BY h.age_band`, [end]);
    const trend = await rows<Row & { me: unknown }>(this.pool, `SELECT h.month_end AS me, ${DEPTH_SQL} FROM hist_member_month h WHERE 1 = 1${w} GROUP BY h.month_end ORDER BY h.month_end`);
    return {
      month: end,
      label: label(end),
      now: depth(now!),
      yearAgo: then && Number(then.m) ? depth(then) : null,
      branches: byBranch.map((r) => ({ branch: r.branch, ...depth(r) })),
      ages: MEMBER_AGE_BANDS.map((band) => byAge.find((r) => r.band === band)).filter((r): r is Row & { band: string } => !!r).map((r) => ({ band: r.band, ...depth(r) })),
      trend: trend.map((r) => ({ month: day(r.me), label: label(day(r.me)), ...depth(r) })),
    };
  }

  /** Who left for one reason over the last twelve months: where, and how long they had been members (former members are no longer on the member list, so there are no names). */
  async exitDetail(reason: string, scope: MembershipScope = {}) {
    const w = await this.where(scope, 'x');
    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    const end = day(last!.m);
    const from = `x.close_date > LAST_DAY(DATE_SUB(?, INTERVAL 12 MONTH)) AND x.close_date <= ? AND LOWER(x.reason) = LOWER(?)${w}`;
    const [known] = await rows<{ reason: string }>(this.pool, `SELECT x.reason FROM cdm_membership_exit x WHERE ${from} LIMIT 1`, [end, end, reason]);
    if (!known) return null;
    const byBranch = await rows<{ branch: string; n: number; firstYear: number }>(this.pool, `SELECT b.name AS branch, COUNT(*) AS n, SUM(DATEDIFF(x.close_date, x.join_date) < 366) AS firstYear FROM cdm_membership_exit x JOIN cdm_location b ON b.int_id = x.branch_id WHERE ${from} GROUP BY b.name, b.int_id ORDER BY n DESC`, [end, end, reason]);
    const tenure = await rows<{ band: string; n: number }>(this.pool, `SELECT CASE WHEN DATEDIFF(x.close_date, x.join_date) < 366 THEN 'Under a year' WHEN DATEDIFF(x.close_date, x.join_date) < 1096 THEN '1 to 3 years' WHEN DATEDIFF(x.close_date, x.join_date) < 3653 THEN '3 to 10 years' ELSE 'Over 10 years' END AS band, COUNT(*) AS n FROM cdm_membership_exit x WHERE ${from} GROUP BY band`, [end, end, reason]);
    const total = byBranch.reduce((s, r) => s + Number(r.n), 0);
    const firstYear = byBranch.reduce((s, r) => s + Number(r.firstYear), 0);
    return {
      reason: known.reason,
      total,
      firstYearPct: pct(firstYear, total),
      byBranch: byBranch.map((r) => ({ branch: r.branch, count: Number(r.n), pct: pct(Number(r.n), total), firstYearPct: pct(Number(r.firstYear), Number(r.n)) })),
      tenure: ['Under a year', '1 to 3 years', '3 to 10 years', 'Over 10 years'].map((band) => ({ band, count: Number(tenure.find((t) => t.band === band)?.n ?? 0), pct: pct(Number(tenure.find((t) => t.band === band)?.n ?? 0), total) })),
    };
  }

  /** One month's joins and exits by branch, and why members left that month. */
  async monthDetail(monthEnd: string, scope: MembershipScope = {}) {
    const w = await this.where(scope, 'h');
    const wx = await this.where(scope, 'x');
    const byBranch = await rows<{ branch: string; members: number; joined: number; left: number }>(this.pool, `SELECT b.name AS branch, SUM(h.member_count) AS members, SUM(h.new_member_count) AS joined, SUM(h.closed_member_count) AS \`left\` FROM hist_party_month h JOIN cdm_location b ON b.int_id = h.branch_id WHERE h.month_end = ?${w} GROUP BY b.name, b.int_id ORDER BY b.int_id`, [monthEnd]);
    if (!byBranch.length) return null;
    const reasons = await rows<{ reason: string; n: number }>(this.pool, `SELECT x.reason, COUNT(*) AS n FROM cdm_membership_exit x WHERE x.close_date > LAST_DAY(DATE_SUB(?, INTERVAL 1 MONTH)) AND x.close_date <= ?${wx} GROUP BY x.reason ORDER BY n DESC`, [monthEnd, monthEnd]);
    const left = reasons.reduce((s, r) => s + Number(r.n), 0);
    return {
      label: label(monthEnd),
      branches: byBranch.map((r) => ({ branch: r.branch, members: Number(r.members), joined: Number(r.joined), left: Number(r.left), net: Number(r.joined) - Number(r.left) })),
      reasons: reasons.map((r) => ({ reason: r.reason, count: Number(r.n), pct: pct(Number(r.n), left) })),
    };
  }

  /** Members who joined in the last year: how many already left, and how deep their relationships are. */
  async newMembers(scope: MembershipScope = {}) {
    const w = await this.where(scope, 'p');
    const wx = await this.where(scope, 'x');
    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    const end = day(last!.m);
    const [stay] = await rows<{ n: number; checking: number; loan: number; products: number }>(
      this.pool,
      `SELECT COUNT(*) AS n,
         SUM(EXISTS (SELECT 1 FROM cdm_deposit_account d WHERE d.party_id = p.party_id AND d.deposit_category = 'Checking' AND d.close_date IS NULL)) AS checking,
         SUM(EXISTS (SELECT 1 FROM cdm_loan l WHERE l.party_id = p.party_id AND l.close_date IS NULL AND l.charge_off_date IS NULL)) AS loan,
         SUM((SELECT COUNT(DISTINCT d.deposit_category) FROM cdm_deposit_account d WHERE d.party_id = p.party_id AND d.close_date IS NULL) + (SELECT COUNT(DISTINCT l.loan_category) FROM cdm_loan l WHERE l.party_id = p.party_id AND l.close_date IS NULL AND l.charge_off_date IS NULL)) AS products
       FROM cdm_party p WHERE p.is_member = 1 AND p.join_date > DATE_SUB(?, INTERVAL 12 MONTH) AND p.join_date <= ?${w.replace('.branch_id', '.primary_branch_id')}`,
      [end, end],
    );
    const [gone] = await rows<{ n: number }>(this.pool, `SELECT COUNT(*) AS n FROM cdm_membership_exit x WHERE x.join_date > DATE_SUB(?, INTERVAL 12 MONTH) AND x.close_date <= ?${wx}`, [end, end]);
    const n = Number(stay!.n);
    const left = Number(gone!.n);
    return { joined: n + left, stayed: n, left, leftPct: pct(left, n + left), checking: pct(Number(stay!.checking), n), loan: pct(Number(stay!.loan), n), productsPerMember: n ? Number(stay!.products) / n : 0 };
  }

  /** The nightly build's date, "today" for surveys and cards; the last month-end when there is no build. */
  private async asOf() {
    const [b] = await rows<{ d: unknown }>(this.pool, "SELECT MAX(as_of_date) AS d FROM meta_build WHERE state = 'completed'").catch(() => [] as { d: unknown }[]);
    if (b?.d) return day(b.d);
    const [m] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    return day(m!.m);
  }

  /**
   * Who the members are by age: the share under 35 now, a year ago and three years ago, and the share of
   * members who joined in the last twelve months (against the twelve before) who were under 35 on the day
   * they joined, counting those who have since left.
   */
  async ageMix(scope: MembershipScope = {}) {
    const wh = await this.where(scope, 'h');
    const wp = (await this.where(scope, 'p')).replace('.branch_id', '.primary_branch_id');
    const wx = await this.where(scope, 'x');
    const data = await rows<{ me: unknown; band: string; n: number }>(this.pool, `SELECT h.month_end AS me, h.age_band AS band, SUM(h.member_count) AS n FROM hist_member_month h WHERE 1 = 1${wh} GROUP BY h.month_end, h.age_band`);
    const byMonth = new Map<string, Map<string, number>>();
    for (const r of data) {
      const m = day(r.me);
      if (!byMonth.has(m)) byMonth.set(m, new Map());
      byMonth.get(m)!.set(r.band, Number(r.n));
    }
    const ends = [...byMonth.keys()].sort();
    const latest = ends.at(-1) ?? null;
    const at = (end: string | null) => {
      const m = end ? byMonth.get(end) : undefined;
      if (!end || !m) return null;
      const total = [...m.values()].reduce((s, v) => s + v, 0);
      const young = YOUNG_BANDS.reduce((s, b) => s + (m.get(b) ?? 0), 0);
      return { end, total, youngPct: pct(young, total), bands: MEMBER_AGE_BANDS.map((band) => ({ band, members: m.get(band) ?? 0, pct: pct(m.get(band) ?? 0, total) })) };
    };
    const now = at(latest);
    const yearAgo = latest ? at(monthEndBack(latest, 12)) : null;
    const threeYearsAgo = latest ? at(monthEndBack(latest, 36)) : null;

    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    const end = day(last!.m);
    const band = (age: string) => `CASE WHEN ${age} < 25 THEN '18–24' WHEN ${age} < 35 THEN '25–34' WHEN ${age} < 50 THEN '35–49' WHEN ${age} < 65 THEN '50–64' ELSE '65+' END`;
    type J = { band: string; cur: number; n: number };
    const stayed = await rows<J>(this.pool, `SELECT ${band('TIMESTAMPDIFF(YEAR, p.birth_date, p.join_date)')} AS band, (p.join_date > DATE_SUB(?, INTERVAL 12 MONTH)) AS cur, COUNT(*) AS n FROM cdm_party p WHERE p.is_member = 1 AND p.join_date > DATE_SUB(?, INTERVAL 24 MONTH) AND p.join_date <= ?${wp} GROUP BY band, cur`, [end, end, end]);
    const gone = await rows<J>(this.pool, `SELECT ${band('TIMESTAMPDIFF(YEAR, x.birth_date, x.join_date)')} AS band, (x.join_date > DATE_SUB(?, INTERVAL 12 MONTH)) AS cur, COUNT(*) AS n FROM cdm_membership_exit x WHERE x.join_date > DATE_SUB(?, INTERVAL 24 MONTH) AND x.join_date <= ?${wx} GROUP BY band, cur`, [end, end, end]);
    const joiners = (cur: 0 | 1) => {
      const count = (b: string) => [...stayed, ...gone].filter((r) => r.band === b && Number(r.cur) === cur).reduce((s, r) => s + Number(r.n), 0);
      const bands = MEMBER_AGE_BANDS.map((b) => ({ band: b as string, count: count(b) }));
      const total = bands.reduce((s, r) => s + r.count, 0);
      return { total, youngPct: pct(YOUNG_BANDS.reduce((s, b) => s + count(b), 0), total), bands: bands.map((r) => ({ ...r, pct: pct(r.count, total) })) };
    };
    return { label: latest ? label(latest) : '', now, yearAgo, threeYearsAgo, joined: joiners(1), joinedBefore: joiners(0) };
  }

  /**
   * How many members use us as their main bank: pay arrives by direct deposit and they hold an activated
   * debit card. Today's records, overall, for members who joined in the last year, by branch and by age band.
   * Null where the digital-usage or card tables aren't loaded.
   */
  async primary(scope: MembershipScope = {}) {
    const wp = (await this.where(scope, 'p')).replace('.branch_id', '.primary_branch_id');
    // Counted on the same month-end as the rest of the membership answers, so the totals agree.
    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    const asOf = day(last!.m);
    const dd = "u.direct_deposit_status = 'active'";
    const card = "EXISTS (SELECT 1 FROM cdm_card c WHERE c.party_id = p.party_id AND c.kind = 'Debit' AND c.status = 'Active' AND c.closed IS NULL)";
    const agg = `COUNT(*) AS m, SUM(${dd}) AS dd, SUM(${card}) AS card, SUM(${dd} AND ${card}) AS pfi`;
    const from = 'FROM cdm_party p JOIN cdm_digital_usage u ON u.party_id = p.party_id JOIN cdm_location l ON l.int_id = p.primary_branch_id WHERE p.is_member = 1 AND p.join_date <= ?';
    type R = { m: number; dd: number; card: number; pfi: number };
    const shape = (r: R | undefined) => {
      const m = Number(r?.m ?? 0);
      return { members: m, directDeposit: pct(Number(r?.dd ?? 0), m), card: pct(Number(r?.card ?? 0), m), pfi: pct(Number(r?.pfi ?? 0), m), pfiCount: Number(r?.pfi ?? 0) };
    };
    try {
      const [all] = await rows<R>(this.pool, `SELECT ${agg} ${from}${wp}`, [asOf]);
      if (!Number(all?.m)) return null;
      const [fresh] = await rows<R>(this.pool, `SELECT ${agg} ${from} AND p.join_date > DATE_SUB(?, INTERVAL 12 MONTH)${wp}`, [asOf, asOf]);
      const branches = await rows<R & { b: string }>(this.pool, `SELECT l.name AS b, ${agg} ${from}${wp} GROUP BY l.name, l.int_id ORDER BY l.int_id`, [asOf]);
      const age = 'TIMESTAMPDIFF(YEAR, p.birth_date, ?)';
      const ages = await rows<R & { band: string }>(this.pool, `SELECT CASE WHEN ${age} < 25 THEN '18–24' WHEN ${age} < 35 THEN '25–34' WHEN ${age} < 50 THEN '35–49' WHEN ${age} < 65 THEN '50–64' ELSE '65+' END AS band, ${agg} ${from}${wp} GROUP BY band`, [asOf, asOf, asOf, asOf, asOf]);
      return {
        asOf,
        all: shape(all),
        newMembers: shape(fresh),
        branches: branches.map((r) => ({ branch: r.b, ...shape(r) })),
        ages: MEMBER_AGE_BANDS.map((b) => ages.find((r) => r.band === b)).filter((r): r is R & { band: string } => !!r).map((r) => ({ band: r.band, ...shape(r) })),
      };
    } catch {
      return null;
    }
  }

  /**
   * Net Promoter Score from the member surveys of the last twelve months (promoters 9 or 10, detractors 0 to
   * 6), by quarter, branch and kind of survey, with the latest detractor comments. Null with no surveys.
   */
  async nps(scope: MembershipScope = {}, limit = 10) {
    const wp = (await this.where(scope, 'p')).replace('.branch_id', '.primary_branch_id');
    const asOf = await this.asOf();
    const agg = 'SUM(s.score >= 9) AS pro, SUM(s.score <= 6) AS det, COUNT(*) AS k';
    const from = `FROM cdm_survey s JOIN cdm_party p ON p.party_id = s.party_id JOIN cdm_location l ON l.int_id = p.primary_branch_id WHERE s.survey_date > DATE_SUB(?, INTERVAL 12 MONTH) AND s.survey_date <= ?${wp}`;
    type R = { pro: number; det: number; k: number };
    const score = (r: R) => ({ nps: pct(Number(r.pro) - Number(r.det), Number(r.k)), promotersPct: pct(Number(r.pro), Number(r.k)), detractorsPct: pct(Number(r.det), Number(r.k)), responses: Number(r.k) });
    try {
      const [all] = await rows<R>(this.pool, `SELECT ${agg} ${from}`, [asOf, asOf]);
      if (!all || !Number(all.k)) return null;
      const byKind = await rows<R & { g: string }>(this.pool, `SELECT s.kind AS g, ${agg} ${from} GROUP BY s.kind ORDER BY k DESC`, [asOf, asOf]);
      const byBranch = await rows<R & { g: string }>(this.pool, `SELECT l.name AS g, ${agg} ${from} GROUP BY l.name, l.int_id ORDER BY l.int_id`, [asOf, asOf]);
      const byQuarter = await rows<R & { g: number }>(this.pool, `SELECT LEAST(3, FLOOR(DATEDIFF(?, s.survey_date) / 91)) AS g, ${agg} ${from} GROUP BY g`, [asOf, asOf, asOf]);
      const found = await rows<{ party_id: number; name: string; branch: string; kind: string; score: number; comment: string; d: unknown }>(
        this.pool,
        `SELECT s.party_id, CONCAT(p.first_name, ' ', p.last_name) AS name, l.name AS branch, s.kind, s.score, s.comment, s.survey_date AS d ${from} AND s.score <= 6 AND s.comment IS NOT NULL ORDER BY s.survey_date DESC, s.party_id LIMIT ${Math.max(1, Math.min(40, limit)) + 10}`,
        [asOf, asOf],
      );
      const suppressed = await outreachSuppression(this.pool);
      const quarters = ['Last 3 months', '3 to 6 months ago', '6 to 9 months ago', '9 to 12 months ago'];
      return {
        asOf,
        ...score(all),
        quarters: [0, 1, 2, 3].map((q) => byQuarter.find((r) => Number(r.g) === q)).map((r, q) => (r ? { label: quarters[q]!, ...score(r) } : null)).filter((r): r is NonNullable<typeof r> => !!r),
        branches: byBranch.map((r) => ({ branch: r.g, ...score(r) })),
        kinds: byKind.map((r) => ({ kind: r.g, ...score(r) })),
        detractors: found.filter((r) => suppressed(r.party_id) !== 'deceased').slice(0, limit).map((r) => ({ partyId: r.party_id, name: r.name, branch: r.branch, kind: r.kind, score: Number(r.score), comment: r.comment, date: day(r.d) })),
      };
    } catch {
      return null;
    }
  }

  /**
   * Where a member went. The core's closing record says why a membership closed, not where the money went,
   * so for the demo the destination is picked from the reason recorded, the same way every time for the same
   * member. Reasons with nowhere to go (a death, a closure for inactivity) have none.
   */
  static destinationOf(partyId: number, reason: string, age?: number): string | null {
    const options = DESTINATION_MIX[reason];
    if (!options) return reason === 'Deceased' || /^inactive/i.test(reason) ? null : 'Not known';
    // Younger members lean to fintechs and away from other credit unions, as the industry's own surveys find.
    const lean = age !== undefined && age < 35 ? (w: string) => (w === 'A fintech or neobank' ? 1.7 : w === 'Another credit union' ? 0.7 : 1) : () => 1;
    const weights = options.map(([where, weight]) => [where, weight * lean(where)] as const);
    const total = weights.reduce((s, [, w]) => s + w, 0);
    const roll = (((Math.imul(partyId, 2654435761) >>> 0) % 10_000) / 10_000) * total;
    let cum = 0;
    for (const [where, weight] of weights) {
      cum += weight;
      if (roll < cum) return where;
    }
    return weights.at(-1)![0];
  }

  /** Where members who left in the last twelve months went (see destinationOf), under 35 and 35 and over. */
  async destinations(scope: MembershipScope = {}) {
    const wx = await this.where(scope, 'x');
    const [last] = await rows<{ m: unknown }>(this.pool, 'SELECT MAX(month_end) AS m FROM hist_party_month');
    const end = day(last!.m);
    const data = await rows<{ party_id: number; reason: string; age: number }>(this.pool, `SELECT x.party_id, x.reason, TIMESTAMPDIFF(YEAR, x.birth_date, x.close_date) AS age FROM cdm_membership_exit x WHERE x.close_date > LAST_DAY(DATE_SUB(?, INTERVAL 12 MONTH)) AND x.close_date <= ?${wx}`, [end, end]);
    const tally = new Map<string, { young: number; older: number }>();
    let named = 0;
    for (const r of data) {
      const where = MembershipService.destinationOf(r.party_id, r.reason, Number(r.age));
      if (!where || where === 'Not known') continue;
      named += 1;
      const t = tally.get(where) ?? { young: 0, older: 0 };
      if (Number(r.age) < 35) t.young += 1;
      else t.older += 1;
      tally.set(where, t);
    }
    const youngTotal = [...tally.values()].reduce((s, t) => s + t.young, 0);
    const olderTotal = [...tally.values()].reduce((s, t) => s + t.older, 0);
    return {
      left: data.length,
      named,
      youngTotal,
      olderTotal,
      places: DESTINATIONS.map((where) => {
        const t = tally.get(where) ?? { young: 0, older: 0 };
        return { where, count: t.young + t.older, pct: pct(t.young + t.older, named), youngPct: pct(t.young, youngTotal), olderPct: pct(t.older, olderTotal) };
      }).sort((a, b) => b.count - a.count),
    };
  }
}

/** Under 35: the two youngest bands. */
const YOUNG_BANDS: readonly string[] = ['18–24', '25–34'];
/** The month-end `months` before a month-end. */
function monthEndBack(end: string, months: number) {
  const d = new Date(`${end}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months + 1, 0)).toISOString().slice(0, 10);
}
export const DESTINATIONS = ['A national bank', 'A fintech or neobank', 'A local or regional bank', 'Another credit union'] as const;
/** Weights (out of 100) for where members went, by the reason recorded at closing. */
const DESTINATION_MIX: Record<string, [string, number][]> = {
  'Moved to a bank or fintech': [['A national bank', 42], ['A fintech or neobank', 40], ['A local or regional bank', 18]],
  'Rates or fees': [['Another credit union', 34], ['A fintech or neobank', 28], ['A national bank', 22], ['A local or regional bank', 16]],
  'Service experience': [['Another credit union', 38], ['A national bank', 24], ['A local or regional bank', 24], ['A fintech or neobank', 14]],
  'Moved away': [['Another credit union', 30], ['A national bank', 36], ['A local or regional bank', 34]],
};
