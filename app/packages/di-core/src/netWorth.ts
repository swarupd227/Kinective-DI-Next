// A credit union's net worth ratio, taken apart and looked ahead: what moved it (earnings against
// asset growth), what earned the net worth and what grew the assets, where it is heading, and what each
// of a few standard moves would be worth. Every figure comes from the filed 5300s and the board's own
// plan; the projections and options are DI's estimates, and the board or ALCO decides.
import type { Pool } from '@dinext/tenant-db';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const round = (n: number, places = 0) => Math.round(n * 10 ** places) / 10 ** places;

/** NCUA's lines under prompt corrective action: well capitalized, and the complex credit union leverage ratio. */
export const NET_WORTH_FLOORS = { wellCapitalized: 7, cculr: 9 };
/** The size of each move the options are worked from. DI's assumptions, stated wherever they are used. */
export const OPTION_SIZES = { fewerLossesPct: 15, lessExpensePct: 2, slowerGrowthPoints: 1 };

/** What a quarter earned, from the year-to-date lines. Null for the first quarter on file unless it starts a year. */
export interface QuarterFlows {
  interestIncome: number;
  interestCost: number;
  netInterest: number;
  creditLoss: number;
  otherIncome: number;
  expense: number;
  netIncome: number;
  chargeOffs: number;
}

export interface CapitalQuarter {
  end: string;
  label: string;
  netWorth: number;
  assets: number;
  /** As filed on line 998, to two places. */
  ratio: number;
  loans: number;
  investments: number;
  cash: number;
  shares: number;
  borrowings: number;
  flows: QuarterFlows | null;
  /** False for a quarter from the history table, before the first 5300 on file. */
  filed?: boolean;
}

const FLOW_LINES: Record<Exclude<keyof QuarterFlows, 'chargeOffs'>, string> = { interestIncome: '115', interestCost: '350', netInterest: 'IS0010', creditLoss: 'IS0017', otherIncome: '117', expense: '671', netIncome: '661A' };
const CODES = ['997', '998', 'NW0010', '025B', 'AS0013', 'AS0009', '018', '860C', '550', '551', ...Object.values(FLOW_LINES)];
const label = (end: string) => `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${end.slice(0, 4)}`;

/** The label of the quarter `n` quarters after a quarter end. */
export function quarterAfter(end: string, n: number) {
  const months = Number(end.slice(0, 4)) * 12 + Number(end.slice(5, 7)) - 1 + n * 3;
  return `Q${Math.floor((months % 12) / 3) + 1} ${Math.floor(months / 12)}`;
}

/**
 * What moved the ratio between two quarters, in basis points. Net worth growth is measured against the
 * later assets; asset growth takes the rest, so the two always add to the change the ratios show.
 */
export function ratioBridge(before: Pick<CapitalQuarter, 'netWorth' | 'assets' | 'ratio'>, after: Pick<CapitalQuarter, 'netWorth' | 'assets' | 'ratio'>) {
  const change = round((after.ratio - before.ratio) * 100);
  const fromNetWorth = round(((after.netWorth - before.netWorth) / after.assets) * 10_000);
  return { change, fromNetWorth, fromAssets: change - fromNetWorth, netWorthGrowthPct: round((after.netWorth / before.netWorth - 1) * 100, 2), assetGrowthPct: round((after.assets / before.assets - 1) * 100, 2) };
}

/**
 * What moved the ratio over every quarter on file: the quarters' own parts added up, so a reader's
 * column totals agree with the sentence.
 */
export function periodBridge(q: Pick<CapitalQuarter, 'netWorth' | 'assets' | 'ratio'>[]) {
  const parts = q.slice(1).map((x, i) => ratioBridge(q[i]!, x));
  const total = (k: 'change' | 'fromNetWorth' | 'fromAssets') => parts.reduce((s, p) => s + p[k], 0);
  const ends = ratioBridge(q[0]!, q.at(-1)!);
  return { change: total('change'), fromNetWorth: total('fromNetWorth'), fromAssets: total('fromAssets'), netWorthGrowthPct: ends.netWorthGrowthPct, assetGrowthPct: ends.assetGrowthPct };
}

