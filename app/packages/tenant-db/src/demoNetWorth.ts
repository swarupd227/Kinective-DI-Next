// Demo data behind a credit union's net worth follow-ups that no feed here supplies, added in place by the
// demo patch. Everything is illustrative and says so where it is shown,
// except the peer median net worth ratio, which comes from NCUA’s own 5300 files (netWorthPeers).
//
//   fin_nw_history           seven quarters before the first 5300 on file, so the ratio has three years of
//                            history. Net worth ties to net income, and the year's flows to the 5300's
//                            year-to-date lines. It holds a dip in 2024, when assets outgrew earnings.
//   fin_one_time             items that won't recur, with the income statement line each sits in
//   fin_fee_detail           the ledger's fee income split by kind, overdraft among them
//   cdm_deposit_promo        certificates opened under a rate special
//   cdm_deposit_public_unit  public-unit accounts (none)
//   fin_cu_profile           the credit union's low-income designation
import type mysql from 'mysql2/promise';
import { NCUA_NET_WORTH_PEERS, ncuaPeerSource, CU_PEER_ORDER, ncuaPeerMedian } from './ncuaPeerSource.ts';

type Conn = mysql.Connection;
const q = async <T>(c: Conn, sql: string, params: unknown[] = []) => (await c.query(sql, params))[0] as T[];

const SOURCE = 'Illustrative history';
const NCUA_PEER_HISTORY = 'Peer median: credit unions over $1B in assets, computed by DI from NCUA 5300 data';
/** Quarters before the first 5300 on file, oldest first, with the ratio each ends at. */
const EARLIER: [end: string, ratio: number][] = [
  ['2023-12-31', 10.05], ['2024-03-31', 10.12], ['2024-06-30', 9.86], ['2024-09-30', 9.74], ['2024-12-31', 9.8], ['2025-03-31', 9.87], ['2025-06-30', 9.94],
];
/** The 5300 year-to-date lines a quarter's flows come from. */
const FLOWS = { interest_income: '115', interest_cost: '350', net_interest: 'IS0010', credit_loss: 'IS0017', other_income: '117', expense: '671', net_income: '661A' } as const;

async function history(c: Conn) {
  await c.query(`CREATE TABLE IF NOT EXISTS fin_nw_history (quarter_end DATE PRIMARY KEY, net_worth DECIMAL(16,2) NOT NULL, assets DECIMAL(16,2) NOT NULL, ratio DECIMAL(6,2) NOT NULL, loans DECIMAL(16,2) NOT NULL, investments DECIMAL(16,2) NOT NULL, cash DECIMAL(16,2) NOT NULL, shares DECIMAL(16,2) NOT NULL, borrowings DECIMAL(16,2) NOT NULL, interest_income DECIMAL(16,2) NOT NULL, interest_cost DECIMAL(16,2) NOT NULL, net_interest DECIMAL(16,2) NOT NULL, credit_loss DECIMAL(16,2) NOT NULL, other_income DECIMAL(16,2) NOT NULL, expense DECIMAL(16,2) NOT NULL, net_income DECIMAL(16,2) NOT NULL, charge_offs DECIMAL(16,2) NOT NULL, source VARCHAR(80) NOT NULL)`);
  const found = await q<{ code: string; amount: unknown; end: string }>(c, "SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS end, code, amount FROM cr_value WHERE quarter_end = (SELECT MIN(quarter_end) FROM cr_value WHERE code = '997')");
  const first = (code: string) => Number(found.find((r) => r.code === code)?.amount ?? 0);
  if (found[0]?.end !== '2025-09-30' || !first('997') || !first('NW0010')) return 'the first 5300 on file is not Q3 2025: no history added';
  // A third of the first filing's year to date stands for each quarter of that year before it.
  const quarterly = Object.fromEntries(Object.entries(FLOWS).map(([k, code]) => [k, first(code) / 3])) as Record<keyof typeof FLOWS, number>;
  // How each quarter's earnings stood against 2025's: 2024 was weaker, with dearer credit losses.
  const earned = [0.86, 0.88, 0.84, 0.82, 0.8, 0.98, 1.02];
  const shareOfAssets = (code: string) => first(code) / first('NW0010');
  const rows: unknown[][] = [];
  // Worked back from the first filing: each quarter's net worth is the next one's less its income.
  let netWorth = first('997') - quarterly.net_income;
  for (let i = EARLIER.length - 1; i >= 0; i -= 1) {
    const [end, ratio] = EARLIER[i]!;
    const weight = earned[i]!;
    const flows = Object.fromEntries(Object.entries(quarterly).map(([k, v]) => [k, Math.round(v * (k === 'credit_loss' ? 2 - weight : weight))])) as typeof quarterly;
    const assets = netWorth / (ratio / 100);
    rows.unshift([end, Math.round(netWorth), Math.round(assets), ratio, Math.round(assets * shareOfAssets('025B')), Math.round(assets * shareOfAssets('AS0013')), Math.round(assets * shareOfAssets('AS0009')), Math.round(assets * shareOfAssets('018')), Math.round(assets * shareOfAssets('860C')), flows.interest_income, flows.interest_cost, flows.net_interest, flows.credit_loss, flows.other_income, flows.expense, flows.net_income, Math.round(flows.credit_loss * 0.9), SOURCE]);
    netWorth -= flows.net_income;
  }
  await c.query('INSERT IGNORE INTO fin_nw_history VALUES ?', [rows]);
  return `${rows.length} quarters of net worth history`;
}

