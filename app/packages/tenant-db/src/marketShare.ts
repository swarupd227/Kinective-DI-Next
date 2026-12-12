// Deposit market share by county, from the FDIC's Summary of Deposits (every bank branch's deposits at
// June 30, nationwide) beside our own balances at the same date. An institution's markets are the counties
// its branches sit in (branch_market); any other county can be asked about by name.
import type { Pool } from './db.ts';

/** One bank's deposits in one county at one June 30. Deposits are dollars. */
export interface BankInCounty {
  year: number;
  cert: string;
  name: string;
  branches: number;
  deposits: number;
}

/** Our branches and balances in one county at one June 30. */
export interface OursInCounty {
  county: string;
  state: string;
  year: number;
  branches: number;
  deposits: number;
}

export class MarketShareService {
  constructor(private pool: Pool) {}

  private async rows<T>(sql: string, params: unknown[] = []) {
    const [rows] = await this.pool.query(sql, params);
    return rows as T[];
  }

  /** The newest and oldest June 30 loaded, or null before the data is loaded. */
  async years(): Promise<{ latest: number; first: number } | null> {
    try {
      const [r] = await this.rows<{ latest: number | null; first: number | null }>('SELECT MAX(year) AS latest, MIN(year) AS first FROM sod_county');
      return r?.latest ? { latest: Number(r.latest), first: Number(r.first) } : null;
    } catch (e) {
      if ((e as { code?: string }).code === 'ER_NO_SUCH_TABLE') return null;
      throw e;
    }
  }

  /** The states that have a county of this name. */
  async statesWith(county: string): Promise<{ county: string; state: string }[]> {
    return this.rows('SELECT DISTINCT county, state FROM sod_county WHERE county = ? ORDER BY state', [county]);
  }

  async county(county: string, state: string): Promise<BankInCounty[]> {
    const rows = await this.rows<Record<string, unknown>>('SELECT year, cert, name, branches, deposits FROM sod_county WHERE state = ? AND county = ?', [state, county]);
    return rows.map((r) => ({ year: Number(r.year), cert: String(r.cert), name: String(r.name), branches: Number(r.branches), deposits: Number(r.deposits) * 1000 }));
  }

  /** Our balances in each of our counties at every June 30 we hold. */
  async ours(): Promise<OursInCounty[]> {
    const rows = await this.rows<Record<string, unknown>>(
      `SELECT m.county, m.state, YEAR(h.month_end) AS year, COUNT(DISTINCT h.branch_id) AS branches, SUM(h.balance) AS deposits
         FROM hist_deposit_month h JOIN branch_market m ON m.int_id = h.branch_id
        WHERE MONTH(h.month_end) = 6 GROUP BY m.county, m.state, YEAR(h.month_end)`,
    );
    return rows.map((r) => ({ county: String(r.county), state: String(r.state), year: Number(r.year), branches: Number(r.branches), deposits: Number(r.deposits) }));
  }
}
