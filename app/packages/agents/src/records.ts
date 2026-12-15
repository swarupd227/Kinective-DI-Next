// Drill to records: "Show the loans behind delinquency 60+ at Eastgate" lists the loans, accounts or
// members a metric counts, under the same filters and the person's purview, largest first. Every
// table, chart and tile built from such a metric offers it, so any number leads to its records.
import { z } from 'zod';
import { CoreError } from '@dinext/di-core';
import type { SemanticService } from '@dinext/semantic';
import { askLink, moduleTable, withRowActions, withTableActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';

const NO_ACCESS = 'Listing the records behind a number isn’t part of your DI access.';
const guard = (ctx: ModuleContext) => {
  if (!ctx.modules.includes('records')) throw new CoreError('NO_ACCESS', NO_ACCESS);
};
const usd = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : `$${Math.round(n).toLocaleString('en-US')}`);
/** Dimensions a request may name by value: "at Eastgate", "for auto loans". */
const NAMED = ['branch', 'region', 'loan_category', 'deposit_category', 'segment', 'delinquency_bucket', 'origination_channel'];

/** The words that ask for the records behind a figure. */
export const RECORDS_REQUEST = /\b(show|list|give)( me)?( the| all)? (loans|accounts|members|customers|records|certificates)( that are| that make up)? (behind|making up|in)\b/i;