/**
 * The peer median net worth ratio, quarter by quarter and as the headline benchmark, computed from
 * NCUA's 5300 files. It replaces the illustrative figures an earlier patch put in.
 */
export async function netWorthPeers(c: Conn) {
  await c.query('CREATE TABLE IF NOT EXISTS fin_peer_quarter (quarter_end DATE PRIMARY KEY, net_worth_ratio DECIMAL(6,2) NOT NULL, source VARCHAR(160) NOT NULL)');
  await c.query('REPLACE INTO fin_peer_quarter VALUES ?', [NCUA_NET_WORTH_PEERS.map(([end, median]) => [end, median, NCUA_PEER_HISTORY])]);
  const [, median] = NCUA_NET_WORTH_PEERS.at(-1)!;
  await c.query("UPDATE fin_benchmark SET value = ?, source = ? WHERE kind = 'peer' AND metric = 'net_worth_ratio'", [median, ncuaPeerSource()]);
  return `peer net worth ratio from NCUA 5300 data, ${NCUA_NET_WORTH_PEERS.length} quarters`;
}

/** Every scorecard measure's peer median from NCUA's 5300 files, in place of the illustrative figures. */
export async function scorecardPeers(c: Conn) {
  for (const metric of CU_PEER_ORDER) await c.query("UPDATE fin_benchmark SET value = ?, source = ? WHERE kind = 'peer' AND metric = ?", [ncuaPeerMedian(metric), ncuaPeerSource(metric), metric]);
  return `${CU_PEER_ORDER.length} peer medians from NCUA 5300 data`;
}

