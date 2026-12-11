// Account activity from loan and share transactions (ESP's transaction tables, with codes): fee income
// by type, product and branch, and how people transact, by channel. The last 30 days of transactions.
import type { Pool } from '@dinext/tenant-db';
import { NetWorthDrillService } from './netWorthDrill.ts';
import type { CoreContext } from './referrals.ts';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const scoped = (ctx: CoreContext) => (ctx.purviewBranches ? { sql: ' AND b.name IN (?)', params: [ctx.purviewBranches.length ? ctx.purviewBranches : ['']] } : { sql: '', params: [] as unknown[] });

/** Savings enough that an automatic transfer to checking would likely have covered an overdraft. */
export const SAVINGS_TO_COVER = 500;

export class ActivityService {
  constructor(private readonly pool: Pool) {}

  private async loaded() {
    return rows<{ one: number }>(this.pool, 'SELECT 1 AS one FROM cdm_share_transaction LIMIT 1').then((r) => r.length > 0, () => false);
  }

  /** Fees charged in the period: by fee type, by product and by branch, with how many accounts paid one. One fee type only when `type` is given. */
  async fees(ctx: CoreContext = {}, type?: string) {
    if (!(await this.loaded())) return null;
    const s0 = scoped(ctx);
    const s = type ? { sql: `${s0.sql} AND f.fee_type = ?`, params: [...s0.params, type] } : s0;
    const base = `FROM (SELECT t.account_id, t.party_id, t.amount, c.fee_type, d.branch_id, ap.product_id FROM cdm_share_transaction t JOIN cdm_transaction_code c ON c.code = t.code JOIN cdm_deposit_account d ON d.account_id = t.account_id LEFT JOIN cdm_account_product ap ON ap.account_kind = 'deposit' AND ap.account_id = t.account_id WHERE c.fee_type IS NOT NULL
                   UNION ALL SELECT t.loan_id, t.party_id, t.amount, c.fee_type, l.branch_id, ap.product_id FROM cdm_loan_transaction t JOIN cdm_transaction_code c ON c.code = t.code JOIN cdm_loan l ON l.loan_id = t.loan_id LEFT JOIN cdm_account_product ap ON ap.account_kind = 'loan' AND ap.account_id = t.loan_id WHERE c.fee_type IS NOT NULL) f JOIN cdm_location b ON b.int_id = f.branch_id WHERE 1 = 1${s.sql}`;
    const by = (key: string) => rows<{ k: string | null; n: number; accts: number; amt: unknown }>(this.pool, `SELECT ${key} AS k, COUNT(*) AS n, COUNT(DISTINCT f.account_id) AS accts, -SUM(f.amount) AS amt ${base} GROUP BY k ORDER BY amt DESC`, s.params);
    const [byType, byBranch, byProduct] = await Promise.all([by('f.fee_type'), by('b.name'), by("COALESCE(f.product_id, 'Unknown')")]);
    const [period] = await rows<{ a: unknown; z: unknown }>(this.pool, 'SELECT MIN(posted) AS a, MAX(posted) AS z FROM cdm_share_transaction');
    const d = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
    const map = (list: typeof byType) => list.map((r) => ({ name: r.k ?? 'Other', fees: Number(r.n), accounts: Number(r.accts), amount: Math.round(Number(r.amt) * 100) / 100 }));
    const total = byType.reduce((x, r) => x + Number(r.amt), 0);
    return { from: d(period?.a), to: d(period?.z), total: Math.round(total * 100) / 100, byType: map(byType), byBranch: map(byBranch), byProduct: map(byProduct) };
  }