/** The return on assets and asset growth of the latest year on file: the pace a projection starts from. */
export function recentPace(q: CapitalQuarter[]) {
  const year = q.slice(-4).filter((x) => x.flows);
  const span = q.slice(-5);
  if (!year.length || span.length < 2) return null;
  const average = span.reduce((s, x) => s + x.assets, 0) / span.length;
  const roaPct = (year.reduce((s, x) => s + x.flows!.netIncome, 0) / year.length) * 4 / average * 100;
  const quarters = span.length - 1;
  const growthPct = ((span.at(-1)!.assets / span[0]!.assets) ** (4 / quarters) - 1) * 100;
  return { roaPct: round(roaPct, 2), growthPct: round(growthPct, 1), quarters };
}

export interface Projected {
  label: string;
  netWorth: number;
  assets: number;
  ratio: number;
}

/** A year's return and asset growth; `laterRoaPct` is the return after the first year, when it differs. */
export interface Pace {
  roaPct: number;
  growthPct: number;
  laterRoaPct?: number;
}

/** Net worth keeps what the assets earn; assets grow at the annual rate. Quarter by quarter. */
export function projectNetWorth(from: Pick<CapitalQuarter, 'end' | 'netWorth' | 'assets'>, pace: Pace, quarters = 4): Projected[] {
  const out: Projected[] = [];
  let netWorth = from.netWorth;
  let assets = from.assets;
  for (let n = 1; n <= quarters; n += 1) {
    const next = from.assets * (1 + pace.growthPct / 100) ** (n / 4);
    const roa = n > 4 ? (pace.laterRoaPct ?? pace.roaPct) : pace.roaPct;
    netWorth += (roa / 100 / 4) * ((assets + next) / 2);
    assets = next;
    out.push({ label: quarterAfter(from.end, n), netWorth, assets, ratio: round((netWorth / assets) * 100, 2) });
  }
  return out;
}

/** The annual asset growth at which the ratio ends a year where it started. */
export function holdingGrowthPct(from: Pick<CapitalQuarter, 'end' | 'netWorth' | 'assets'>, roaPct: number) {
  const now = from.netWorth / from.assets;
  let low = -50;
  let high = 100;
  for (let i = 0; i < 60; i += 1) {
    const mid = (low + high) / 2;
    const end = projectNetWorth(from, { roaPct, growthPct: mid }).at(-1)!;
    if (end.netWorth / end.assets > now) low = mid;
    else high = mid;
  }
  return round(low, 1);
}

/** The stress case DI runs unless asked for another: loan losses double and rates rise 200 bp. */
export const STRESS = { lossesUpPct: 100, ratesBp: 200 };

export interface Stress {
  /** How much higher credit loss expense runs than the last year's, in percent. */
  lossesUpPct: number;
  /** A parallel rate move, or 0 for none. */
  ratesBp: number;
}

/** What the rate model says a move does to net interest income, in each of the next two years. */
export interface RateShock {
  year1Pct: number;
  year2Pct: number;
}

/**
 * The recent pace with a stress on it: dearer losses, and net interest income as the rate model has it,
 * each taken out of the return on assets. Asset growth stays at the recent pace.
 */
export function stressPace(q: CapitalQuarter[], pace: Pace, stress: Stress, shock: RateShock | null) {
  const year = q.slice(-4).filter((x) => x.flows);
  const span = q.slice(-5);
  const average = span.reduce((s, x) => s + x.assets, 0) / span.length;
  const annual = (k: 'creditLoss' | 'netInterest') => (year.reduce((s, x) => s + x.flows![k], 0) / Math.max(1, year.length)) * 4;
  const losses = (annual('creditLoss') * stress.lossesUpPct) / 100;
  const margin = [shock?.year1Pct ?? 0, shock?.year2Pct ?? 0].map((pct) => (annual('netInterest') * pct) / 100);
  const [first, later] = margin.map((m) => round(pace.roaPct + ((m - losses) / average) * 100, 2)) as [number, number];
  return { roaPct: first, laterRoaPct: later, growthPct: pace.growthPct, losses, margin: margin as [number, number] };
}

/**
 * How much higher loan losses would have to run, with the same rate move, for the ratio to go under a
 * floor within the quarters projected. Null when it takes more than twenty times today's.
 */
export function lossesToCross(q: CapitalQuarter[], pace: Pace, stress: Stress, shock: RateShock | null, floorPct: number, quarters = 8) {
  const now = q.at(-1)!;
  const crosses = (lossesUpPct: number) => projectNetWorth(now, stressPace(q, pace, { ...stress, lossesUpPct }, shock), quarters).some((p) => p.ratio < floorPct);
  if (!crosses(2000)) return null;
  let low = 0;
  let high = 2000;
  while (high - low > 1) {
    const mid = (low + high) / 2;
    if (crosses(mid)) high = mid;
    else low = mid;
  }
  // Rounded up, so the figure given does cross.
  return Math.ceil(high);
}

