// Home prices, household income and poverty by county, nationwide: the FHFA county price index and the
// Census SAIPE estimates, loaded into cty_economy. A row with no county holds a state's (or the country's) figures.
import type { Pool } from './db.ts';

export interface CountyEconomy {
  county: string;
  state: string;
  income: number | null;
  incomeYear: number;
  poverty: number | null;
  /** Home prices: each year's change in percent, oldest first, and the change over five years. */
  prices: [year: number, change: number][];
  fiveYear: number | null;
  priceYear: number;
}

export class LocalEconomyService {
  constructor(private pool: Pool) {}

  private async rows(where: string, params: unknown[]): Promise<CountyEconomy[] | null> {
    try {
      const [rows] = await this.pool.query(`SELECT state, county, income, income_year, poverty, hpi, hpi_5y, hpi_year FROM cty_economy WHERE ${where} ORDER BY state`, params);
      const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
      return (rows as Record<string, unknown>[]).map((r) => ({
        county: String(r.county),
        state: String(r.state),
        income: n(r.income),
        incomeYear: Number(r.income_year),
        poverty: n(r.poverty),
        prices: JSON.parse(String(r.hpi)) as [number, number][],
        fiveYear: n(r.hpi_5y),
        priceYear: Number(r.hpi_year),
      }));
    } catch (e) {
      if ((e as { code?: string }).code === 'ER_NO_SUCH_TABLE') return null;
      throw e;
    }
  }

  /** The counties of this name, in every state that has one; null before the data is loaded. */
  async named(county: string) {
    return this.rows('county = ?', [county]);
  }

  /** A state's own figures. */
  async state(state: string) {
    return (await this.rows("county = '' AND state = ?", [state]))?.[0] ?? null;
  }
}
