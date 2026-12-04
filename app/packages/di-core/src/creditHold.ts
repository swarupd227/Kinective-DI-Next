// No new credit is suggested to someone who is behind: a loan 30 days or more past due, or one charged
// off. Deposit products are still suggested.
export const CREDIT_PRODUCTS: readonly string[] = ['HELOC', 'Credit card', 'Auto loan', 'First mortgage'];
export const PAST_DUE_HOLD_DAYS = 30;

/** Who is behind, in SQL, for the person in the given column. */
export const behindSql = (party: string) => `EXISTS (SELECT 1 FROM cdm_loan cl WHERE cl.party_id = ${party} AND (cl.charge_off_date IS NOT NULL OR (cl.close_date IS NULL AND cl.days_delinquent >= ${PAST_DUE_HOLD_DAYS})))`;

/** The same rule in SQL, for a query whose suggestion rows are aliased x. */
export const NOT_HELD_CREDIT = `NOT (x.product IN (${CREDIT_PRODUCTS.map((p) => `'${p}'`).join(', ')}) AND ${behindSql('x.party_id')})`;
