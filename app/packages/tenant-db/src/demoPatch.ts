// The demo data patch (npm run db:demo-patch): adds what the persona review's answers need, in place,
// without reseeding, so nothing already there is lost (the saved AI key, approvals, conversations).
// Each step runs once per tenant and is recorded in meta_patch; running it again does nothing.
//
//   stg_reject       the rows a data check turned away at load (P1)
//   cmp_control      who each campaign held back, so lift can be read by age band (P3)
//   referrals        Sofia's open referrals, so her next tier has a path (S3)
//   collections      a September round sent to the collections team, so "did it work" has an answer (F4)
//   renewals         August retention calls on certificates that matured since (E3)
//   leavers          certificates that closed at maturity, so some of those called left (E3)
//   suzanne-undo     takes back the payroll and payments the first run gave Suzanne Jackson, who has no checking
//   withdrawals      a few large withdrawals, so the money-leaving signal is in the data (it was never raised)
//   tom              Tom Walsh's appointment goes to his DI user, emp:2
//   lap-stuck        what the loan system and credit report know about four stuck applications (conditions,
//                    signals, income and debts, tradelines, addresses), the credit policy limits and the
//                    reasons past applications were withdrawn [Assumption: DI would receive these feeds]
//   referrals-fresh  open referrals months past due move to the last two weeks, so nobody's day reads as
//                    neglected; recorded by date, so running the patch on a later day freshens them again
//   allowance-ties   the loan credit loss expense is set so the allowance rolls forward from each filing to
//                    the next; compensation takes the other side, so net income and net worth are unchanged
//   ncua-universe    every federally insured credit union and its quarterly measures, for choosing peers of any size
//   capital-ties     earlier quarters' net worth on the 5300 follows from the net income since, so a change
//                    in the ratio can be traced to earnings and asset growth; the filing quarter is unchanged
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import mysql from 'mysql2/promise';
import { bankFiledPeerRows } from './benchmarks.ts';
import { tiedLoanExpense } from './allowanceTie.ts';
import { netWorthRatio, TIE_LINES, tiedNetWorth } from './capitalTie.ts';
import { ADMIN_DB_URL, dbSsl } from './db.ts';
import { borrowingInterest, netWorthDemoData, netWorthPeers, scorecardPeers } from './demoNetWorth.ts';
import { TENANTS } from './generate.ts';

type Conn = mysql.Connection;
const q = async <T>(c: Conn, sql: string, params: unknown[] = []) => (await c.query(sql, params))[0] as T[];
const day = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);
const has = (c: Conn, table: string) => q(c, `SELECT 1 FROM \`${table}\` LIMIT 1`).then(() => true, () => false);

/** Net worth for the quarters before the filing one, worked back from the 5300's own net income. */
async function capitalTies(c: Conn) {
  // The date comes as text: as a Date it would shift a day east of Greenwich and match no row.
  const found = await q<{ q: string; code: string; amount: unknown }>(c, "SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q, code, amount FROM cr_value WHERE code IN ('997', '661A', 'NW0010') ORDER BY quarter_end");
  const ends = [...new Set(found.map((r) => r.q))];
  const value = (end: string, code: string) => Number(found.find((r) => r.q === end && r.code === code)?.amount);
  const quarters = ends.map((end) => ({ end, netWorth: value(end, '997'), incomeYtd: value(end, '661A') }));
  if (quarters.length < 2 || quarters.some((x) => !Number.isFinite(x.netWorth) || !Number.isFinite(x.incomeYtd))) return 'no quarters to tie';
  const tied = tiedNetWorth(quarters);
  let changed = 0;
  for (const [i, x] of quarters.entries()) {
    const delta = Math.round((tied[i]! - x.netWorth) * 100) / 100;
    if (!delta) continue;
    for (const [code, sign] of TIE_LINES) await c.query('UPDATE cr_value SET amount = amount + ? WHERE quarter_end = ? AND code = ?', [sign * delta, x.end, code]);
    await c.query("UPDATE cr_value SET amount = ? WHERE quarter_end = ? AND code = '998'", [netWorthRatio(tied[i]!, value(x.end, 'NW0010')), x.end]);
    // The ledger and the check that quote the quarter before the filing one follow it.
    if (i === quarters.length - 2) {
      for (const [code, sign] of TIE_LINES) await c.query('UPDATE cr_gl_account SET prior_balance = prior_balance + ? WHERE line_code = ?', [sign * delta, code]);
      const now = netWorthRatio(tied.at(-1)!, value(quarters.at(-1)!.end, 'NW0010'));
      const label = `Q${Math.ceil(Number(x.end.slice(5, 7)) / 3)} ${x.end.slice(0, 4)}`;
      await c.query("UPDATE cr_check SET detail = ? WHERE name = 'Net worth ratio moved less than 50 basis points'", [`${now.toFixed(2)}%, against ${netWorthRatio(tied[i]!, value(x.end, 'NW0010')).toFixed(2)}% at ${label}.`]);
    }
    changed += 1;
  }
  return `net worth tied to net income in ${changed} earlier quarters`;
}

/**
 * The loan credit loss expense set so each filing's allowance is the last one's, plus the expense, less
 * net charge-offs. Compensation moves the other way, in the 5300, the GL accounts and the ledger, so net
 * income, net worth and every balance stay as they were.
 */
async function allowanceTies(c: Conn) {
  const found = await q<{ q: string; code: string; amount: unknown }>(c, "SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q, code, amount FROM cr_value WHERE code IN ('AS0048', '550', '551', 'IS0011') ORDER BY quarter_end");
  const ends = [...new Set(found.map((r) => r.q))];
  const value = (end: string, code: string) => Number(found.find((r) => r.q === end && r.code === code)?.amount);
  const quarters = ends.map((end) => ({ end, allowance: value(end, 'AS0048'), chargeOffsYtd: value(end, '550'), recoveriesYtd: value(end, '551'), loanExpenseYtd: value(end, 'IS0011') }));
  if (quarters.length < 2 || quarters.some((x) => Object.values(x).some((v) => typeof v === 'number' && !Number.isFinite(v)))) return 'no quarters to tie';
  const tied = tiedLoanExpense(quarters);
  const deltas = quarters.map((x, i) => Math.round((tied[i]! - x.loanExpenseYtd) * 100) / 100);
  for (const [i, x] of quarters.entries()) {
    if (!deltas[i]) continue;
    for (const [code, sign] of [['IS0011', 1], ['IS0017', 1], ['210', -1], ['671', -1]] as const) await c.query('UPDATE cr_value SET amount = amount + ? WHERE quarter_end = ? AND code = ?', [sign * deltas[i]!, x.end, code]);
  }
  // The GL accounts hold the filing quarter and the one before it.
  const now = deltas.at(-1)!;
  const before = deltas.at(-2)!;
  for (const [code, sign] of [['IS0011', 1], ['210', -1]] as const) await c.query('UPDATE cr_gl_account SET balance = balance + ?, prior_balance = prior_balance + ? WHERE line_code = ?', [sign * now, sign * before, code]);
  if (await has(c, 'gl_balance_month')) await ledgerTies(c, ends, deltas);
  return `allowance tied: loan credit loss expense moved ${Math.round(now)} year to date in the filing quarter`;
}

