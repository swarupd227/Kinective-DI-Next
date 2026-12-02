// What sits behind a credit union's net worth ratio: where deposits came from and whether they look like
// staying, where the money is parked and what it earns, which loans the losses came from, and the ledger
// lines for fee income and spending. Reads only; every figure comes from the core, the loan system or the
// general ledger.
import type { Pool } from '@dinext/tenant-db';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const n = (v: unknown) => Number(v ?? 0);

/** The deposit insurance limit, the usual line for a large depositor. */
export const LARGE_DEPOSITOR = 250_000;

/** The last day of the quarter `back` quarters before a quarter end. */
export function quarterEndBefore(end: string, back: number) {
  const months = Number(end.slice(0, 4)) * 12 + Number(end.slice(5, 7)) - back * 3;
  return new Date(Date.UTC(Math.floor((months - 1) / 12), ((months - 1) % 12) + 1, 0)).toISOString().slice(0, 10);
}
const dayAfter = (end: string) => new Date(Date.parse(`${end}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export interface LedgerLine {
  gl: string;
  name: string;
  /** This quarter and the one before. */
  now: number;
  was: number;
  /** The year to the quarter end, and its budget. */
  ytd: number;
  budget: number;
}

export interface Portfolio {
  name: string;
  balance: number;
  /** Charge-offs less recoveries this quarter and the one before. */
  lost: number;
  lostBefore: number;
  /** 60 days and more past due, as a share of the balance, at each quarter end. */
  late: number;
  lateBefore: number;
}

export class NetWorthDrillService {
  constructor(private readonly pool: Pool) {}

  /** Certificates opened in a quarter and still open at its end, with their average rate. */
  async newCertificates(from: string, to: string) {
    const [r] = await rows<Record<string, unknown>>(this.pool, "SELECT COUNT(*) AS n, SUM(balance) AS balance, SUM(balance * rate) / NULLIF(SUM(balance), 0) AS rate FROM cdm_deposit_account WHERE deposit_category = 'Certificates' AND open_date BETWEEN ? AND ? AND (close_date IS NULL OR close_date > ?)", [dayAfter(from), to, to]);
    return { count: n(r?.n), balance: n(r?.balance), ratePct: n(r?.rate) };
  }

  /** Of a quarter's new certificates, those under a rate special; and public-unit money. Null when not tracked. */
  async marked(from: string, to: string) {
    const special = await rows<Record<string, unknown>>(this.pool, 'SELECT p.promo AS promo, COUNT(*) AS n, SUM(d.balance) AS balance, SUM(d.balance * d.rate) / NULLIF(SUM(d.balance), 0) AS rate FROM cdm_deposit_promo p JOIN cdm_deposit_account d ON d.account_id = p.account_id WHERE d.open_date BETWEEN ? AND ? AND (d.close_date IS NULL OR d.close_date > ?) GROUP BY p.promo', [dayAfter(from), to, to]).catch(() => null);
    const units = await rows<Record<string, unknown>>(this.pool, 'SELECT COUNT(*) AS n, SUM(d.balance) AS balance FROM cdm_deposit_public_unit u JOIN cdm_deposit_account d ON d.account_id = u.account_id WHERE d.close_date IS NULL').catch(() => null);
    if (!special || !units) return null;
    return { specials: special.map((r) => ({ name: String(r.promo), count: n(r.n), balance: n(r.balance), ratePct: n(r.rate) })), publicUnits: { count: n(units[0]?.n), balance: n(units[0]?.balance) } };
  }

  /** Fee income by kind, quarter by quarter, oldest first. Empty when not split. */
  async feeKinds(to: string) {
    const found = await rows<{ q: string; kind: string; amount: unknown }>(this.pool, "SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q, kind, amount FROM fin_fee_detail WHERE quarter_end <= ? ORDER BY quarter_end", [to]).catch(() => []);
    return found.map((r) => ({ end: r.q, kind: r.kind, amount: n(r.amount) }));
  }

  /** The certificate book today: its balance and average rate. */
  async certificateBook() {
    const [r] = await rows<Record<string, unknown>>(this.pool, "SELECT SUM(balance) AS balance, SUM(balance * rate) / NULLIF(SUM(balance), 0) AS rate FROM cdm_deposit_account WHERE deposit_category = 'Certificates' AND close_date IS NULL");
    return { balance: n(r?.balance), ratePct: n(r?.rate) };
  }

  /** Certificates maturing in each of the four quarters after a quarter end. */
  async maturities(after: string) {
    const ends = [1, 2, 3, 4].map((k) => quarterEndBefore(after, -k));
    const found = await rows<Record<string, unknown>>(this.pool, "SELECT CASE WHEN maturity_date <= ? THEN 0 WHEN maturity_date <= ? THEN 1 WHEN maturity_date <= ? THEN 2 ELSE 3 END AS k, SUM(balance) AS balance FROM cdm_deposit_account WHERE deposit_category = 'Certificates' AND close_date IS NULL AND maturity_date > ? AND maturity_date <= ? GROUP BY k", [ends[0], ends[1], ends[2], after, ends[3]]);
    return ends.map((end, k) => ({ end, balance: n(found.find((r) => n(r.k) === k)?.balance) }));
  }

  /** Large depositors at a quarter end, what the same people held a quarter before, and the twenty largest. */
  async largeDepositors(from: string, to: string) {
    const people = await rows<Record<string, unknown>>(this.pool, 'SELECT a.party_id AS id, SUM(CASE WHEN h.month_end = ? THEN h.balance ELSE 0 END) AS was, SUM(CASE WHEN h.month_end = ? THEN h.balance ELSE 0 END) AS now FROM hist_deposit_account_month h JOIN cdm_deposit_account a ON a.account_id = h.account_id WHERE h.month_end IN (?, ?) GROUP BY a.party_id', [from, to, from, to]);
    const all = people.map((p) => ({ was: n(p.was), now: n(p.now) })).sort((a, b) => b.now - a.now);
    const sum = (list: { was: number; now: number }[], k: 'was' | 'now') => list.reduce((s, p) => s + p[k], 0);
    const large = all.filter((p) => p.now > LARGE_DEPOSITOR);
    const top = all.slice(0, 20);
    return { total: sum(all, 'now'), count: large.length, balance: sum(large, 'now'), was: sum(large, 'was'), top20: sum(top, 'now'), top20Was: sum(top, 'was'), largest: all[0]?.now ?? 0 };
  }

  /** Deposits at each quarter end on file up to one, oldest first. */
  async depositQuarters(to: string) {
    const found = await rows<{ end: string; balance: unknown }>(this.pool, "SELECT DATE_FORMAT(month_end, '%Y-%m-%d') AS end, SUM(balance) AS balance FROM hist_deposit_month WHERE MONTH(month_end) IN (3, 6, 9, 12) AND month_end <= ? GROUP BY month_end ORDER BY month_end", [to]);
    return found.map((r) => ({ end: r.end, balance: n(r.balance) }));
  }

  /** Ledger accounts for the quarter ending at `to`, the quarter before, and the year to date against budget. */
  async ledger(accounts: string[], to: string): Promise<LedgerLine[]> {
    const before = quarterEndBefore(to, 1);
    const earlier = quarterEndBefore(to, 2);
    const year = `${to.slice(0, 4)}-01-01`;
    const found = await rows<Record<string, unknown>>(this.pool, `SELECT g.gl_number AS gl, a.name AS name,
        SUM(CASE WHEN g.month_end > ? AND g.month_end <= ? THEN g.amount ELSE 0 END) AS now,
        SUM(CASE WHEN g.month_end > ? AND g.month_end <= ? THEN g.amount ELSE 0 END) AS was,
        SUM(CASE WHEN g.month_end >= ? AND g.month_end <= ? THEN g.amount ELSE 0 END) AS ytd
      FROM gl_balance_month g JOIN gl_account a ON a.company_id = g.company_id AND a.gl_number = g.gl_number
      WHERE g.company_id = 1 AND g.gl_number IN (?) GROUP BY g.gl_number, a.name`, [before, to, earlier, before, year, to, accounts]);
    const planned = await rows<Record<string, unknown>>(this.pool, 'SELECT gl_number AS gl, SUM(amount) AS budget FROM gl_budget WHERE month_end >= ? AND month_end <= ? AND gl_number IN (?) GROUP BY gl_number', [year, to, accounts]);
    return accounts.flatMap((gl) => {
      const r = found.find((x) => String(x.gl) === gl);
      return r ? [{ gl, name: String(r.name), now: n(r.now), was: n(r.was), ytd: n(r.ytd), budget: n(planned.find((x) => String(x.gl) === gl)?.budget) }] : [];
    });
  }

  /** Each loan portfolio, with indirect auto on its own: balance, net losses and late loans, two quarters. */
  async portfolios(from: string, to: string): Promise<Portfolio[]> {
    const earlier = quarterEndBefore(from, 1);
    const name = (r: Record<string, unknown>) => `${String(r.category)}${String(r.category) === 'Auto' ? (n(r.indirect) ? ', indirect' : ', direct') : ''}`;
    const [book, off, back] = await Promise.all([
      rows<Record<string, unknown>>(this.pool, "SELECT DATE_FORMAT(month_end, '%Y-%m-%d') AS end, loan_category AS category, is_indirect AS indirect, SUM(balance) AS balance, SUM(delinquent_60_balance) AS late FROM hist_loan_month WHERE month_end IN (?, ?) GROUP BY month_end, loan_category, is_indirect", [from, to]),
      rows<Record<string, unknown>>(this.pool, 'SELECT loan_category AS category, is_indirect AS indirect, SUM(CASE WHEN charge_off_date > ? THEN amount ELSE 0 END) AS now, SUM(CASE WHEN charge_off_date <= ? THEN amount ELSE 0 END) AS was FROM cdm_loan_chargeoff WHERE charge_off_date > ? AND charge_off_date <= ? GROUP BY loan_category, is_indirect', [from, from, earlier, to]),
      rows<Record<string, unknown>>(this.pool, 'SELECT c.loan_category AS category, c.is_indirect AS indirect, SUM(CASE WHEN r.recovery_date > ? THEN r.amount ELSE 0 END) AS now, SUM(CASE WHEN r.recovery_date <= ? THEN r.amount ELSE 0 END) AS was FROM cdm_loan_recovery r JOIN cdm_loan_chargeoff c ON c.loan_id = r.loan_id WHERE r.recovery_date > ? AND r.recovery_date <= ? GROUP BY c.loan_category, c.is_indirect', [from, from, earlier, to]),
    ]);
    const names = [...new Set([...book, ...off].map(name))];
    return names.map((p) => {
      const at = (end: string) => book.find((r) => r.end === end && name(r) === p);
      const share = (r: Record<string, unknown> | undefined) => (r && n(r.balance) ? (n(r.late) / n(r.balance)) * 100 : 0);
      const lost = (k: 'now' | 'was') => n(off.find((r) => name(r) === p)?.[k]) - n(back.find((r) => name(r) === p)?.[k]);
      return { name: p, balance: n(at(to)?.balance), lost: lost('now'), lostBefore: lost('was'), late: share(at(to)), lateBefore: share(at(from)) };
    }).sort((a, b) => b.lost - a.lost);
  }

  /** What was lent in one portfolio by the borrower's credit score, and a year's charge-offs in each band. */
  async lossesByScore(portfolio: string, to: string) {
    const [category, channel] = portfolio.split(', ');
    const band = (alias: string) => `CASE WHEN ${alias}.credit_score IS NULL THEN 'Not on file' WHEN ${alias}.credit_score < 620 THEN 'Under 620' WHEN ${alias}.credit_score < 680 THEN '620 to 679' WHEN ${alias}.credit_score < 740 THEN '680 to 739' ELSE '740 and over' END`;
    const lent = await rows<Record<string, unknown>>(this.pool, `SELECT ${band('l')} AS band, SUM(l.original_amount) AS lent FROM cdm_loan l WHERE l.loan_category = ? AND l.open_date <= ?${channel ? ' AND l.is_indirect = ?' : ''} GROUP BY band`, [category, to, ...(channel ? [channel === 'indirect' ? 1 : 0] : [])]);
    const found = await rows<Record<string, unknown>>(this.pool, `SELECT ${band('l')} AS band, COUNT(*) AS n, SUM(c.amount) AS amount FROM cdm_loan_chargeoff c JOIN cdm_loan l ON l.loan_id = c.loan_id WHERE c.loan_category = ? AND c.charge_off_date > ? AND c.charge_off_date <= ?${channel ? ' AND c.is_indirect = ?' : ''} GROUP BY band`, [category, quarterEndBefore(to, 4), to, ...(channel ? [channel === 'indirect' ? 1 : 0] : [])]);
    const order = ['Under 620', '620 to 679', '680 to 739', '740 and over', 'Not on file'];
    return order.flatMap((band) => {
      const r = found.find((x) => x.band === band);
      const l = lent.find((x) => x.band === band);
      return r || l ? [{ band, loans: n(r?.n), amount: n(r?.amount), lent: n(l?.lent) }] : [];
    });
  }

  /** New lending in the twelve months to a quarter end. */
  async newLending(to: string) {
    const [r] = await rows<{ amount: unknown }>(this.pool, 'SELECT SUM(new_loan_amount) AS amount FROM hist_loan_month WHERE month_end > ? AND month_end <= ?', [quarterEndBefore(to, 4), to]);
    return n(r?.amount);
  }
}
