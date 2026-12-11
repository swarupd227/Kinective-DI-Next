// The board's scorecard: each headline measure with its actual, this year's plan, the peer median and
// five quarters of trend, from the governed metrics (the 5300 for earnings and capital, month-end
// history for balances, growth and credit quality). A report widget of kind "analysis" names it, so
// the Board report and the Executive dashboard lead with how the institution is doing against plan.
import type { Block, DiTake, TableBlock } from '@dinext/block-schemas';
import type { SemanticService } from '@dinext/semantic';
import { bankPeers, cuPeers, isDefaultPeers, ncuaPeersBeaten, type Pool } from '@dinext/tenant-db';
import { askLink, moduleTable, withRowActions } from './moduleAgent.ts';
import type { ReportAnalyses } from './report.ts';

type Good = 'up' | 'down' | 'target';
interface Line {
  /** A governed metric, or a growth rate worked out from one. */
  key: string;
  label: string;
  metric: string;
  growth?: boolean;
  good: Good;
  places: number;
}

const CU: Line[] = [
  { key: 'return_on_assets', label: 'Return on assets', metric: 'return_on_assets', good: 'up', places: 2 },
  { key: 'net_interest_margin', label: 'Net interest margin', metric: 'net_interest_margin', good: 'up', places: 2 },
  { key: 'efficiency_ratio', label: 'Efficiency ratio', metric: 'efficiency_ratio', good: 'down', places: 1 },
  { key: 'net_worth_ratio', label: 'Net worth ratio', metric: 'net_worth_ratio', good: 'up', places: 2 },
  { key: 'loan_growth', label: 'Loan growth, 12 months', metric: 'loan_balance', growth: true, good: 'up', places: 1 },
  { key: 'deposit_growth', label: 'Share growth, 12 months', metric: 'deposit_balance', growth: true, good: 'up', places: 1 },
  { key: 'member_growth', label: 'Member growth, 12 months', metric: 'member_count', growth: true, good: 'up', places: 1 },
  { key: 'loan_to_share_ratio', label: 'Loan-to-share', metric: 'loan_to_share_ratio', good: 'target', places: 1 },
  { key: 'delinquency_ratio_60_plus', label: 'Delinquency 60+', metric: 'delinquency_ratio_60_plus', good: 'down', places: 2 },
  { key: 'net_charge_off_ratio', label: 'Net charge-offs to average loans', metric: 'net_charge_off_ratio', good: 'down', places: 2 },
];
const BANK: Line[] = [
  { key: 'return_on_assets', label: 'Return on assets', metric: 'return_on_assets', good: 'up', places: 2 },
  { key: 'net_interest_margin', label: 'Net interest margin', metric: 'net_interest_margin', good: 'up', places: 2 },
  { key: 'efficiency_ratio', label: 'Efficiency ratio', metric: 'efficiency_ratio', good: 'down', places: 1 },
  { key: 'net_worth_ratio', label: 'Tier 1 leverage ratio', metric: 'net_worth_ratio', good: 'up', places: 2 },
  { key: 'loan_growth', label: 'Loan growth, 12 months', metric: 'loan_balance', growth: true, good: 'up', places: 1 },
  { key: 'deposit_growth', label: 'Deposit growth, 12 months', metric: 'deposit_balance', growth: true, good: 'up', places: 1 },
  { key: 'member_growth', label: 'Customer growth, 12 months', metric: 'member_count', growth: true, good: 'up', places: 1 },
  { key: 'loan_to_share_ratio', label: 'Loan-to-deposit', metric: 'loan_to_share_ratio', good: 'target', places: 1 },
  { key: 'delinquency_ratio_60_plus', label: 'Delinquency 60+', metric: 'delinquency_ratio_60_plus', good: 'down', places: 2 },
  { key: 'net_charge_off_ratio', label: 'Net charge-offs to average loans', metric: 'net_charge_off_ratio', good: 'down', places: 2 },
];