/** How much total assets could grow, net worth unchanged, before the ratio fell below a floor. */
export const assetRoom = (from: Pick<CapitalQuarter, 'netWorth' | 'assets'>, floorPct: number) => from.netWorth / (floorPct / 100) - from.assets;

export type OptionKey = 'rates' | 'borrowings' | 'losses' | 'expense' | 'growth';

export interface CapitalOption {
  key: OptionKey;
  /** What would be done, as it reads after "Net worth: ". */
  name: string;
  /** The dollars it moves: income kept in a year, or assets no longer held. */
  dollars: number;
  unit: 'a year' | 'off the balance sheet';
  /** Change to the ratio a year ahead, in basis points. */
  bp: number;
  basis: string;
  cost: string;
}

/** The deposit rate cut the beta analysis puts first, when there is one. */
export interface RateCut {
  category: string;
  cutBp: number;
  niiGain: number;
  breakEvenPct: number;
}

const millions = (n: number) => `$${(n / 1e6).toFixed(1)}M`;

/** Standard moves, each measured against the year-ahead ratio at the recent pace; largest effect first. */
export function capitalOptions(q: CapitalQuarter[], rate: RateCut | null): CapitalOption[] {
  const now = q.at(-1);
  const pace = recentPace(q);
  if (!now || !pace) return [];
  const ahead = projectNetWorth(now, pace).at(-1)!;
  const base = ahead.netWorth / ahead.assets;
  const kept = (income: number) => round(((ahead.netWorth + income) / ahead.assets - base) * 10_000);
  const smaller = (assets: number) => round((ahead.netWorth / (ahead.assets - assets) - base) * 10_000);
  const year = q.slice(-4).filter((x) => x.flows);
  const annual = (k: 'chargeOffs' | 'expense') => (year.reduce((s, x) => s + x.flows![k], 0) / Math.max(1, year.length)) * 4;
  const losses = (annual('chargeOffs') * OPTION_SIZES.fewerLossesPct) / 100;
  const expense = (annual('expense') * OPTION_SIZES.lessExpensePct) / 100;
  const slower = (now.assets * OPTION_SIZES.slowerGrowthPoints) / 100;
  const out: CapitalOption[] = [];
  if (rate && rate.niiGain > 0) out.push({ key: 'rates', name: `lower ${rate.category.toLowerCase()} rates ${rate.cutBp} bp`, unit: 'a year', dollars: rate.niiGain, bp: kept(rate.niiGain), basis: `Our deposit beta says ${rate.category.toLowerCase()} pays above where it would now.`, cost: `Stops paying if more than ${rate.breakEvenPct}% of those balances leave.` });
  const repay = Math.min(now.borrowings, now.cash);
  if (repay > 0) out.push({ key: 'borrowings', name: 'repay borrowings from cash', unit: 'off the balance sheet', dollars: repay, bp: smaller(repay), basis: 'Fewer assets for the same net worth.', cost: `Uses ${millions(repay)} of ${millions(now.cash)} cash: check liquidity first.` });
  if (losses > 0) out.push({ key: 'losses', name: `cut loan losses ${OPTION_SIZES.fewerLossesPct}%`, unit: 'a year', dollars: losses, bp: kept(losses), basis: `${OPTION_SIZES.fewerLossesPct}% off the last year’s net charge-offs, by working late loans sooner.`, cost: 'Collections time; results take quarters.' });
  if (expense > 0) out.push({ key: 'expense', name: `trim operating expense ${OPTION_SIZES.lessExpensePct}%`, unit: 'a year', dollars: expense, bp: kept(expense), basis: `${OPTION_SIZES.lessExpensePct}% off the last year’s operating expense.`, cost: 'Means choosing what to stop doing.' });
  out.push({ key: 'growth', name: `slow asset growth ${OPTION_SIZES.slowerGrowthPoints} point`, unit: 'off the balance sheet', dollars: slower, bp: smaller(slower), basis: 'For example, ending a deposit rate special sooner.', cost: 'Leaves less funding for new loans.' });
  return out.sort((a, b) => b.bp - a.bp);
}

export class NetWorthService {
  constructor(private readonly pool: Pool) {}