/** "Show the loans in direct auto at Eastgate", as the answers' branch rows ask it. */
export const LISTED_REQUEST = /^\s*show the (loans|accounts) in [a-z ()]+ at [a-z][a-z .'-]*?[.?]?\s*$/i;

/** The metric and filters a request names, from the governed catalog: the longest label or synonym wins. */
export function parseRecordsRequest(svc: SemanticService, text: string) {
  const after = text.replace(/^.*?\b(behind|making up|make up)\b/i, '').toLowerCase();
  const t = ` ${after.replace(/[^a-z0-9+% -]/g, ' ')} `;
  let best: { metric: string; len: number } | null = null;
  for (const [name, m] of Object.entries(svc.model.metrics)) {
    if (!svc.recordKind(name)) continue;
    const words = [m.label.replace(/\s*\(.*\)$/, ''), ...(m.synonyms ?? [])].map((w) => w.toLowerCase());
    for (const w of words) if (w.length > 2 && t.includes(` ${w} `) && (!best || w.length > best.len)) best = { metric: name, len: w.length };
  }
  if (!best && /delinquen|past due|60\+/.test(t)) best = { metric: 'delinquency_ratio_60_plus', len: 0 };
  // "Show the loans in first mortgages at Eastgate": what is asked for says which balance it is.
  const listed = /\b(loans|accounts|certificates) in\b/i.exec(text)?.[1]?.toLowerCase();
  if (listed) best = { metric: listed === 'loans' ? 'loan_balance' : 'deposit_balance', len: 0 };
  // "Cards and personal loans" is the one name for those two products, and means both.
  const said = after.replace(/(?<!credit )\bcards and personal\b/, 'credit cards and personal');
  const filters = NAMED.flatMap((d) => {
    const values = (svc.dimensionValues[d] ?? []).filter((v) => new RegExp(`\\b${v.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`).test(said));
    return values.length ? [{ dimension: d, values }] : [];
  });
  return { metric: best?.metric ?? null, filters };
}

/** What a list of one product's records is called: "first mortgages", "certificates", "indirect auto loans". */
const LOANS_CALLED: Record<string, string> = { Mortgage: 'first mortgages', Auto: 'auto loans', Business: 'business loans', HELOC: 'home equity loans', 'Credit Card': 'credit card loans', Personal: 'personal loans' };
function listedName(kind: string, filters: { dimension: string; values: string[] }[]) {
  const of = (d: string) => filters.find((f) => f.dimension === d)?.values ?? [];
  const categories = of(kind === 'loans' ? 'loan_category' : 'deposit_category');
  if (!categories.length) return null;
  if (kind === 'loans') {
    if (categories.includes('Credit Card') && categories.includes('Personal')) return 'cards and personal loans';
    const channel = of('origination_channel');
    if (categories.join() === 'Auto' && channel.length === 1) return `${channel[0]!.toLowerCase()} auto loans`;
    return categories.length === 1 ? (LOANS_CALLED[categories[0]!] ?? `${categories[0]!.toLowerCase()} loans`) : null;
  }
  if (categories.length !== 1) return null;
  const c = categories[0]!;
  return /certificate/i.test(c) ? 'certificates' : `${c === 'IRA' ? c : c.toLowerCase()} accounts`;
}

/**
 * How narrow each column of a product's list may go, in pixels: the others only as wide as what they hold, so
 * a name with its masked number (“Albert Richardson (…6947)”) stays on one line beside the panel.
 */
const LIST_WIDTHS: Record<string, number> = { id: 70, member: 214, category: 80, balance: 88, rate: 70, credit: 64, ltv: 60, days_past_due: 56 };

/** Opens a member's record from a row: the record's page, by the member's party id. */
export type MemberLink = (partyId: number) => string;

export function recordsModule(svc: SemanticService, memberLink: MemberLink | null = null): ModuleSpec {
  const spec: ModuleSpec = {
    id: 'records',
    prefix: 'rec',
    agent: 'Records',
    request: RECORDS_REQUEST,
    // The product and branch are all in the words, and a model has added filters the figure can't take.
    exact: LISTED_REQUEST,
    noAccess: NO_ACCESS,
    sources: [{ kind: 'table', label: 'Loans, accounts and members', ref: 'table:cdm_loan' }],
    prompt: ({ tenant, user, title }) => `You are the Records agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) asks for the loans, accounts or members behind a figure. Call rec_list with the governed metric name and any filters (dimension and values), such as delinquency_ratio_60_plus with branch Eastgate. Loans by product or branch are loan_balance, and share or deposit accounts are deposit_balance. Records follow the same definition as the figure and the person's purview. You only read.`,
    plan: (text) => {
      const p = parseRecordsRequest(svc, text);
      if (!p.metric) return { say: 'Which figure? For example, “Show the loans behind delinquency 60+ at Eastgate” or “Show the accounts behind certificates maturing in 90 days”.' };
      return { tool: 'rec_list', args: { metric: p.metric, filters: p.filters, limit: 50 } };
    },
    tools: [
      {
        name: 'rec_list',
        description: 'The loans, accounts or members a governed metric counts, with filters by dimension value, largest first: count, total balance and the records.',
        input: z.object({ metric: z.string().min(2).max(60), filters: z.array(z.object({ dimension: z.string().max(40), values: z.array(z.string().max(60)).min(1).max(10) })).max(4).default([]), limit: z.number().int().min(1).max(200).default(50) }).strict(),
        run: async (a: { metric: string; filters: { dimension: string; values: string[] }[]; limit: number }, ctx) => {
          guard(ctx);
          // A figure named by its label ("total_share_balance") is the metric with that label.
          const metric = svc.model.metrics[a.metric] ? a.metric : (parseRecordsRequest(svc, `behind ${a.metric.replace(/_/g, ' ')}`).metric ?? a.metric);
          const r = await svc.records({ metric, filters: a.filters, limit: a.limit }, { purviewBranches: ctx.purviewBranches, memberDetails: ctx.modules.includes('records-members') });
          const where = r.conditions.slice(1).map((c) => c.replace(/^.* is /, '')).join(', ');
          const noun = r.kind === 'members' ? (svc.model.institutionType === 'bank' ? 'customers' : 'members') : r.kind;
          const first = r.rows[0];
          const branch = a.filters.find((f) => f.dimension === 'branch')?.values;
          // One product's balance reads as what it is, "Eastgate holds 924 certificates", not as a measure and a filter.
          const named = /^(loan|deposit)_balance$/.test(metric) && r.kind !== 'members' ? listedName(r.kind, a.filters) : null;
          const money = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : usd(n));
          const lead = named && r.count
            ? `**${branch?.length === 1 ? `${branch[0]} holds ${r.count.toLocaleString('en-US')} ${named}` : `${r.count.toLocaleString('en-US')} ${named}`}, ${money(r.total ?? 0)}.**${first ? ` The largest is ${first.member}’s, ${usd(Number(first.balance))}${r.kind === 'loans' && Number(first.days_past_due) ? `, ${first.days_past_due} days past due` : ''}.` : ''}${r.count > r.rows.length ? ` Showing the ${r.rows.length} largest.` : ''}`
            : r.count
            ? `**${r.count.toLocaleString('en-US')} ${noun}**${where ? ` (${where})` : ''} make up ${r.label.toLowerCase()}${r.total !== null ? `, **${usd(r.total)}** in all` : ''}.${first && r.kind !== 'members' ? ` The largest is ${first.member}’s ${/^(IRA|HELOC)$/.test(String(first.category)) ? first.category : String(first.category).toLowerCase()} ${r.kind === 'loans' ? 'loan' : 'account'}, ${usd(Number(first.balance))}${r.kind === 'loans' && Number(first.days_past_due) ? `, ${first.days_past_due} days past due` : ''}.` : ''}${r.count > r.rows.length ? ` Showing the ${r.rows.length} largest.` : ''}`
            : `No ${noun} make up ${r.label.toLowerCase()}${where ? ` for ${where}` : ''}.`;
          const allCols =
            r.kind === 'loans'
              ? [{ field: 'id', headerName: 'Loan', type: 'text' as const }, { field: 'member', headerName: 'Member', type: 'text' as const }, { field: 'branch', headerName: 'Branch', type: 'text' as const }, { field: 'category', headerName: 'Type', type: 'text' as const }, { field: 'balance', headerName: 'Balance', type: 'currency' as const }, { field: 'rate', headerName: 'Rate', type: 'text' as const }, { field: 'credit', headerName: 'Score or rating', type: 'text' as const }, { field: 'ltv', headerName: 'LTV', type: 'text' as const }, { field: 'term', headerName: 'Term', type: 'text' as const }, { field: 'days_past_due', headerName: 'Days past due', type: 'count' as const }, { field: 'opened', headerName: 'Opened', type: 'date' as const }]
              : r.kind === 'accounts'
                ? [{ field: 'id', headerName: 'Account', type: 'text' as const }, { field: 'member', headerName: 'Member', type: 'text' as const }, { field: 'branch', headerName: 'Branch', type: 'text' as const }, { field: 'category', headerName: 'Product', type: 'text' as const }, { field: 'balance', headerName: 'Balance', type: 'currency' as const }, { field: 'rate', headerName: 'Rate', type: 'text' as const }, { field: 'matures', headerName: 'Matures', type: 'date' as const }, { field: 'opened', headerName: 'Opened', type: 'date' as const }]
                : [{ field: 'member', headerName: 'Member', type: 'text' as const }, { field: 'branch', headerName: 'Branch', type: 'text' as const }, { field: 'category', headerName: 'Segment', type: 'text' as const }, { field: 'opened', headerName: 'Joined', type: 'date' as const }];
          // A column that says the same on every row, because the list was asked for by it, is left out.
          const one = (d: string) => a.filters.find((f) => f.dimension === d)?.values.length === 1;
          const cols = allCols.filter((c) => !(r.kind !== 'members' && ((c.field === 'branch' && one('branch')) || (c.field === 'category' && one(r.kind === 'loans' ? 'loan_category' : 'deposit_category')))));
          // A list of one product is read beside the panel, so it keeps to what fits: no column blank on every
          // row, nor the dates and term that the member's record also has.
          const blank = (field: string) => r.rows.every((x) => ['', '—', null, undefined].includes((x as Record<string, unknown>)[field] as string));
          const spare = (field: string) => blank(field) || (r.kind === 'loans' ? field === 'term' || field === 'opened' : field === 'opened' && !blank('matures'));
          const rated = r.rows.filter((x) => String((x as Record<string, unknown>).credit ?? '').startsWith('Rated')).length;
          const shorter: Record<string, string> = { credit: rated === 0 ? 'Score' : rated === r.rows.length ? 'Rating' : 'Score or rating', days_past_due: 'Late' };
          const shown = named && r.count ? cols.filter((c) => !spare(c.field)).map((c) => ({ ...c, headerName: shorter[c.field] ?? c.headerName, ...(LIST_WIDTHS[c.field] ? { width: c.field === 'credit' && rated ? 76 : LIST_WIDTHS[c.field] } : {}) })) : cols;
          const rows = r.rows.map((x) => ({ ...x, id: String(x.id), ...(named && (x as { category?: string }).category === 'Credit Card' ? { category: 'Card' } : {}), ...(x.rate !== undefined ? { rate: `${Number(x.rate).toFixed(2)}%` } : {}) })) as Record<string, string | number>[];
          // Each row opens the member's record, for those who may see members; a past-due loan can go
          // straight to the collections team (D1).
          const names = ctx.modules.includes('records-members');
          const collect = r.kind === 'loans' && ctx.modules.includes('collections');
          const late = r.rows.some((x) => Number(x.days_past_due) >= 30);
          const rowActions = r.rows.map((x, i) => {
            const party = r.partyIds?.[i];
            const actions = collect && Number(x.days_past_due) >= 30 ? [{ label: 'Assign to collections', link: askLink(`Assign loan ${x.id} to collections`) }] : [];
            return { ...(names && memberLink && party ? { link: memberLink(party) } : {}), ...(actions.length ? { actions } : {}) };
          });
          const days = /30/.test(a.metric) ? 30 : 60;
          const scope = `${branch?.length === 1 ? ` at ${branch[0]}` : ''}`;
          const delinquency = /delinquen/.test(a.metric);
          return {
            text: `${lead}${names ? '' : ' Member names are hidden for your access.'}${collect && late ? ' Open a loan to see the member’s record, or send them to the collections team.' : ''}`,
            blocks: [withTableActions(withRowActions(moduleTable(spec, named ? `${named[0]!.toUpperCase()}${named.slice(1)}${branch?.length === 1 ? ` at ${branch[0]}` : ''}` : `${r.label}${where ? `, ${where}` : ''}: the ${noun}`, ctx.runId, 'records.list', shown, rows), rowActions), collect && late && delinquency && r.count ? [{ label: 'Assign them all to collections', ask: `Assign the ${days}+ loans${scope} to collections` }] : [])],
            ...(collect && late && delinquency && r.count ? { suggestions: [`Assign the ${days}+ loans${scope} to collections`, `Is the 60+ delinquency${scope} new loans or older ones?`] } : {}),
          };
        },
      },
    ],
  };
  return spec;
}