const fmt = (n: number | null, places: number) => (n === null || !Number.isFinite(n) ? '—' : `${n.toFixed(places)}%`);
const quarterStart = (monthEnd: string, back: number) => {
  const d = new Date(`${monthEnd.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 3 * back - 2);
  return d.toISOString().slice(0, 7);
};

export interface ScorecardRow {
  /** The benchmark key, such as return_on_assets or loan_growth. */
  key: string;
  good: 'up' | 'down' | 'target';
  label: string;
  actual: number | null;
  plan: number | null;
  peer: number | null;
  trend: (number | null)[];
  /** The quarter end of each trend value. */
  ends?: string[];
  vsPlan: 'Ahead' | 'Behind' | 'On plan' | '—';
  vsPeer: 'Better' | 'Worse' | 'In line' | 'Higher' | 'Lower' | '—';
  places: number;
  /** The percent of NCUA peers the figure does better than; null where there is no such comparison. */
  beats?: number | null;
}

/** Ahead or behind, honouring which way is good. A target (loan-to-share) is on plan within 2 points. */
const versus = (actual: number | null, ref: number | null, good: Good, places: number) => {
  if (actual === null || ref === null) return 0;
  const gap = Number(actual.toFixed(places)) - Number(ref.toFixed(places));
  if (good === 'target') return Math.abs(gap) <= 2 ? 0 : -1;
  if (gap === 0) return 0;
  return (good === 'up' ? gap > 0 : gap < 0) ? 1 : -1;
};

/** Within 3 in the last digit shown (0.03 for two decimals, 0.3 for one) of a peer median reads "In line", whichever side it falls. */
export const PEER_HAIR = 0.03;
export const peerHair = (places: number) => (places >= 2 ? PEER_HAIR : PEER_HAIR * 10);
export const besidePeers = (actual: number | null, peer: number | null, good: 'up' | 'down', places: number) => {
  if (actual === null || peer === null) return 0;
  const gap = Number(actual.toFixed(places)) - Number(peer.toFixed(places));
  // The small allowance keeps 0.73 against 0.70 inside the hair despite floating point.
  if (Math.abs(gap) <= peerHair(places) + 1e-9) return 0;
  return (good === 'up' ? gap > 0 : gap < 0) ? 1 : -1;
};

/** Under the scorecard's title. A block's subtitle holds 200 characters, whichever peer group is named. */
export const scorecardNote = (peers: string, filer: 'NCUA' | 'FDIC' = 'NCUA') => `Plan: 2026 budget. Peers: ${peers}, Q2 2026 ${filer} medians. ±3 in the last digit is In line. Trend: 5 quarters, oldest first. Ours: demo data.`.slice(0, 200);

/** The take's headline holds 300 characters: name as many behind-plan measures as fit, then count the rest. */
export const scorecardHeadline = (ahead: number, judged: number, better: number, peered: number, behind: string[]) => {
  const lead = `On or ahead of plan on ${ahead} of ${judged} measures, and in line with or better than peers on ${better} of ${peered}.`;
  if (!behind.length) return lead;
  for (let n = Math.min(behind.length, 6); n >= 1; n--) {
    const text = `${lead} Behind plan: ${behind.slice(0, n).join('; ')}${behind.length > n ? `; and ${behind.length - n} more` : ''}.`;
    if (text.length <= 300) return text;
  }
  return `${lead} Behind plan on ${behind.length} measures.`;
};

export async function boardScorecard(svc: SemanticService, pool: Pool, institutionType: 'credit_union' | 'bank') {
  const lines = institutionType === 'bank' ? BANK : CU;
  const [bench] = (await pool.query('SELECT kind, metric, value, source FROM fin_benchmark').catch(() => [[]])) as [{ kind: string; metric: string; value: number; source: string }[]];
  const ref = (kind: string, key: string) => {
    const b = bench.find((x) => x.kind === kind && x.metric === key);
    return b ? Number(b.value) : null;
  };
  const end = svc.build.latestMonthEnd;
  const time = { grain: 'quarter' as const, from: quarterStart(end, 4), to: end.slice(0, 7) };
  const ctx = { canViewSql: false };
  const peerSet = institutionType === 'bank' ? bankPeers : cuPeers;
  const saved = (await peerSet.saved(pool)).definition;
  // A credit union's default group has its ranks worked out ahead; any other group is ranked here.
  const group = institutionType === 'credit_union' && isDefaultPeers(saved) ? null : peerSet.members(saved);
  const rows: ScorecardRow[] = [];
  for (const l of lines) {
    let trend: (number | null)[] = [];
    let actual: number | null = null;
    try {
      const r = await svc.query({ metrics: [l.metric], time }, ctx);
      const values = r.rows.map((x) => (x[l.metric] === null || x[l.metric] === undefined ? null : Number(x[l.metric])));
      if (l.growth) {
        const first = values[0];
        const last = values.at(-1);
        actual = first && last ? ((last - first) / first) * 100 : null;
        // Growth on the year to each quarter-end isn't available before the history starts; show the balance path instead.
        trend = [];
      } else {
        trend = values;
        actual = values.at(-1) ?? null;
      }
    } catch {
      actual = null;
    }
    const plan = ref('plan', l.key);
    const peer = ref('peer', l.key);
    const p = versus(actual, plan, l.good, l.places);
    const q = l.good === 'target' ? versus(actual, peer, l.good, l.places) : besidePeers(actual, peer, l.good, l.places);
    // A rank only beside a median that came from regulators' filings; a target has no better direction.
    const ranked = actual !== null && l.good !== 'target' && bench.some((x) => x.kind === 'peer' && x.metric === l.key && /NCUA 5300|FDIC Call Report/.test(x.source));
    const shown = ranked ? Number(actual!.toFixed(l.places)) : 0;
    const beats = !ranked ? null : group ? peerSet.beaten(group, l.key, shown, l.good as 'up' | 'down') : ncuaPeersBeaten(l.key, shown, l.good as 'up' | 'down');
    const ends = trend.map((_, i) => new Date(Date.UTC(Number(end.slice(0, 4)), Number(end.slice(5, 7)) - 3 * (trend.length - 1 - i), 0)).toISOString().slice(0, 10));
    rows.push({ beats, key: l.key, good: l.good, label: l.label, actual, plan, peer, trend, ends, places: l.places,vsPlan: actual === null || plan === null ? '—' : p > 0 ? 'Ahead' : p < 0 ? 'Behind' : 'On plan', vsPeer: actual === null || peer === null ? '—' : l.good === 'target' ? (q === 0 ? 'In line' : actual > peer ? 'Higher' : 'Lower') : q > 0 ? 'Better' : q < 0 ? 'Worse' : 'In line' });
  }
  const ahead = rows.filter((r) => r.vsPlan === 'Ahead' || r.vsPlan === 'On plan').length;
  const judged = rows.filter((r) => r.vsPlan !== '—').length;
  const better = rows.filter((r) => r.vsPeer === 'Better' || r.vsPeer === 'In line').length;
  const peered = rows.filter((r) => r.vsPeer === 'Better' || r.vsPeer === 'In line' || r.vsPeer === 'Worse').length;
  const behind = rows.filter((r) => r.vsPlan === 'Behind');
  const headline = scorecardHeadline(ahead, judged, better, peered, behind.map((b) => `${b.label.toLowerCase().replace(/, 12 months$/, '')} (${fmt(b.actual, b.places)} vs ${fmt(b.plan, b.places)})`));
  return { rows, headline, behind, asOf: end, peers: peerSet.label(saved) };
}

/** What drives each board measure (E5): the answers to open when it is behind plan. */
const DRIVERS: Record<string, { label: string; ask: string }[]> = {
  return_on_assets: [{ label: 'Profit by product', ask: 'Which products are most profitable?' }, { label: 'Short of plan in dollars', ask: 'Are we short of plan in dollars?' }],
  net_interest_margin: [{ label: 'Why interest income changed', ask: 'Why did net interest income change?' }, { label: 'Rates to change', ask: 'Which deposit rates should we change?' }],
  efficiency_ratio: [{ label: 'Profit by branch', ask: 'Which branches contribute the most?' }],
  loan_growth: [{ label: 'What will close', ask: 'What will close in the next 30 days?' }, { label: 'Loans by category', ask: 'Show loan balances by category' }],
  deposit_growth: [{ label: 'Certificates at risk', ask: 'Which certificates mature in the next 30 days and are at risk?' }, { label: 'Rates to change', ask: 'Which deposit rates should we change?' }],
  member_growth: [{ label: 'Why members leave', ask: 'Why are members leaving?' }],
  loan_to_share_ratio: [{ label: 'Loans by category', ask: 'Show loan balances by category' }],
  delinquency_ratio_60_plus: [{ label: 'What drives it', ask: 'What drives our delinquency?' }],
  net_charge_off_ratio: [{ label: 'Charge-offs', ask: 'Which loans were charged off this year?' }],
};
export function boardAnalyses(svc: SemanticService, pool: Pool, institutionType: 'credit_union' | 'bank'): ReportAnalyses {
  return {
    keys: ['board.scorecard'],
    async run(_key, runId): Promise<{ block: Block; take?: DiTake }> {
      const s = await boardScorecard(svc, pool, institutionType);
      // Eight columns with the row's next step: each says how narrow it may go, so the table fits a laptop
      // screen, and on a narrower one the measure stays in view while the rest scrolls.
      const cols: TableBlock['data']['columns'] = [
        { field: 'measure', headerName: 'Measure', type: 'text', width: 150, pinned: 'left' },
        { field: 'actual', headerName: 'Actual', type: 'text', width: 72 },
        { field: 'plan', headerName: 'Plan', type: 'text', width: 72 },
        { field: 'vsPlan', headerName: 'Against plan', type: 'text', width: 82 },
        { field: 'peer', headerName: 'Peer median', type: 'text', width: 78 },
        // The rank sits with the verdict: a column of its own pushed the table off a desktop screen.
        { field: 'vsPeer', headerName: s.rows.some((r) => r.beats != null) ? 'Vs peers (% we beat)' : 'Against peers', type: 'text', width: 96 },
        { field: 'trend', headerName: 'Trend', type: 'text', width: 118 },
      ];
      const block = moduleTable(
        { agent: 'Report Builder', sources: [{ kind: 'table', label: institutionType === 'bank' ? 'The Call Report, month-end history and the 2026 plan' : 'The 5300, month-end history and the 2026 plan', ref: 'table:fin_benchmark' }] },
        'Scorecard against plan and peers',
        runId,
        'board.scorecard',
        cols,
        s.rows.map((r) => ({ measure: r.label, actual: fmt(r.actual, r.places), plan: fmt(r.plan, r.places), vsPlan: r.vsPlan, peer: fmt(r.peer, r.places), vsPeer: r.beats == null ? r.vsPeer : `${r.vsPeer} (${r.beats}%)`, trend: r.trend.length ? r.trend.map((v) => (v === null ? '—' : v.toFixed(r.places))).join(' ') : '—' })),
        `${s.asOf.slice(0, 10)}`,
      );
      const first = s.behind[0];
      // A measure behind plan opens what drives it (E5).
      const acted = withRowActions(block, s.rows.map((r) => (r.vsPlan === 'Behind' && DRIVERS[r.key] ? { actions: DRIVERS[r.key]!.map((d) => ({ label: d.label, link: askLink(d.ask) })) } : undefined)));
      return {
        block: { ...acted, subtitle: scorecardNote(s.peers, institutionType === 'bank' ? 'FDIC' : 'NCUA') } as Block,
        take: { headline: s.headline, action: first ? { label: `Why is ${first.label.toLowerCase().replace(/, 12 months$/, '')} behind plan?`, ask: `Why is ${first.label.toLowerCase().replace(/, 12 months$/, '')} behind plan?` } : { label: 'What changed since last quarter?', ask: 'What changed since last quarter-end?' } },
      };
    },
  };
}