  /** Whether at least two quarters of a 5300 are on file. */
  async loaded() {
    return rows<{ n: number }>(this.pool, "SELECT COUNT(*) AS n FROM cr_value WHERE code = '997'").then((r) => Number(r[0]?.n) > 1, () => false);
  }

  /** Quarters before the first 5300 on file, where history has been loaded. */
  private async earlier(): Promise<CapitalQuarter[]> {
    const found = await rows<Record<string, unknown>>(this.pool, "SELECT h.*, DATE_FORMAT(h.quarter_end, '%Y-%m-%d') AS q FROM fin_nw_history h ORDER BY h.quarter_end").catch(() => []);
    return found.map((r) => {
      const v = (k: string) => Number(r[k]);
      const end = String(r.q);
      return { end, label: label(end), netWorth: v('net_worth'), assets: v('assets'), ratio: v('ratio'), loans: v('loans'), investments: v('investments'), cash: v('cash'), shares: v('shares'), borrowings: v('borrowings'), filed: false, flows: { interestIncome: v('interest_income'), interestCost: v('interest_cost'), netInterest: v('net_interest'), creditLoss: v('credit_loss'), otherIncome: v('other_income'), expense: v('expense'), netIncome: v('net_income'), chargeOffs: v('charge_offs') } };
    });
  }

  /** Every quarter on file, oldest first: any history, then the 5300s. */
  async quarters(): Promise<CapitalQuarter[]> {
    const history = await this.earlier();
    // The date comes as text, so no time zone moves it.
    const found = await rows<{ q: string; code: string; amount: unknown }>(this.pool, "SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q, code, amount FROM cr_value WHERE code IN (?) ORDER BY quarter_end", [CODES]);
    const by = new Map<string, Map<string, number>>();
    for (const r of found) {
      if (!by.has(r.q)) by.set(r.q, new Map());
      if (r.amount !== null) by.get(r.q)!.set(r.code, Number(r.amount));
    }
    const ends = [...by.keys()];
    const filed = ends.flatMap((end, i): CapitalQuarter[] => {
      const v = by.get(end)!;
      const get = (code: string) => v.get(code) ?? 0;
      if (!v.has('997') || !v.has('NW0010') || !v.has('998')) return [];
      // Year to date starts again each January; a later quarter needs the one before it to be on file.
      const sameYear = i > 0 && ends[i - 1]!.slice(0, 4) === end.slice(0, 4);
      const before = sameYear ? by.get(ends[i - 1]!)! : null;
      const starts = end.slice(5, 7) === '03';
      const own = (code: string) => get(code) - (before?.get(code) ?? 0);
      let flows: QuarterFlows | null = before || starts ? { ...(Object.fromEntries(Object.entries(FLOW_LINES).map(([k, code]) => [k, own(code)])) as Omit<QuarterFlows, 'chargeOffs'>), chargeOffs: own('550') - own('551') } : null;
      // The first filing of a year's later quarter: its year to date less the history of that year.
      const sameYearBefore = history.filter((h) => h.end.slice(0, 4) === end.slice(0, 4) && h.end < end);
      if (!flows && i === 0 && sameYearBefore.length === Number(end.slice(5, 7)) / 3 - 1) {
        const less = (k: keyof QuarterFlows) => sameYearBefore.reduce((s, h) => s + h.flows![k], 0);
        flows = { ...(Object.fromEntries(Object.entries(FLOW_LINES).map(([k, code]) => [k, get(code) - less(k as keyof QuarterFlows)])) as Omit<QuarterFlows, 'chargeOffs'>), chargeOffs: get('550') - get('551') - less('chargeOffs') };
      }
      return [{ end, label: label(end), netWorth: get('997'), assets: get('NW0010'), ratio: get('998'), loans: get('025B'), investments: get('AS0013'), cash: get('AS0009'), shares: get('018'), borrowings: get('860C'), flows, filed: true }];
    });
    return [...history.filter((h) => !filed.length || h.end < filed[0]!.end), ...filed];
  }

  /** The peer median ratio quarter by quarter, oldest first, where loaded. */
  async peerHistory() {
    const found = await rows<{ q: string; ratio: unknown; source: string }>(this.pool, "SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q, net_worth_ratio AS ratio, source FROM fin_peer_quarter ORDER BY quarter_end").catch(() => []);
    return found.map((r) => ({ end: r.q, label: label(r.q), ratio: Number(r.ratio), source: r.source }));
  }

