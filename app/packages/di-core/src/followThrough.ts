// Did it work? (persona review F4, E3): after an approved action, what happened next, from the builds
// since. Loans sent to the collections team: how many cured, paid off or were charged off. Retention
// calls on certificates: of those that have matured since the call, how many renewed. Every figure is
// counted here; nothing is claimed before a build has run since the action.
import type { Pool } from '@dinext/tenant-db';

const rows = async <T>(pool: Pool, sql: string, params: unknown[] = []) => (await pool.query(sql, params))[0] as T[];
const day = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);

/** A called member's certificate, and what became of it. */
export interface Renewal {
  partyId: number;
  name: string;
  called: string;
  matures: string;
  amount: number;
  state: 'Renewed' | 'Left' | 'Not matured yet';
}

/** Past due under this many days counts as cured. */
export const CURED_UNDER_DAYS = 30;

export class FollowThroughService {
  constructor(private readonly pool: Pool) {}

  /** The latest completed build: when its data is as of, and the morning after, when a nightly build finishes. */
  private async build() {
    const [b] = await rows<{ as_of: unknown; done: unknown }>(this.pool, "SELECT MAX(as_of_date) AS as_of, DATE_ADD(MAX(as_of_date), INTERVAL 1 DAY) AS done FROM meta_build WHERE state = 'completed'").catch(() => []);
    return { asOf: b?.as_of ? day(b.as_of) : '', finished: b?.done ? day(b.done) : '' };
  }

  /** Loans sent to the collections team (optionally by one person), and where each stands now. */
  async collections(queuedBy?: string) {
    const found = await rows<Record<string, unknown>>(
      this.pool,
      `SELECT o.loan_id, o.queued_by, a.decided_at, l.party_id, l.days_delinquent, l.balance, l.close_date, l.charge_off_date, p.first_name, p.last_name
         FROM col_outreach o JOIN cdm_loan l ON l.loan_id = o.loan_id JOIN cdm_party p ON p.party_id = l.party_id
         LEFT JOIN ai_approvals a ON a.approval_id = o.approval_id
        WHERE (? IS NULL OR o.queued_by = ?) ORDER BY l.balance DESC`,
      [queuedBy ?? null, queuedBy ?? null],
    ).catch(() => []);
    if (!found.length) return null;
    const b = await this.build();
    const sent = found.map((r) => (r.decided_at ? day(r.decided_at) : '')).filter(Boolean).sort()[0] ?? '';
    const items = found.map((r) => {
      const days = Number(r.days_delinquent);
      const state = r.charge_off_date ? 'Charged off' : r.close_date ? 'Paid off' : days < CURED_UNDER_DAYS ? 'Cured' : 'Still past due';
      return { loanId: Number(r.loan_id), partyId: Number(r.party_id), name: `${r.first_name} ${r.last_name}`, balance: Math.round(Number(r.balance)), days, state };
    });
    const count = (s: string) => items.filter((i) => i.state === s).length;
    // A build that finished after the loans were sent is the first that can show a change.
    const buildSince = !!sent && !!b.finished && b.finished > sent;
    return { sent, asOf: b.asOf, buildSince, count: items.length, cured: count('Cured'), paidOff: count('Paid off'), chargedOff: count('Charged off'), still: count('Still past due'), items };
  }

  /**
   * Certificates whose holders got a retention call about them: matured since the call, and renewed or
   * left. Other retention calls (a stopped direct deposit, a high attrition score) aren't counted: no
   * certificate is waiting on them. A call dated after the data counts from the data's own date.
   */
  async renewals() {
    const calls: { party_id: number; called: unknown; first_name: string; last_name: string; notes: string }[] = await rows<{ party_id: number; called: unknown; first_name: string; last_name: string; notes: string }>(
      this.pool,
      `SELECT i.party_id, MIN(i.created_at) AS called, MIN(i.notes) AS notes, p.first_name, p.last_name FROM esp_com_items i JOIN cdm_party p ON p.party_id = i.party_id
        WHERE i.definition = 'referral' AND i.type_id = 'retention_follow_up' AND i.notes LIKE '%certificate%' GROUP BY i.party_id, p.first_name, p.last_name`,
    ).catch(() => []);
    if (!calls.length) return null;
    const b = await this.build();
    const certs = await rows<{ party_id: number; maturity_date: unknown; close_date: unknown; open_date: unknown; balance: unknown }>(
      this.pool,
      "SELECT party_id, maturity_date, close_date, open_date, balance FROM cdm_deposit_account WHERE deposit_category = 'Certificates' AND party_id IN (?)",
      [calls.map((c) => c.party_id)],
    );
    const items = calls.flatMap((c): Renewal[] => {
      const called = day(c.called);
      // A demo run today files calls after the data's date; the certificate is still the data's.
      const anchor = b.asOf && called > b.asOf ? b.asOf : called;
      const mine = certs.filter((x) => Number(x.party_id) === Number(c.party_id));
      // The certificate the call was about: the first to mature from a month before the call on.
      const due = mine.filter((x) => x.maturity_date && day(x.maturity_date) >= plusDays(anchor, -30)).sort((x, y) => day(x.maturity_date).localeCompare(day(y.maturity_date)))[0];
      if (!due) return [];
      const matures = day(due.maturity_date);
      // A closed certificate reads as zero, so one that left is worth what the call recorded.
      const noted = /\$([\d,]+(?:\.\d+)?) certificate/.exec(c.notes ?? '')?.[1];
      const amount = Math.round(Number(due.balance) || Number(noted?.replace(/,/g, '') ?? 0));
      if (matures > b.asOf) return [{ partyId: Number(c.party_id), name: `${c.first_name} ${c.last_name}`, called, matures, amount, state: 'Not matured yet' }];
      // Still open past its maturity: it rolled over. Closed, but another opened around then: moved, still kept.
      const renewed = !due.close_date || mine.some((x) => x !== due && !x.close_date && day(x.open_date) >= plusDays(matures, -7));
      return [{ partyId: Number(c.party_id), name: `${c.first_name} ${c.last_name}`, called, matures, amount, state: renewed ? 'Renewed' : 'Left' }];
    });
    if (!items.length) return null;
    // Results first, those who left ahead of those who stayed, then what is still to come, soonest first.
    const order = { Left: 0, Renewed: 1, 'Not matured yet': 2 } as const;
    items.sort((x, y) => order[x.state] - order[y.state] || (x.state === 'Not matured yet' ? x.matures.localeCompare(y.matures) : y.amount - x.amount));
    const n = (s: string) => items.filter((i) => i.state === s);
    const pending = n('Not matured yet');
    const sum = (s: string) => n(s).reduce((t, i) => t + i.amount, 0);
    return { asOf: b.asOf, calls: items.length, renewed: n('Renewed').length, left: n('Left').length, pending: pending.length, nextMaturity: pending[0]?.matures ?? null, renewedDollars: sum('Renewed'), leftDollars: sum('Left'), items };
  }
}

function plusDays(iso: string, d: number) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
}