  /** Who paid one kind of fee at a branch in the period: most fees first, then most in savings. Null when not loaded. */
  async charged(ctx: CoreContext, type: string, branch: string, limit = 25) {
    if (!(await this.loaded())) return null;
    const s = scoped(ctx);
    const found = await rows<{ party_id: number; name: string; n: number; amt: unknown; savings: unknown }>(
      this.pool,
      `SELECT p.party_id, CONCAT(p.first_name, ' ', p.last_name) AS name, COUNT(*) AS n, -SUM(f.amount) AS amt,
              (SELECT COALESCE(SUM(a.balance), 0) FROM cdm_deposit_account a WHERE a.party_id = p.party_id AND a.close_date IS NULL AND a.deposit_category IN ('Share Savings', 'Savings', 'Money Market')) AS savings
       FROM (SELECT t.party_id, t.amount, c.fee_type, d.branch_id FROM cdm_share_transaction t JOIN cdm_transaction_code c ON c.code = t.code JOIN cdm_deposit_account d ON d.account_id = t.account_id
             UNION ALL SELECT t.party_id, t.amount, c.fee_type, l.branch_id FROM cdm_loan_transaction t JOIN cdm_transaction_code c ON c.code = t.code JOIN cdm_loan l ON l.loan_id = t.loan_id) f
       JOIN cdm_location b ON b.int_id = f.branch_id JOIN cdm_party p ON p.party_id = f.party_id
       WHERE f.fee_type = ? AND b.name = ?${s.sql} GROUP BY p.party_id, p.first_name, p.last_name ORDER BY n DESC, savings DESC, p.party_id`,
      [type, branch, ...s.params],
    );
    const [period] = await rows<{ a: unknown; z: unknown }>(this.pool, 'SELECT MIN(posted) AS a, MAX(posted) AS z FROM cdm_share_transaction');
    const d = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
    return {
      from: d(period?.a),
      to: d(period?.z),
      people: found.length,
      total: found.reduce((x, r) => x + Number(r.amt), 0),
      withSavings: found.filter((r) => Number(r.savings) >= SAVINGS_TO_COVER).length,
      members: found.slice(0, limit).map((r) => ({ partyId: r.party_id, name: r.name, fees: Number(r.n), amount: Number(r.amt), savings: Number(r.savings) })),
    };
  }

  /**
   * A credit union's non-interest income: its share of revenue from the latest 5300, and where it came
   * from that quarter by ledger line, with fee income split by kind. Null when not on file.
   */
  async feeIncome() {
    const filed = await rows<{ end: string; income: unknown; nii: unknown; opex: unknown }>(
      this.pool,
      `SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS end, SUM(CASE WHEN code = '117' THEN amount END) AS income,
              SUM(CASE WHEN code = 'IS0010' THEN amount END) AS nii, SUM(CASE WHEN code = '671' THEN amount END) AS opex
       FROM cr_value WHERE code IN ('117', 'IS0010', '671') GROUP BY quarter_end ORDER BY quarter_end DESC LIMIT 1`,
    ).catch(() => []);
    const q = filed[0];
    if (!q || q.income == null || q.nii == null || q.opex == null) return null;
    const annual = (v: unknown) => (Number(v) * 12) / Number(q.end.slice(5, 7));
    const drill = new NetWorthDrillService(this.pool);
    const kinds = await drill.feeKinds(q.end);
    const ledger = await drill.ledger(['4040', '4070', '4080', '4050'], q.end).catch(() => []);
    return { asOf: q.end, income: annual(q.income), revenue: annual(q.nii) + annual(q.income), opex: annual(q.opex), kinds, ledger };
  }

  /** How people transact: count, people and dollars by channel (branch teller, ATM, card, mobile, online, ACH). */
  async channels(ctx: CoreContext = {}) {
    if (!(await this.loaded())) return null;
    const s = scoped(ctx);
    const list = await rows<{ ch: string; n: number; people: number; amt: unknown }>(
      this.pool,
      `SELECT x.channel AS ch, COUNT(*) AS n, COUNT(DISTINCT x.party_id) AS people, SUM(ABS(x.amount)) AS amt FROM (
          SELECT t.channel, t.party_id, t.amount, d.branch_id FROM cdm_share_transaction t JOIN cdm_deposit_account d ON d.account_id = t.account_id WHERE t.channel <> 'System'
          UNION ALL SELECT t.channel, t.party_id, t.amount, l.branch_id FROM cdm_loan_transaction t JOIN cdm_loan l ON l.loan_id = t.loan_id WHERE t.channel <> 'System') x
        JOIN cdm_location b ON b.int_id = x.branch_id WHERE 1 = 1${s.sql} GROUP BY x.channel ORDER BY n DESC`,
      s.params,
    );
    const total = list.reduce((x, r) => x + Number(r.n), 0);
    return list.map((r) => ({ channel: r.ch, transactions: Number(r.n), people: Number(r.people), amount: Math.round(Number(r.amt)), sharePct: total ? Math.round((Number(r.n) / total) * 1000) / 10 : 0 }));
  }
}