  /** Items marked as not recurring, with their effect on net income, oldest first. Null when none are tracked. */
  async oneTimes() {
    const found = await rows<{ q: string; item: string; line: string; effect: unknown }>(this.pool, "SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q, item, line, effect FROM fin_one_time ORDER BY quarter_end").catch(() => null);
    return found ? found.map((r) => ({ end: r.q, label: label(r.q), item: r.item, line: r.line, effect: Number(r.effect) })) : null;
  }

  /** Whether the credit union is low-income designated, as its profile says; null when it doesn't. */
  async lowIncomeDesignated(): Promise<boolean | null> {
    const found = await rows<{ value: string }>(this.pool, "SELECT value FROM fin_cu_profile WHERE setting = 'low_income_designation'").catch(() => []);
    const v = found[0]?.value.trim().toLowerCase();
    return v === 'yes' ? true : v === 'no' ? false : null;
  }

  /** The board's own floor for the ratio, when one has been recorded. */
  async boardFloor(): Promise<{ value: number; note: string | null; by: string | null } | null> {
    const found = await rows<{ value: unknown; note: string | null; by: string | null }>(this.pool, "SELECT value, note, updated_by AS `by` FROM fin_capital_plan WHERE setting = 'nw_board_floor'").catch(() => []);
    return found[0] ? { value: Number(found[0].value), note: found[0].note, by: found[0].by } : null;
  }

  async setBoardFloor(value: number, meta: { approvalId: string; by: string }) {
    await this.pool.query("INSERT INTO fin_capital_plan (setting, value, note, updated_by, approval_id) VALUES ('nw_board_floor', ?, ?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), note = VALUES(note), updated_by = VALUES(updated_by), approval_id = VALUES(approval_id)", [value, 'Board net worth floor, recorded in DI', meta.by, meta.approvalId]);
  }

  /** Whether the latest 5300 says the leverage ratio framework (CCULR) is elected; null when it doesn't say. */
  async cculrElected(): Promise<boolean | null> {
    const found = await rows<{ answer: string | null }>(this.pool, "SELECT text_value AS answer FROM cr_value WHERE code = 'LR0001' ORDER BY quarter_end DESC LIMIT 1").catch(() => []);
    const answer = found[0]?.answer?.trim().toLowerCase();
    return answer === 'yes' ? true : answer === 'no' ? false : null;
  }

  /** The board's plan and the peer median for the ratio, where loaded. */
  async benchmarks() {
    const found = await rows<{ kind: string; value: unknown; source: string }>(this.pool, "SELECT kind, value, source FROM fin_benchmark WHERE metric = 'net_worth_ratio'").catch(() => []);
    const of = (kind: string) => {
      const b = found.find((x) => x.kind === kind);
      return b ? { value: Number(b.value), source: b.source } : null;
    };
    return { plan: of('plan'), peer: of('peer') };
  }

  /** Shares at two month ends, by product and by branch: what grew the funding. */
  async shareGrowth(from: string, to: string) {
    const by = async (column: string, join: string) =>
      (await rows<{ name: string; was: unknown; now: unknown }>(this.pool, `SELECT ${column} AS name, SUM(CASE WHEN h.month_end = ? THEN h.balance ELSE 0 END) AS was, SUM(CASE WHEN h.month_end = ? THEN h.balance ELSE 0 END) AS now FROM hist_deposit_month h ${join} WHERE h.month_end IN (?, ?) GROUP BY ${column}`, [from, to, from, to]).catch(() => []))
        .map((r) => ({ name: r.name, was: Number(r.was), now: Number(r.now) }))
        .filter((r) => r.was || r.now)
        .sort((a, b) => b.now - b.was - (a.now - a.was));
    return { products: await by('h.deposit_category', ''), branches: await by('l.name', 'JOIN cdm_location l ON l.int_id = h.branch_id') };
  }

  /** What has been put in hand about net worth through DI, newest first. */
  async actions() {
    const found = await rows<{ title: string; owner_name: string; due: unknown; status: string; created_by: string }>(this.pool, "SELECT title, owner_name, DATE_FORMAT(due, '%Y-%m-%d') AS due, status, created_by FROM tsk_task WHERE title LIKE 'Net worth:%' ORDER BY task_id DESC LIMIT 20").catch(() => []);
    return found.map((t) => ({ title: t.title, owner: t.owner_name, due: (t.due as string | null) ?? null, status: t.status, by: t.created_by }));
  }
}