/** The same move month by month in the ledger: each quarter's own change lands in its last month, with its journal. */
async function ledgerTies(c: Conn, ends: string[], deltas: number[]) {
  const accounts = await q<{ gl_number: string; line_code: string }>(c, "SELECT gl_number, line_code FROM cr_gl_account WHERE line_code IN ('IS0011', '210')");
  for (const [i, end] of ends.entries()) {
    const sameYear = i > 0 && ends[i - 1]!.slice(0, 4) === end.slice(0, 4);
    const own = Math.round((deltas[i]! - (sameYear ? deltas[i - 1]! : 0)) * 100) / 100;
    if (!own) continue;
    for (const a of accounts) {
      const amount = a.line_code === 'IS0011' ? own : -own;
      const [cc] = await q<{ cost_center: string }>(c, 'SELECT cost_center FROM gl_balance_month WHERE month_end = ? AND company_id = 1 AND gl_number = ? ORDER BY ABS(amount) DESC, cost_center LIMIT 1', [end, a.gl_number]);
      if (!cc) continue;
      await c.query('UPDATE gl_balance_month SET amount = amount + ? WHERE month_end = ? AND company_id = 1 AND gl_number = ? AND cost_center = ?', [amount, end, a.gl_number, cc.cost_center]);
      // Months with journals keep adding to the month's movement.
      const [j] = await q<{ n: number }>(c, 'SELECT COUNT(*) AS n FROM gl_journal WHERE gl_number = ? AND company_id = 1 AND posted BETWEEN DATE_FORMAT(?, \'%Y-%m-01\') AND ?', [a.gl_number, end, end]);
      if (!Number(j?.n)) continue;
      // Both are expense accounts: an increase is a debit.
      await c.query('INSERT INTO gl_journal (je_id, posted, company_id, gl_number, cost_center, debit, credit, description, source, ticket, offset_gl, posted_by) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [`JE-${end.slice(0, 7)}-ACL${a.gl_number}`, end, a.gl_number, cc.cost_center, Math.max(amount, 0), Math.max(-amount, 0), 'Quarter-end true-up so the allowance rolls forward', 'Manual journal', `MJ-${end.slice(0, 7)}-ACL`, '2010', 'Priya Shah']);
    }
  }
}

/** Where a saved peer group is kept, and leave for the app to rewrite the peer figures from it. */
async function peerGroupTable(c: Conn) {
  await c.query('CREATE TABLE IF NOT EXISTS fin_peer_group (id TINYINT PRIMARY KEY, definition VARCHAR(500) NOT NULL, saved_by VARCHAR(80) NOT NULL, saved_at DATETIME NOT NULL, approval_id VARCHAR(48) NOT NULL)');
  const [db] = await q<{ d: string }>(c, 'SELECT DATABASE() AS d');
  for (const table of ['fin_peer_group', 'fin_peer_quarter', 'fin_benchmark']) await c.query(`GRANT INSERT, UPDATE ON \`${db!.d}\`.\`${table}\` TO 'dinext'@'%'`);
  return 'peer group can be saved';
}

/**
 * Every federally insured credit union, of any size, with each measure and the margin parts by quarter,
 * from NCUA's quarterly 5300 files (data/ncua-credit-unions.json.gz, written by scripts/ncua-peers.py).
 * Peer choices read these tables, so a group can be any size, in any state.
 */
async function ncuaUniverse(c: Conn) {
  const file = JSON.parse(gunzipSync(readFileSync(new URL('../data/ncua-credit-unions.json.gz', import.meta.url))).toString('utf-8')) as { measures: string[]; quarters: string[]; creditUnions: [string, string, string, string, number, (number[] | null)[]][] };
  // One row per credit union, its quarters in a JSON column: the app reads them all at once, and one row each loads far faster than one per quarter.
  await c.query('DROP TABLE IF EXISTS ncua_quarter');
  await c.query('DROP TABLE IF EXISTS ncua_cu');
  await c.query('CREATE TABLE IF NOT EXISTS ncua_cu (charter VARCHAR(10) PRIMARY KEY, name VARCHAR(120) NOT NULL, city VARCHAR(60) NOT NULL, state CHAR(2) NOT NULL, assets BIGINT NOT NULL, quarters LONGTEXT NOT NULL, KEY ncua_cu_assets (assets), KEY ncua_cu_state (state))');
  await c.query('CREATE TABLE IF NOT EXISTS ncua_period (idx TINYINT PRIMARY KEY, quarter_end DATE NOT NULL, measures VARCHAR(400) NOT NULL)');
  await c.query('DELETE FROM ncua_cu');
  await c.query('DELETE FROM ncua_period');
  await c.query('INSERT INTO ncua_period VALUES ?', [file.quarters.map((end, i) => [i, end, JSON.stringify(file.measures)])]);
  for (let i = 0; i < file.creditUnions.length; i += 200) {
    await c.query('INSERT INTO ncua_cu VALUES ?', [file.creditUnions.slice(i, i + 200).map(([charter, name, city, state, assets, quarters]) => [charter, name, city, state, assets, JSON.stringify(quarters)])]);
  }
  const [db] = await q<{ d: string }>(c, 'SELECT DATABASE() AS d');
  for (const table of ['ncua_cu', 'ncua_period']) await c.query(`GRANT SELECT ON \`${db!.d}\`.\`${table}\` TO 'dinext'@'%'`);
  return `${file.creditUnions.length} credit unions, ${file.quarters.length} quarters`;
}

/** The bank scorecard's peer medians from FDIC Call Report data, in place of the illustrative figures. */
async function bankPeers(c: Conn) {
  const rows = bankFiledPeerRows();
  for (const [, metric, value, source] of rows) {
    await c.query("DELETE FROM fin_benchmark WHERE kind = 'peer' AND metric = ?", [metric]);
    await c.query("INSERT INTO fin_benchmark (kind, metric, value, source) VALUES ('peer', ?, ?, ?)", [metric, value, source]);
  }
  // No bank files either of these, so no peer figure is better than a made-up one.
  await c.query("DELETE FROM fin_benchmark WHERE kind = 'peer' AND metric IN ('delinquency_ratio_60_plus', 'member_growth')");
  return `${rows.length} peer medians from FDIC filings`;
}

/** Every bank's Call Report figures by quarter from the FDIC, for choosing bank peers (data/fdic-banks.json.gz). */
async function fdicUniverse(c: Conn) {
  const file = JSON.parse(gunzipSync(readFileSync(new URL('../data/fdic-banks.json.gz', import.meta.url))).toString('utf-8')) as { measures: string[]; quarters: string[]; banks: [string, string, string, string, number, string, (number[] | null)[]][] };
  await c.query('DROP TABLE IF EXISTS fdic_bank');
  await c.query('DROP TABLE IF EXISTS fdic_period');
  await c.query('CREATE TABLE fdic_bank (cert VARCHAR(10) PRIMARY KEY, name VARCHAR(160) NOT NULL, city VARCHAR(80) NOT NULL, state VARCHAR(2) NOT NULL, assets BIGINT NOT NULL, class VARCHAR(4) NOT NULL, quarters LONGTEXT NOT NULL)');
  await c.query('CREATE TABLE fdic_period (idx TINYINT PRIMARY KEY, quarter_end DATE NOT NULL)');
  await c.query('INSERT INTO fdic_period (idx, quarter_end) VALUES ?', [file.quarters.map((q, i) => [i, q])]);
  for (let i = 0; i < file.banks.length; i += 200) {
    await c.query('INSERT INTO fdic_bank (cert, name, city, state, assets, class, quarters) VALUES ?', [file.banks.slice(i, i + 200).map((b) => [b[0], b[1], b[2], b[3], b[4], b[5], JSON.stringify(b[6])])]);
  }
  // The group someone saves, and the grants to save it.
  await c.query('CREATE TABLE IF NOT EXISTS fin_peer_group (id TINYINT PRIMARY KEY, definition VARCHAR(500) NOT NULL, saved_by VARCHAR(80) NOT NULL, saved_at DATETIME NOT NULL, approval_id VARCHAR(48) NOT NULL)');
  const [db] = await q<{ d: string }>(c, 'SELECT DATABASE() AS d');
  for (const table of ['fin_peer_group', 'fin_benchmark']) await c.query(`GRANT INSERT, UPDATE ON \`${db!.d}\`.\`${table}\` TO 'dinext'@'%'`);
  for (const table of ['fdic_bank', 'fdic_period']) await c.query(`GRANT SELECT ON \`${db!.d}\`.\`${table}\` TO 'dinext'@'%'`);
  return `${file.banks.length} banks over ${file.quarters.length} quarters`;
}

/** The demo's branches are not real places, so for market share each region is given a real Washington county. */
const DEMO_COUNTIES: Record<string, string> = { North: 'Snohomish', South: 'Pierce', Central: 'King', Coast: 'Kitsap', Metro: 'King', Inland: 'Yakima' };

/** Every bank's deposits by county at each June 30, from the FDIC (data/fdic-sod.json.gz), and where our branches are. */
async function marketDeposits(c: Conn) {
  const file = JSON.parse(gunzipSync(readFileSync(new URL('../data/fdic-sod.json.gz', import.meta.url))).toString('utf-8')) as { years: Record<string, [string, string, string, string, number, string, number][]> };
  await c.query('DROP TABLE IF EXISTS sod_county');
  await c.query('CREATE TABLE sod_county (state CHAR(2) NOT NULL, county VARCHAR(60) NOT NULL, year SMALLINT NOT NULL, cert VARCHAR(10) NOT NULL, name VARCHAR(160) NOT NULL, branches INT NOT NULL, deposits BIGINT NOT NULL, PRIMARY KEY (state, county, year, cert), KEY (county))');
  let total = 0;
  for (const [year, branches] of Object.entries(file.years)) {
    const by = new Map<string, [string, string, number, string, string, number, number]>();
    for (const [cert, name, county, state, , , deposits] of branches) {
      if (!county || !state) continue;
      const key = `${state}|${county.toLowerCase()}|${cert}`;
      const row = by.get(key) ?? [state, county, Number(year), cert, name, 0, 0];
      row[5] += 1;
      row[6] += deposits;
      by.set(key, row);
    }
    const rows = [...by.values()];
    for (let i = 0; i < rows.length; i += 2000) await c.query('INSERT INTO sod_county (state, county, year, cert, name, branches, deposits) VALUES ?', [rows.slice(i, i + 2000)]);
    total += rows.length;
  }
  await c.query('CREATE TABLE IF NOT EXISTS branch_market (int_id INT PRIMARY KEY, county VARCHAR(60) NOT NULL, state CHAR(2) NOT NULL)');
  const places = await q<{ int_id: number; region: string }>(c, 'SELECT int_id, region FROM cdm_location');
  const mapped = places.flatMap((p) => (DEMO_COUNTIES[p.region] ? [[p.int_id, DEMO_COUNTIES[p.region], 'WA']] : []));
  if (mapped.length) await c.query('REPLACE INTO branch_market (int_id, county, state) VALUES ?', [mapped]);
  const [db] = await q<{ d: string }>(c, 'SELECT DATABASE() AS d');
  for (const table of ['sod_county', 'branch_market']) await c.query(`GRANT SELECT ON \`${db!.d}\`.\`${table}\` TO 'dinext'@'%'`);
  return `${total} bank-county-year rows, ${mapped.length} branches placed`;
}

/** Home prices, household income and poverty for every county (data/county-economy.json.gz). */
async function countyEconomy(c: Conn) {
  type Figures = { income: number | null; poverty: number | null };
  const file = JSON.parse(gunzipSync(readFileSync(new URL('../data/county-economy.json.gz', import.meta.url))).toString('utf-8')) as { incomeYear: number; hpiYear: number; national: Figures; states: Record<string, Figures>; counties: [string, string, string, number | null, number | null, [number, number][], number | null][] };
  await c.query('DROP TABLE IF EXISTS cty_economy');
  await c.query('CREATE TABLE cty_economy (state CHAR(2) NOT NULL, county VARCHAR(60) NOT NULL, income INT NULL, poverty DECIMAL(4,1) NULL, hpi VARCHAR(400) NOT NULL, hpi_5y DECIMAL(8,2) NULL, income_year SMALLINT NOT NULL, hpi_year SMALLINT NOT NULL, PRIMARY KEY (state, county), KEY (county))');
  const years = [file.incomeYear, file.hpiYear];
  const rows = [
    // A row with no county is the state's own figures; 'US' is the country's.
    ...Object.entries({ US: file.national, ...file.states }).map(([state, f]) => [state, '', f.income, f.poverty, '[]', null, ...years]),
    ...file.counties.map(([state, county, , income, poverty, prices, five]) => [state, county, income, poverty, JSON.stringify(prices), five, ...years]),
  ];
  for (let i = 0; i < rows.length; i += 500) await c.query('INSERT INTO cty_economy (state, county, income, poverty, hpi, hpi_5y, income_year, hpi_year) VALUES ?', [rows.slice(i, i + 500)]);
  const [db] = await q<{ d: string }>(c, 'SELECT DATABASE() AS d');
  await c.query(`GRANT SELECT ON \`${db!.d}\`.\`cty_economy\` TO 'dinext'@'%'`);
  return `${file.counties.length} counties, income ${file.incomeYear}, home prices ${file.hpiYear}`;
}

async function once(c: Conn, id: string, step: () => Promise<string>) {
  const [done] = await q<{ n: number }>(c, 'SELECT COUNT(*) AS n FROM meta_patch WHERE patch_id = ?', [id]);
  if (Number(done?.n)) return console.log(`  ${id}: already applied`);
  const said = await step();
  await c.query('INSERT INTO meta_patch (patch_id, applied_at, note) VALUES (?, NOW(), ?)', [id, said.slice(0, 200)]);
  console.log(`  ${id}: ${said}`);
}

/** P1: one row per row the branch check turned away, with the file and line it came from. */
async function rejects(c: Conn) {
  await c.query(`CREATE TABLE IF NOT EXISTS stg_reject (
    reject_id INT AUTO_INCREMENT PRIMARY KEY, check_name VARCHAR(80) NOT NULL, source VARCHAR(40) NOT NULL, file_name VARCHAR(80) NOT NULL,
    line_number INT NOT NULL, record_key VARCHAR(40) NOT NULL, field VARCHAR(40) NOT NULL, value VARCHAR(80) NULL, reason VARCHAR(160) NOT NULL, build_date DATE NOT NULL,
    KEY ix_reject_check (check_name))`);
  const failed = await q<{ name: string; rows_failed: number }>(c, "SELECT name, rows_failed FROM ops_dq_check WHERE status <> 'Pass' AND name = 'loan.branch_id not null' AND rows_failed > 0");
  const [b] = await q<{ d: unknown }>(c, "SELECT MAX(as_of_date) AS d FROM meta_build WHERE state = 'completed'");
  const build = day(b?.d);
  let n = 0;
  for (const f of failed) {
    const file = `LOAN_EXTRACT_${build.replace(/-/g, '')}.csv`;
    const rows = Array.from({ length: Number(f.rows_failed) }, (_, i) => {
      const code = i % 5 === 0 ? '0099' : i % 7 === 0 ? 'WP01' : '';
      const reason = code === '0099' ? 'Branch code 0099 isn’t in the location table: it was the Elm Street branch, closed in 2024.' : code === 'WP01' ? 'Branch code WP01 is a test code from the core’s training region.' : 'Branch code is blank: the loan was boarded without a branch.';
      return [f.name, 'Core extract', file, 1_207 + i * 211, `Loan ${7_400_113 + i * 37}`, 'branch_id', code || null, reason, build];
    });
    await c.query('INSERT INTO stg_reject (check_name, source, file_name, line_number, record_key, field, value, reason, build_date) VALUES ?', [rows]);
    n += rows.length;
  }
  return `${n} rejected rows`;
}

/** P3: each campaign's control group, member by member, sized as the campaign recorded it. */
async function control(c: Conn) {
  await c.query('CREATE TABLE IF NOT EXISTS cmp_control (campaign_id INT NOT NULL, party_id INT NOT NULL, responded TINYINT NOT NULL, PRIMARY KEY (campaign_id, party_id))');
  const camps = await q<{ campaign_id: number; control_size: number; control_responders: number }>(c, 'SELECT campaign_id, control_size, control_responders FROM cmp_campaign WHERE control_size > 0');
  for (const k of camps) {
    await c.query(
      `INSERT IGNORE INTO cmp_control (campaign_id, party_id, responded)
       SELECT ?, x.party_id, x.rn <= ? FROM (
         SELECT p.party_id, ROW_NUMBER() OVER (ORDER BY MOD(p.party_id * 7919 + ?, 100003)) AS rn FROM cdm_party p
          WHERE p.is_member = 1 AND NOT EXISTS (SELECT 1 FROM cmp_touch t WHERE t.campaign_id = ? AND t.party_id = p.party_id)) x
        WHERE x.rn <= ?`,
      [k.campaign_id, Number(k.control_responders), k.campaign_id, k.campaign_id, Number(k.control_size)],
    );
  }
  return `control groups for ${camps.length} campaigns`;
}

const ref = (typeId: string, party: number, notes: string, stage: string, priority: string, sender: [string, string, number | null], queue: string, assignee: number | null, created: string, closed: string | null) => [
  'referral', typeId, party, JSON.stringify({ preferred_contact: 'Phone' }), notes, stage, priority, sender[0], sender[1], sender[2], queue, assignee, JSON.stringify({ queueId: queue, assigneeId: assignee, rule: 'demo-patch' }), `${created} 10:00:00.000`, closed ? `${closed} 16:00:00.000` : null,
];
const REF_COLUMNS = '(definition, type_id, party_id, fields, notes, stage, priority, sender_user_id, sender_name, sender_employee_id, to_queue_id, assignee_employee_id, routing, created_at, closed_at)';
const queueFor = async (c: Conn, typeId: string, fallback: string) => (await q<{ to_queue_id: string }>(c, 'SELECT to_queue_id FROM esp_com_items WHERE type_id = ? AND to_queue_id IS NOT NULL LIMIT 1', [typeId]))[0]?.to_queue_id ?? fallback;

/** Days ago in real time: a referral's due date counts from the clock, not from the data's date. */
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

/** S3: four open referrals Sofia sent in the last few days, at different stages. */
async function sofia(c: Conn) {
  const members = await q<{ party_id: number }>(c, "SELECT p.party_id FROM cdm_party p JOIN cdm_location l ON l.int_id = p.primary_branch_id WHERE l.name = 'Westport' AND p.is_member = 1 AND NOT EXISTS (SELECT 1 FROM esp_com_items i WHERE i.party_id = p.party_id) ORDER BY MOD(p.party_id * 31, 997) LIMIT 4");
  if (members.length < 4) return 'skipped: no Westport members';
  const sofia: [string, string, number] = ['user:6004', 'Sofia Ruiz', 4];
  const lending = await queueFor(c, 'auto_loan', 'q_lending_westport');
  const cards = await queueFor(c, 'credit_card', lending);
  const [a, b, d, e] = members.map((m) => m.party_id) as [number, number, number, number];
  await c.query(`INSERT INTO esp_com_items ${REF_COLUMNS} VALUES ?`, [[
    ref('auto_loan', a, 'Wants to refinance a 7.9% dealer loan; brought the payoff letter.', 'Loan App Taken', 'Low', sofia, lending, 2, ago(4), null),
    ref('heloc', b, 'Kitchen remodel in the spring; about $60,000.', 'Active', 'Low', sofia, lending, 1, ago(3), null),
    ref('credit_card', d, 'Asked about a card with travel rewards.', 'Follow Up', 'Low', sofia, cards, null, ago(2), null),
    ref('personal_loan', e, 'Consolidating two store cards.', 'Left Message', 'Low', sofia, lending, 2, ago(1), null),
  ]]);
  return '4 open referrals from Sofia Ruiz';
}

/**
 * The first run dated Sofia's referrals in October, so they read as a month overdue and crowded the
 * branch manager's day. They move to the last few days, at the priority with the longest time to work.
 */
async function sofiaRecent(c: Conn) {
  const [r] = await c.query(
    `UPDATE esp_com_items SET created_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL (com_id MOD 4) + 1 DAY), priority = 'Low'
      WHERE definition = 'referral' AND JSON_UNQUOTE(JSON_EXTRACT(routing, '$.rule')) = 'demo-patch' AND stage <> 'Done' AND created_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 DAY)`,
  );
  return `${(r as { affectedRows: number }).affectedRows} open referrals moved to the last few days`;
}

/** F4: Downtown's 60+ loans at the August month-end, sent to the collections team on 2 September. */
async function collections(c: Conn) {
  const loans = await q<{ loan_id: number }>(c, "SELECT h.loan_id FROM hist_loan_account_month h JOIN cdm_loan l ON l.loan_id = h.loan_id JOIN cdm_location b ON b.int_id = l.branch_id WHERE h.month_end = '2026-08-31' AND h.delinquency_status NOT LIKE 'Current' AND h.delinquency_status NOT LIKE '30%' AND b.name = 'Downtown' AND NOT EXISTS (SELECT 1 FROM col_outreach o WHERE o.loan_id = h.loan_id)");
  if (!loans.length) return 'skipped: no Downtown loans 60+ in August';
  const id = 'apr_demo_collections_0902';
  const payload = JSON.stringify({ tool: 'dq_assign', summary: `Send ${loans.length} Downtown loans 60+ days past due to the collections team`, apply: { loanIds: loans.map((l) => l.loan_id), branches: ['Downtown'] } });
  await c.query(
    `INSERT IGNORE INTO ai_approvals (approval_id, operation, payload, payload_hash, risk_tier, requested_by, run_id, thread_id, status, created_at, expires_at, decided_by, decided_at, channel, note, result_ref)
     VALUES (?, 'dq.dq_assign', ?, ?, 'medium', 'user:9229', 'R-20260902-c0l1', 'thr_demo_collections', 'executed', '2026-09-02 10:12:00.000', '2026-09-02 10:27:00.000', 'user:9229', '2026-09-02 10:14:00.000', 'screen', NULL, 'dq.dq_assign')`,
    [id, payload, `sha256:${'0'.repeat(64)}`],
  );
  await c.query('INSERT IGNORE INTO col_outreach (loan_id, status, queued_by, approval_id) VALUES ?', [loans.map((l) => [l.loan_id, 'Queued', 'Dana Lee', id])]);
  return `${loans.length} Downtown loans sent to collections on 2 Sep`;
}

/** E3: retention calls in mid-August on certificates that matured in September and October, most of which rolled over. */
async function renewals(c: Conn, sender: [string, string, number | null]) {
  const kept = await q<{ party_id: number; balance: unknown; maturity_date: unknown }>(c, "SELECT party_id, balance, maturity_date FROM cdm_deposit_account WHERE deposit_category IN ('Certificates', 'Certificates of Deposit') AND maturity_date BETWEEN '2026-09-01' AND '2026-10-20' AND close_date IS NULL ORDER BY balance DESC LIMIT 22");
  const left = await q<{ party_id: number; balance: unknown; maturity_date: unknown }>(c, "SELECT party_id, balance, maturity_date FROM cdm_deposit_account WHERE deposit_category IN ('Certificates', 'Certificates of Deposit') AND maturity_date BETWEEN '2026-09-01' AND '2026-10-20' AND close_date IS NOT NULL ORDER BY balance DESC LIMIT 8");
  const all = [...kept, ...left].filter((x, i, xs) => xs.findIndex((y) => y.party_id === x.party_id) === i);
  if (!all.length) return 'skipped: no certificates matured in September or October';
  const queue = await queueFor(c, 'retention_follow_up', 'q_service_westport');
  const usd = (v: unknown) => `$${Math.round(Number(v)).toLocaleString('en-US')}`;
  await c.query(`INSERT INTO esp_com_items ${REF_COLUMNS} VALUES ?`, [all.map((x) => ref('retention_follow_up', Number(x.party_id), `${usd(x.balance)} certificate matures ${day(x.maturity_date)}. Called before maturity with the renewal offer.`, 'Done', 'High', sender, queue, null, '2026-08-14', '2026-08-21'))]);
  return `${all.length} August retention calls (${kept.length} of their certificates rolled over)`;
}

/**
 * E3: the members whose certificate closed at maturity. Closed certificates carry no maturity date in
 * the data, so a handful that closed in September or October get the date they closed, and each holder
 * (with no other certificate) an August retention call. These are the ones that left.
 */
async function leavers(c: Conn, sender: [string, string, number | null]) {
  const gone = await q<{ account_id: number; party_id: number; close_date: unknown }>(
    c,
    `SELECT d.account_id, d.party_id, d.close_date FROM cdm_deposit_account d
      WHERE d.deposit_category IN ('Certificates', 'Certificates of Deposit') AND d.close_date BETWEEN '2026-09-05' AND '2026-10-20' AND d.maturity_date IS NULL
        AND (SELECT COUNT(*) FROM cdm_deposit_account o WHERE o.party_id = d.party_id AND o.deposit_category IN ('Certificates', 'Certificates of Deposit')) = 1
        AND NOT EXISTS (SELECT 1 FROM esp_com_items i WHERE i.party_id = d.party_id AND i.type_id = 'retention_follow_up')
      ORDER BY MOD(d.account_id * 17, 1009) LIMIT 7`,
  );
  if (!gone.length) return 'skipped: no certificates closed in September or October';
  const queue = await queueFor(c, 'retention_follow_up', 'q_service_westport');
  // A closed account's balance is zero in the data, so what it held is kept on the call.
  const held = (id: number) => 8_000 + ((id * 131) % 90) * 500;
  const rows: unknown[][] = [];
  for (const g of gone) {
    const amount = held(g.account_id);
    await c.query('UPDATE cdm_deposit_account SET maturity_date = close_date WHERE account_id = ?', [g.account_id]);
    rows.push(ref('retention_follow_up', Number(g.party_id), `$${amount.toLocaleString('en-US')} certificate matures ${day(g.close_date)}. Called before maturity with the renewal offer.`, 'Done', 'High', sender, queue, null, '2026-08-18', '2026-08-25'));
  }
  await c.query(`INSERT INTO esp_com_items ${REF_COLUMNS} VALUES ?`, [rows]);
  return `${gone.length} certificates closed at maturity, each with an August call`;
}

/**
 * The first run gave Suzanne Jackson payroll and payments in the checking-transaction feed. She has no
 * checking account, so her record contradicted itself and the meeting brief said so. This takes back
 * exactly those rows and the alert it raised; nothing the core loaded is touched.
 */
async function suzanneUndo(c: Conn) {
  const [s] = await q<{ party_id: number }>(c, "SELECT party_id FROM cdm_party WHERE first_name = 'Suzanne' AND last_name = 'Jackson' ORDER BY party_id LIMIT 1");
  if (!s) return 'nothing to take back';
  const [feed] = await c.query(
    "DELETE FROM cdm_transaction WHERE party_id = ? AND description IN ('DIRECT DEP HARBORVIEW MEDICAL PAYROLL', 'ACH DEBIT ROCKET MORTGAGE PYMT', 'ACH DEBIT ALLY BANK TRANSFER')",
    [s.party_id],
  );
  const [alert] = await c.query("DELETE FROM cdm_person_alert WHERE party_id = ? AND description = 'Direct deposit from Harborview Medical stopped after 21 Aug'", [s.party_id]);
  return `took back ${(feed as { affectedRows: number }).affectedRows} feed rows and ${(alert as { affectedRows: number }).affectedRows} alert for Suzanne Jackson`;
}

/** Large withdrawals in October, three at Westport, with the alert the core raises and the balance taken down. */
async function withdrawals(c: Conn) {
  const pick = async (westport: boolean, n: number) =>
    q<{ party_id: number; account_id: number; branch_id: number; balance: unknown; account_number: string }>(
      c,
      `SELECT d.party_id, d.account_id, d.branch_id, d.balance, (SELECT MIN(a.account_number) FROM cdm_account a WHERE a.primary_party_id = d.party_id) AS account_number
         FROM cdm_deposit_account d JOIN cdm_party p ON p.party_id = d.party_id JOIN cdm_location l ON l.int_id = p.primary_branch_id
        WHERE d.close_date IS NULL AND d.deposit_category IN ('Share Savings', 'Money Market') AND d.balance BETWEEN 60000 AND 400000 AND l.name ${westport ? '=' : '<>'} 'Westport'
          AND EXISTS (SELECT 1 FROM cdm_account a WHERE a.primary_party_id = d.party_id)
        ORDER BY MOD(d.party_id * 13, 1009) LIMIT ${n}`,
    );
  const picks = [...(await pick(true, 3)), ...(await pick(false, 5))];
  if (!picks.length) return 'skipped: no accounts';
  const [t] = await q<{ n: number }>(c, 'SELECT COALESCE(MAX(txn_id), 0) AS n FROM cdm_share_transaction');
  const [a] = await q<{ n: number }>(c, 'SELECT COALESCE(MAX(alert_id), 0) AS n FROM cdm_account_alert');
  const [type] = await q<{ type_id: number }>(c, "SELECT type_id FROM cdm_alert_type WHERE code = 'LARGE_WITHDRAWAL'");
  if (!type) return 'skipped: no large-withdrawal alert type';
  let txn = Number(t?.n ?? 0);
  let alert = Number(a?.n ?? 0);
  const days = ['2026-10-06', '2026-10-09', '2026-10-13', '2026-10-15', '2026-10-17', '2026-10-20', '2026-10-21', '2026-10-23'];
  for (const [i, p] of picks.entries()) {
    const amount = Math.round(Math.min(Number(p.balance) * 0.6, 18_000 + i * 4_250) / 50) * 50;
    const teller = i % 2 === 0;
    await c.query('INSERT INTO cdm_share_transaction (txn_id, account_id, party_id, posted, code, amount, channel, branch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [++txn, p.account_id, p.party_id, days[i], teller ? 'TLRW' : 'XFER', -amount, teller ? 'Teller' : 'Online', p.branch_id]);
    await c.query('INSERT INTO cdm_account_alert (alert_id, account_number, type_id, description, event_date) VALUES (?, ?, ?, ?, ?)', [++alert, p.account_number, type.type_id, `${teller ? 'Teller withdrawal' : 'Online transfer out'} of $${amount.toLocaleString('en-US')}.00`, days[i]]);
    await c.query('UPDATE cdm_deposit_account SET balance = balance - ? WHERE account_id = ?', [amount, p.account_id]);
  }
  return `${picks.length} large withdrawals`;
}

/**
 * The seed dates its open referrals months back, so by now they read "123 days late". Those more than
 * two weeks past due move so that each is 1 to 9 days late, their history moving with them. Closed
 * referrals keep their dates, and so do the calls about certificates, whose dates the renewals count.
 * A history that would run past today is drawn in to fit, in the same order.
 */
async function referralsFresh(c: Conn) {
  // Days to work a referral, by priority, as DI counts its due date.
  const due = "CASE priority WHEN 'Urgent' THEN 1 WHEN 'High' THEN 2 WHEN 'Low' THEN 10 ELSE 5 END";
  const stale = await q<{ com_id: number; shift: number }>(
    c,
    `SELECT com_id, TIMESTAMPDIFF(SECOND, created_at, DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ((com_id MOD 9) + 1 + ${due}) DAY)) AS shift
       FROM esp_com_items
      WHERE definition = 'referral' AND stage NOT IN ('Sold', 'Product Opened', 'Not Interested', 'Denied', 'Done', 'Expired')
        AND (notes IS NULL OR notes NOT LIKE '%certificate%')
        AND created_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL (14 + ${due}) DAY)`,
  );
  for (const r of stale) {
    const shift = Number(r.shift);
    // How long the history runs after the referral was made, and how much room the new date leaves before now.
    const [h] = await q<{ span: number | null; room: number }>(
      c,
      `SELECT TIMESTAMPDIFF(SECOND, i.created_at, MAX(l.created_at)) AS span, TIMESTAMPDIFF(SECOND, i.created_at, UTC_TIMESTAMP()) - ? - 3600 AS room
         FROM esp_com_items i LEFT JOIN esp_com_lines l ON l.com_id = i.com_id WHERE i.com_id = ? GROUP BY i.com_id, i.created_at`,
      [shift, r.com_id],
    );
    const span = Number(h?.span ?? 0);
    const fit = span > Number(h?.room) ? Math.max(0, Number(h?.room)) / span : 1;
    await c.query('UPDATE esp_com_lines l JOIN esp_com_items i ON i.com_id = l.com_id SET l.created_at = DATE_ADD(i.created_at, INTERVAL ROUND(? + TIMESTAMPDIFF(SECOND, i.created_at, l.created_at) * ?) SECOND) WHERE l.com_id = ?', [shift, fit, r.com_id]);
    await c.query('UPDATE esp_com_items SET created_at = DATE_ADD(created_at, INTERVAL ? SECOND) WHERE com_id = ?', [shift, r.com_id]);
  }
  return `${stale.length} long-overdue referrals moved to the last two weeks`;
}

/**
 * Scenario 2, the stuck applications: the loan system detail DI doesn't hold yet, for four of Ana
 * Ruiz's applications, dated around the 25 October data day. Existing members are used, and nothing is
 * given them that their record contradicts: payroll is already in their transactions, the card
 * payments are already there, and the one dealership payment goes from a checking account they have.
 */
async function stuckApps(c: Conn) {
  await c.query(`CREATE TABLE IF NOT EXISTS lap_credit_policy (loan_category VARCHAR(40) PRIMARY KEY, max_dti DECIMAL(4,1) NOT NULL, rate DECIMAL(5,2) NOT NULL, term_months SMALLINT NOT NULL, consolidation_term_months SMALLINT NOT NULL, payroll_proves_income VARCHAR(12) NOT NULL)`);
  await c.query(`CREATE TABLE IF NOT EXISTS cdm_loan_app_detail (application_id INT PRIMARY KEY, monthly_income DECIMAL(12,2) NULL, monthly_debt DECIMAL(12,2) NULL, rate DECIMAL(5,2) NULL, term_months SMALLINT NULL, conditionally_approved DATE NULL, approval_expires DATE NULL)`);
  await c.query(`CREATE TABLE IF NOT EXISTS cdm_loan_app_condition (condition_id INT AUTO_INCREMENT PRIMARY KEY, application_id INT NOT NULL, label VARCHAR(120) NOT NULL, requested_on DATE NOT NULL, times_opened SMALLINT NOT NULL, last_opened_on DATE NULL, received_on DATE NULL, KEY ix_cond_app (application_id))`);
  await c.query(`CREATE TABLE IF NOT EXISTS cdm_loan_app_signal (signal_id INT AUTO_INCREMENT PRIMARY KEY, application_id INT NOT NULL, signal_date DATE NOT NULL, kind VARCHAR(24) NOT NULL, detail VARCHAR(200) NOT NULL, source VARCHAR(60) NOT NULL, KEY ix_sig_app (application_id))`);
  await c.query(`CREATE TABLE IF NOT EXISTS cdm_credit_tradeline (tradeline_id INT AUTO_INCREMENT PRIMARY KEY, party_id INT NOT NULL, creditor VARCHAR(60) NOT NULL, kind VARCHAR(20) NOT NULL, balance DECIMAL(12,2) NOT NULL, apr DECIMAL(5,2) NOT NULL, monthly_payment DECIMAL(10,2) NOT NULL, reported_on DATE NOT NULL, KEY ix_trade_party (party_id))`);
  await c.query(`CREATE TABLE IF NOT EXISTS cdm_party_address_history (history_id INT AUTO_INCREMENT PRIMARY KEY, party_id INT NOT NULL, source VARCHAR(12) NOT NULL, street VARCHAR(80) NOT NULL, city VARCHAR(40) NOT NULL, zip CHAR(5) NOT NULL, effective_on DATE NOT NULL, KEY ix_addrh_party (party_id))`);
  await c.query(`CREATE TABLE IF NOT EXISTS lap_outcome (outcome_id INT AUTO_INCREMENT PRIMARY KEY, application_id INT NOT NULL, outcome VARCHAR(24) NOT NULL, lender_type VARCHAR(30) NULL, note VARCHAR(300) NULL, recorded_by VARCHAR(80) NOT NULL, recorded_on DATE NOT NULL, approval_id VARCHAR(48) NOT NULL, UNIQUE KEY ux_outcome (approval_id), KEY ix_outcome_app (application_id))`);
  const [db] = await q<{ d: string }>(c, 'SELECT DATABASE() AS d');
  await c.query(`GRANT INSERT ON \`${db!.d}\`.\`lap_outcome\` TO 'dinext'@'%'`);

  // The limits a counteroffer is worked out from. The credit policy owner has not confirmed that
  // payroll deposits can stand in for pay stubs, so DI says "if policy allows".
  await c.query('INSERT IGNORE INTO lap_credit_policy (loan_category, max_dti, rate, term_months, consolidation_term_months, payroll_proves_income) VALUES ?', [[
    ['Auto', 50, 7.49, 60, 60, 'unconfirmed'], ['Personal', 45, 10.9, 36, 60, 'unconfirmed'], ['Credit Card', 45, 17.9, 36, 60, 'unconfirmed'], ['Consumer', 45, 10.9, 36, 60, 'unconfirmed'],
  ]]);

  // Why earlier applications were withdrawn, so lost loans have reasons to learn from.
  const gone = await q<{ application_id: number; decided_date: unknown }>(c, "SELECT application_id, decided_date FROM cdm_loan_application WHERE status_code = 'WITHDRAWN' AND is_duplicate = 0 AND decided_date >= '2026-07-01'");
  const reason = (id: number) => (id % 10 < 5 ? ['financed_elsewhere', id % 10 < 3 ? 'Dealer' : 'Another lender'] : id % 10 < 7 ? ['not_reached', null] : ['withdrawn', null]);
  if (gone.length) {
    await c.query('INSERT IGNORE INTO lap_outcome (application_id, outcome, lender_type, note, recorded_by, recorded_on, approval_id) VALUES ?', [gone.map((g) => { const [o, l] = reason(g.application_id); return [g.application_id, o, l, null, 'Loan system history', day(g.decided_date), `demo-lap-${g.application_id}`]; })]);
  }

  const app = async (id: number, product: RegExp) => {
    const [a] = await q<{ party_id: number; product: string; owner_employee_id: number }>(c, 'SELECT party_id, product, owner_employee_id FROM cdm_loan_application WHERE application_id = ?', [id]);
    return a && Number(a.owner_employee_id) === 1 && product.test(a.product) ? a : null;
  };
  const done: string[] = [];

  // 1. Jamie Russell: conditionally approved, pay stubs asked for and opened, then a dealer's inquiry.
  const jamie = await app(1769, /auto/i);
  if (jamie) {
    await c.query("UPDATE cdm_loan_app_hold SET hold_code = 'INCOME_DOCS' WHERE application_id = 1769");
    await c.query("REPLACE INTO cdm_loan_app_detail VALUES (1769, NULL, NULL, 7.49, 60, '2026-10-21', '2026-11-20')");
    await c.query("INSERT INTO cdm_loan_app_condition (application_id, label, requested_on, times_opened, last_opened_on, received_on) VALUES (1769, 'Two recent pay stubs', '2026-10-21', 2, '2026-10-23', NULL)");
    await c.query("INSERT INTO cdm_loan_app_signal (application_id, signal_date, kind, detail, source) VALUES (1769, '2026-10-24', 'credit_inquiry', 'A new auto credit inquiry from Valley Motors', 'Credit report in the loan system')");
    done.push('Jamie Russell');
  }

  // 2. Patricia Lindqvist: referred by underwriting, a little over the debt-to-income limit, with a card at 24%.
  const patricia = await app(2693, /personal/i);
  if (patricia) {
    await c.query('UPDATE cdm_loan_application SET amount = 8000 WHERE application_id = 2693');
    await c.query("REPLACE INTO cdm_loan_app_hold (application_id, hold_code, since_date) VALUES (2693, 'DTI', '2026-10-22')");
    await c.query("REPLACE INTO cdm_loan_app_detail VALUES (2693, 2200, 772, 10.90, 36, NULL, NULL)");
    await c.query("INSERT INTO cdm_loan_app_signal (application_id, signal_date, kind, detail, source) VALUES (2693, '2026-10-22', 'underwriting_refer', 'Referred by underwriting: debt-to-income over the guideline', 'Loan system')");
    await c.query('INSERT INTO cdm_credit_tradeline (party_id, creditor, kind, balance, apr, monthly_payment, reported_on) VALUES (?, ?, ?, ?, ?, ?, ?)', [patricia.party_id, 'Discover Card', 'credit_card', 6500, 24, 195, '2026-10-19']);
    done.push('Patricia Lindqvist');
  }

  // 3. Julian Mendoza: the identity check failed on an address the bureau hasn't caught up with.
  const julian = await app(2531, /card/i);
  if (julian) {
    const [now] = await q<{ street: string; city: string; zip: string }>(c, 'SELECT street, city, zip FROM cdm_party_address WHERE party_id = ?', [julian.party_id]);
    if (now) {
      await c.query('INSERT INTO cdm_party_address_history (party_id, source, street, city, zip, effective_on) VALUES ?', [[
        [julian.party_id, 'core', now.street, now.city, now.zip, '2026-10-04'],
        [julian.party_id, 'bureau', '412 Alder Court', now.city, now.zip, '2019-03-11'],
      ]]);
      await c.query("INSERT INTO cdm_loan_app_signal (application_id, signal_date, kind, detail, source) VALUES (2531, '2026-10-07', 'identity_failed', 'Identity check failed: the address didn’t match', 'Loan system')");
      done.push('Julian Mendoza');
    }
  }

  // 4. Gary Powell: approved, never funded, and a payment to a dealership from their checking two days later.
  const gary = await app(78, /auto/i);
  if (gary) {
    const [from] = await q<{ account_id: number }>(c, "SELECT t.account_id FROM cdm_transaction t JOIN cdm_deposit_account d ON d.account_id = t.account_id WHERE t.party_id = ? AND d.close_date IS NULL AND d.deposit_category LIKE '%Checking%' LIMIT 1", [gary.party_id]);
    await c.query("UPDATE cdm_loan_application SET funded_date = NULL, expected_close = NULL, status_detail = 'Approved, not yet funded' WHERE application_id = 78");
    await c.query("REPLACE INTO cdm_loan_app_detail VALUES (78, NULL, NULL, 7.49, 60, NULL, '2026-11-06')");
    if (from) {
      const [t] = await q<{ n: number }>(c, 'SELECT COALESCE(MAX(txn_id), 0) AS n FROM cdm_transaction');
      await c.query("INSERT INTO cdm_transaction (txn_id, account_id, party_id, post_date, amount, txn_type, description, counterparty) VALUES (?, ?, ?, '2026-10-11', -2000, 'ACH', 'ACH DEBIT RIVERSIDE AUTO GROUP DEPOSIT', 'RIVERSIDE AUTO GROUP')", [Number(t!.n) + 1, from.account_id, gary.party_id]);
      await c.query("INSERT INTO cdm_loan_app_signal (application_id, signal_date, kind, detail, source) VALUES (78, '2026-10-11', 'dealer_payment', '$2,000 paid from checking to Riverside Auto Group', 'Checking transactions')");
    }
    done.push('Gary Powell');
  }
  return `${done.length} stuck applications (${done.join(', ')}), ${gone.length} withdrawal reasons`;
}

const admin = process.env.DI_DB_ADMIN_URL ?? ADMIN_DB_URL;
for (const t of TENANTS) {
  const c = await mysql.createConnection({ uri: `${admin.replace(/\/+$/, '')}/${t.schema}`, ...dbSsl() }).catch(() => null);
  if (!c) {
    console.log(`${t.schema}: not here, skipped`);
    continue;
  }
  try {
    console.log(`${t.schema}:`);
    await c.query('CREATE TABLE IF NOT EXISTS meta_patch (patch_id VARCHAR(40) PRIMARY KEY, applied_at DATETIME NOT NULL, note VARCHAR(200) NULL)');
    const cu = t.institutionType === 'credit_union';
    if (await has(c, 'ops_dq_check')) await once(c, 'p1-rejects', () => rejects(c));
    if (await has(c, 'cmp_campaign')) await once(c, 'p3-control', () => control(c));
    if (await has(c, 'esp_com_items')) await once(c, 'e3-renewals', () => renewals(c, cu ? ['user:9229', 'Dana Lee', null] : ['user:7001', 'Elena Ortiz', null]));
    if (await has(c, 'esp_com_items')) await once(c, 'e3-leavers', () => leavers(c, cu ? ['user:9229', 'Dana Lee', null] : ['user:7001', 'Elena Ortiz', null]));
    if (await has(c, 'esp_com_items')) await once(c, `referrals-fresh-${ago(0)}`, () => referralsFresh(c));
    if (!cu && (await has(c, 'fin_benchmark'))) await once(c, 'fdic-bank-peers-2026-06', () => bankPeers(c));
    if (!cu && (await has(c, 'fin_benchmark'))) await once(c, 'fdic-bank-universe-2026-06', () => fdicUniverse(c));
    if (await has(c, 'hist_deposit_month')) await once(c, 'fdic-sod-2026-06', () => marketDeposits(c));
    if (await has(c, 'hist_deposit_month')) await once(c, 'county-economy-2025', () => countyEconomy(c));
    if (cu) {
      if (await has(c, 'cr_value')) await once(c, 'allowance-ties', () => allowanceTies(c));
      if (await has(c, 'cr_value')) await once(c, 'capital-ties', () => capitalTies(c));
      if (await has(c, 'cr_value')) await once(c, 'nw-demo-data', () => netWorthDemoData(c));
      if (await has(c, 'fin_benchmark')) await once(c, 'nw-ncua-peers-2026-06', () => netWorthPeers(c));
      if (await has(c, 'fin_benchmark')) await once(c, 'ncua-scorecard-peers-2026-06', () => scorecardPeers(c));
      if (await has(c, 'fin_peer_quarter')) await once(c, 'peer-group', () => peerGroupTable(c));
      if (await has(c, 'fin_peer_quarter')) await once(c, 'ncua-universe-v2-2026-06', () => ncuaUniverse(c));
      if ((await has(c, 'cr_value')) && (await has(c, 'gl_balance_month'))) await once(c, 'gl-borrowing-interest', () => borrowingInterest(c));
      if (await has(c, 'esp_com_items')) await once(c, 's3-sofia-referrals', () => sofia(c));
      if (await has(c, 'esp_com_items')) await once(c, 's3-sofia-recent', () => sofiaRecent(c));
      if (await has(c, 'col_outreach')) await once(c, 'f4-collections', () => collections(c));
      if (await has(c, 'cdm_transaction')) await once(c, 's2-suzanne-undo', () => suzanneUndo(c));
      await once(c, 'large-withdrawals', () => withdrawals(c));
      if (await has(c, 'cdm_loan_app_hold')) await once(c, 'lap-stuck', () => stuckApps(c));
      if (await has(c, 'cal_event')) await once(c, 'tom-user', async () => `${((await c.query("UPDATE cal_event SET owner_user_id = 'emp:2' WHERE owner_user_id = 'user:6002'"))[0] as { affectedRows: number }).affectedRows} appointments moved to emp:2`);
    }
  } finally {
    await c.end();
  }
}
console.log('Demo patch done. Restart the app so it picks up the new tables.');
