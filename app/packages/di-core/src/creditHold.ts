// No new credit is suggested to someone who is behind (a loan 30 days or more past due, or one charged
// off) or whose credit score has fallen sharply. Deposit products are still suggested. This only filters
// offers: it is not a credit decision, and a member who asks can still apply.
import type { Pool } from '@dinext/tenant-db';
import { scoreAYearBefore } from './modules2.ts';

export const CREDIT_PRODUCTS: readonly string[] = ['HELOC', 'Credit card', 'Auto loan', 'First mortgage'];
export const PAST_DUE_HOLD_DAYS = 30;

/** The points a score fell in a year, when that holds credit offers: 100 or more, or 40 or more to below 620. */
export function scoreHold(history: { at: string; score: number }[]): number | null {
  const base = scoreAYearBefore(history);
  const latest = history.at(-1);
  if (!base || !latest) return null;
  const drop = base.score - latest.score;
  return drop >= 100 || (drop >= 40 && latest.score < 620) ? drop : null;
}

/** Everyone whose score holds credit offers. None where the score history isn't loaded. */
export async function scoreHeldParties(pool: Pool): Promise<number[]> {
  const found = await pool.query("SELECT party_id, as_of, score FROM cdm_credit_score_history WHERE score_type = 'FICO 8' ORDER BY party_id, as_of").then((r) => r[0] as { party_id: number; as_of: unknown; score: number }[], () => []);
  const by = new Map<number, { at: string; score: number }[]>();
  for (const r of found) (by.get(Number(r.party_id)) ?? by.set(Number(r.party_id), []).get(Number(r.party_id))!).push({ at: String(r.as_of instanceof Date ? r.as_of.toISOString() : r.as_of).slice(0, 10), score: Number(r.score) });
  return [...by].filter(([, list]) => scoreHold(list) !== null).map(([id]) => id);
}

/** Whether credit offers are held, in SQL, for the person in the given column. */
export const heldSql = (party: string, byScore: number[]) =>
  `(EXISTS (SELECT 1 FROM cdm_loan cl WHERE cl.party_id = ${party} AND (cl.charge_off_date IS NOT NULL OR (cl.close_date IS NULL AND cl.days_delinquent >= ${PAST_DUE_HOLD_DAYS}))) OR ${party} IN (${byScore.map(Number).join(', ') || '0'}))`;

/** The same rule for a query whose suggestion rows are aliased x. */
export const notHeldCreditSql = (byScore: number[]) => `NOT (x.product IN (${CREDIT_PRODUCTS.map((p) => `'${p}'`).join(', ')}) AND ${heldSql('x.party_id', byScore)})`;