export async function netWorthDemoData(c: Conn) {
  const done = [await history(c)];

  await netWorthPeers(c);

  await c.query('CREATE TABLE IF NOT EXISTS fin_one_time (quarter_end DATE NOT NULL, item VARCHAR(80) NOT NULL, line VARCHAR(20) NOT NULL, effect DECIMAL(14,2) NOT NULL, PRIMARY KEY (quarter_end, item))');
  await c.query('INSERT IGNORE INTO fin_one_time VALUES ?', [[
    ['2025-12-31', 'Special dividend to members', 'dividends', -300000],
    ['2026-03-31', 'Gain on sale of a closed branch building', 'other_income', 250000],
    ['2026-09-30', 'Core system conversion costs', 'expense', -180000],
  ]]);

  await c.query('CREATE TABLE IF NOT EXISTS fin_fee_detail (quarter_end DATE NOT NULL, kind VARCHAR(40) NOT NULL, amount DECIMAL(14,2) NOT NULL, PRIMARY KEY (quarter_end, kind))');
  // The ledger's fee income, quarter by quarter, split by kind: overdraft's share has been falling.
  const fees = await q<{ end: string; amount: unknown }>(c, "SELECT DATE_FORMAT(LAST_DAY(MAKEDATE(YEAR(month_end), 1) + INTERVAL QUARTER(month_end) * 3 - 1 MONTH), '%Y-%m-%d') AS end, SUM(amount) AS amount FROM gl_balance_month WHERE company_id = 1 AND gl_number = '4040' GROUP BY end HAVING COUNT(DISTINCT month_end) = 3 ORDER BY end").catch(() => []);
  const kinds = ['Overdraft and NSF', 'Card and ATM', 'Loan fees', 'Account service'];
  const splits = [[0.34, 0.28, 0.22, 0.16], [0.32, 0.29, 0.23, 0.16], [0.3, 0.3, 0.23, 0.17], [0.28, 0.31, 0.24, 0.17]];
  const feeRows = fees.slice(-4).flatMap((f, i) => {
    const total = Math.round(Number(f.amount) * 100) / 100;
    const parts = kinds.map((_, k) => Math.round(total * splits[i]![k]! * 100) / 100);
    // The last kind takes the rounding, so the kinds add to the ledger.
    parts[3] = Math.round((total - parts[0]! - parts[1]! - parts[2]!) * 100) / 100;
    return kinds.map((kind, k) => [f.end, kind, parts[k]!]);
  });
  if (feeRows.length) await c.query('INSERT IGNORE INTO fin_fee_detail VALUES ?', [feeRows]);

  await c.query('CREATE TABLE IF NOT EXISTS cdm_deposit_promo (account_id INT PRIMARY KEY, promo VARCHAR(60) NOT NULL)');
  const [promo] = (await c.query("INSERT IGNORE INTO cdm_deposit_promo (account_id, promo) SELECT account_id, 'Fall certificate special' FROM cdm_deposit_account WHERE deposit_category = 'Certificates' AND open_date BETWEEN '2026-09-01' AND '2026-09-30' AND rate >= 3.9")) as unknown as [{ affectedRows: number }];
  await c.query('CREATE TABLE IF NOT EXISTS cdm_deposit_public_unit (account_id INT PRIMARY KEY, entity VARCHAR(80) NOT NULL)');

  await c.query('CREATE TABLE IF NOT EXISTS fin_cu_profile (setting VARCHAR(40) PRIMARY KEY, value VARCHAR(40) NOT NULL, source VARCHAR(120) NOT NULL)');
  await c.query("INSERT IGNORE INTO fin_cu_profile VALUES ('low_income_designation', 'No', 'Credit union profile (illustrative)')");

  return `${done.join(', ')}; NCUA peers, one-time items, ${feeRows.length} fee lines, ${promo.affectedRows} special certificates`;
}

/**
 * The ledger's interest on borrowings ran negative in Q3 2026. Those months are set to what the borrowings
 * would cost, and the difference moves to dividends on shares, so total interest expense is unchanged.
 */
export async function borrowingInterest(c: Conn) {
  const bad = await q<{ month_end: string; cost_center: string; amount: unknown }>(c, "SELECT DATE_FORMAT(month_end, '%Y-%m-%d') AS month_end, cost_center, amount FROM gl_balance_month WHERE company_id = 1 AND gl_number = '5100' AND amount < 0");
  const owed = await q<{ amount: unknown }>(c, "SELECT AVG(amount) AS amount FROM cr_value WHERE code = '860C' AND quarter_end IN ('2026-06-30', '2026-09-30')");
  // 4.5% a year, about what the ledger shows the quarter before.
  const monthly = Math.round(((Number(owed[0]?.amount ?? 0) * 0.045) / 12) * 100) / 100;
  let moved = 0;
  for (const m of bad) {
    const delta = Math.round((monthly - Number(m.amount)) * 100) / 100;
    const [out] = (await c.query("UPDATE gl_balance_month SET amount = amount - ? WHERE company_id = 1 AND gl_number = '5120' AND month_end = ? AND cost_center = ?", [delta, m.month_end, m.cost_center])) as unknown as [{ affectedRows: number }];
    if (!out.affectedRows) continue;
    await c.query("UPDATE gl_balance_month SET amount = ? WHERE company_id = 1 AND gl_number = '5100' AND month_end = ? AND cost_center = ?", [monthly, m.month_end, m.cost_center]);
    moved += 1;
  }
  return `interest on borrowings corrected in ${moved} months`;
}
