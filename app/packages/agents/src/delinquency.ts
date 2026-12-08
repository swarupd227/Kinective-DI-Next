// Delinquency in depth on the shared module agent: aging buckets, roll rates, vintages, the worst
// segments, the largest delinquent loans and losses. The ratio itself, its trend and "where does it
// come from" stay with Analytics; this agent answers the collections and credit-risk questions.
import { z } from 'zod';
import type { Block, ChartBlock } from '@dinext/block-schemas';
import { CoreError, DQ_BUCKETS, type CollectionsService, type DelinquencyService, type OperationsService } from '@dinext/di-core';
import { aboutPeople, askLink, moduleTable, withRowActions, withTableActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import type { MemberLink } from './records.ts';
import { newBlockId } from './answer.ts';
import { ALLOWANCE, allowanceRequest, allowanceTools } from './allowance.ts';

const NO_ACCESS = 'Delinquency detail isn’t part of your DI access.';
const guard = (ctx: ModuleContext) => {
  if (!ctx.modules.includes('delinquency')) throw new CoreError('NO_ACCESS', NO_ACCESS);
};
/** Money in short: $1.2M, $175K; under a thousand in whole dollars, so nothing reads as "$0K". */
const m = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 999.5 ? `$${Math.round(n / 1e3).toLocaleString('en-US')}K` : `$${Math.round(n)}`);
const p2 = (n: number) => `${n.toFixed(2)}%`;
const p1 = (n: number) => `${n.toFixed(1)}%`;
/** The branch of someone who sees only one, so their answers say which it is. */
const ownBranch = (ctx: ModuleContext) => (ctx.purviewBranches?.length === 1 ? ctx.purviewBranches[0] : undefined);
/** A category inside a sentence: lower case, but HELOC stays an acronym. */
const inWords = (category: string) => category.toLowerCase().replace('heloc', 'HELOC');
const CATEGORY = /\b(auto|mortgage|heloc|home equity|credit cards?|personal|business|consumer|commercial real estate|commercial)\b/i;
const toCategory = (t: string) => {
  const c = CATEGORY.exec(t)?.[1]?.toLowerCase();
  return c ? ({ auto: 'Auto', mortgage: 'Mortgage', heloc: 'HELOC', 'home equity': 'HELOC', 'credit card': 'Credit Card', 'credit cards': 'Credit Card', personal: 'Personal', business: 'Business', consumer: 'Consumer', 'commercial real estate': 'Commercial Real Estate', commercial: 'Commercial & Industrial' } as Record<string, string>)[c] : undefined;
};

/** Charge-offs loan by loan rather than the ratio: which loans, by type, the largest, and recoveries. */
const CHARGE_OFF_DETAIL = /\brecover(y|ies|ed)\b|\b(which|what) loans (were |did we |have we |got )?charged? ?off\b|\bloans? (we )?charged off\b|\bcharge-?offs? (by|per) (loan|category|type|product)|\b(largest|biggest|top) charge-?offs?\b|\bcharge-?offs? (this year|year to date|ytd)\b|\bcharge-?off (detail|list)\b|\bcharge-?offs? and recoveries\b/i;

/** Questions about the net charge-off ratio itself: code answers them word for word, so nothing is added that DI doesn't hold. */
export const LOSS_RATIO =
  /^(?![\s\S]*\b(?:how likely|odds|chances?|probability|likelihood|forecast|predict\w*|simulat\w*|monte|stress\w*|net worth|capital|provision|earnings|net income|roa|scorecard|board report|dashboard|briefing|lineage|come from|define|definition|calculated|by branch|which branch\w*)\b)[\s\S]*?(?:\bnet charge-?offs?\b|\bcharge-?off (?:ratio|rate)\b|\bnco\b|\bdelinquen\w*\b[\s\S]*\bcharge-?offs?\b|\bcharge-?offs?\b[\s\S]*\bdelinquen\w*\b)/i;
const SIDE_BY_SIDE = /delinquen[\s\S]*charge-?off|charge-?off[\s\S]*delinquen|\bmonthly\b|\bby month\b|\bmonth by month\b/i;
const BY_TYPE = /\bby (?:loan )?(?:type|category|product|portfolio)s?\b|\b(?:each|per) (?:loan )?(?:type|category|product|portfolio)\b/i;
const MOVEMENT = /\btrend\w*\b|\bquarters?\b(?![\s\S]*\bplan\b)|\bhistory\b|\bover (?:time|the)\b|\bwhy\b|\bchang\w*|\bmoved?\b|\bdr(?:ove|ives?|iving)\b|\brisen?\b|\brose\b|\b(?:go(?:ne|ing)?|went|come) (?:up|down)\b|\bincreas\w*|\bdecreas\w*|\bfell\b|\bfalling\b/i;

const quarterName = (end: string) => `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${end.slice(0, 4)}`;
const bp = (n: number) => `${n > 0.0005 ? '+' : n < -0.0005 ? '−' : ''}${Math.abs(Math.round(n * 100))} bp`;
const money = (n: number) => (n < 0 ? `−${m(-n)}` : m(n));
/** A loan book's size: $1.20B, or $276M. */
const book = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : `$${Math.round(n / 1e6).toLocaleString('en-US')}M`);
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
/** A loan category as a row or sentence label: Credit card, HELOC. */
const typeName = (c: string) => (c === 'Credit Card' ? 'Credit card' : c);
/** Where a ratio stands against a figure, in words, at the two places both are shown to. */
const against = (actual: number, ref: number) => {
  const gap = Math.round(actual * 100) - Math.round(ref * 100);
  return gap === 0 ? 'level with' : `${Math.abs(gap)} bp ${gap < 0 ? 'below' : 'above'}`;
};

/** What the delinquency agent can act with: the collections team's queue, the staff directory, members' records. */
export interface DelinquencyActions {
  collections?: CollectionsService;
  people?: OperationsService;
  memberLink?: MemberLink | null;
}

/** "Assign the 60+ loans at Eastgate to collections", "assign loan 1234 to collections". */
export const ASSIGN_COLLECTIONS = /\b(?:assign|send|give|hand|queue)\b[^.?!]*\bto (?:the )?collections?\b(?: team| queue)?/i;
/** "Is Eastgate's 60+ new loans or older ones?", "underwriting or collections?" (D2). */
export const NEW_OR_OLDER = /\bnew(?:ly)?\b[^.?!]*\b(?:or|vs\.?|versus|against)\b[^.?!]*\b(?:old|older|existing|seasoned)\b|\bunderwriting or collections\b|\bcollections or underwriting\b|\bnewly (?:60|delinquent|past due)\b|\bnew to 60\b/i;
/** The loans behind a new-or-older figure, as its rows ask for them. */
const GROUP_LOANS = /^show the [\w &]*?loans(?: at ([A-Z][a-z]+))? (that reached 60 days|already 60\+) last quarter(?:, made by (.+?)|, made in (\d{4}))?[.?]?$/i;
const groupAsk = (group: 'new' | 'older', kind: string, at: string, by = '') => `Show the ${kind}loans${at} ${group === 'new' ? 'that reached 60 days' : 'already 60+'} last quarter${by}`;
/** "Who makes our subprime loans?", "near-prime delinquency by officer" (D4). */
/** "Which loans made by Ana Ruiz are 30+ days past due?": one officer's late loans (A2). */
export const MADE_BY = /\bloans? (?:made|booked|originated|written) by ((?:[A-Z][\w.'’-]*)(?: [A-Z][\w.'’-]+)?)/;
export const ORIGINATOR = /\b(?:near[- ]prime|sub-?prime|below[- ]prime)\b[^.?!]*\b(?:officers?|who (?:made|makes)|originat\w*|channel|indirect|dealers?)\b|\bwho (?:made|makes|originated|originates|books?)\b[^.?!]*\b(?:near[- ]prime|sub-?prime|below[- ]prime|weak(?:er)? credit|low(?:er)? scores?)\b/i;
/** The loans behind a by-originator row, as the row asks for them. */
export const BAND_LOANS = /^show the (subprime|near-prime|below-prime) (?:(direct|indirect) )?loans(?: made by (.+?))?[.?]?$/i;
const BANDS = { subprime: [300, 619, 'Subprime (under 620)', 'subprime'], near_prime: [620, 679, 'Near-prime (620–679)', 'near-prime'], below_prime: [300, 679, 'Below-prime (under 680)', 'below-prime'] } as const;
type Band = keyof typeof BANDS;
const bandOf = (word: string): Band => (/^sub/i.test(word) ? 'subprime' : /^near/i.test(word) ? 'near_prime' : 'below_prime');
/** How many loans one approval sends to the collections team. */
const ASSIGN_CAP = 100;

export function delinquencyModule(dq: DelinquencyService, acts: DelinquencyActions = {}, institutionType: 'credit_union' | 'bank' = 'credit_union'): ModuleSpec {
  // A bank's allowance questions belong to its CECL agent.
  const cu = institutionType === 'credit_union';
  const scope = (ctx: ModuleContext) => ({ purviewBranches: ctx.purviewBranches });
  const canCollect = (ctx: ModuleContext) => Boolean(acts.collections) && ctx.modules.includes('collections');
  /** A loan row: it opens the member's record, and goes to collections in one step. */
  const loanRow = (ctx: ModuleContext, l: { loanId: number; partyId: number; name: string }) => ({
    ...(acts.memberLink && ctx.modules.includes('records-members') ? { link: acts.memberLink(l.partyId) } : {}),
    ...(canCollect(ctx) ? { actions: [{ label: 'To collections', link: askLink(`Assign ${l.name.replace(/[.?!]/g, '')}’s loan ${l.loanId} to collections`) }] } : {}),
  });
  /** A segment row (a category, or a branch and category): it opens the loans behind it. */
  const segmentLink = (category: string, branch?: string) => askLink(`Show the largest delinquent ${category} loans${branch ? ` at ${branch}` : ''}`);
  const segmentRow = (ctx: ModuleContext, category: string, ratio60: number, branch: string) => ({
    link: segmentLink(category, branch),
    ...(canCollect(ctx) && ratio60 > 0 ? { actions: [{ label: 'Assign to collections', link: askLink(`Assign the 60+ ${category} loans at ${branch} to collections`) }] } : {}),
  });
  /** The branch's manager, to ask for a plan. */
  const managerOf = async (branch: string) => (acts.people ? (await acts.people.users(`Manager ${branch}`)).find((u) => u.userClass === 'Manager' && u.branch === branch && u.status === 'Active') ?? null : null);
  const lossSources: ModuleSpec['sources'] = [
    { kind: 'table', label: 'Call Report values', ref: 'table:cr_value' },
    { kind: 'table', label: 'Charge-offs and recoveries', ref: 'table:cdm_loan_chargeoff' },
    { kind: 'table', label: 'Loan history (month-end)', ref: 'table:hist_loan_month' },
  ];
  const lossTable = { agent: 'Delinquency', sources: lossSources };
  const ownSources = lossSources.slice(1);
  const ownTable = { agent: 'Delinquency', sources: ownSources };
  /** The ratio at each quarter filed, with the plan and peer median drawn across it. */
  const quarterChart = (ctx: ModuleContext, trend: { quarterEnd: string; ratio: number }[], bench: { plan: { value: number } | null; peer: { value: number } | null }, of = ''): Block => {
    // On a branch's chart the two lines are still the whole institution's, so they say so.
    const lines = [...(bench.plan ? [{ key: 'plan', name: `${of ? 'Institution plan' : 'Plan'} ${p2(bench.plan.value)}`, value: bench.plan.value }] : []), ...(bench.peer ? [{ key: 'peers', name: `${of ? 'Institution peers' : 'Peers'} ${p2(bench.peer.value)}`, value: bench.peer.value }] : [])];
    const block: ChartBlock = {
      id: newBlockId('cht'),
      type: 'chart',
      version: '2.0.0',
      title: `Net charge-off ratio by quarter${of}`,
      subtitle: 'Each quarter’s own losses, annualized, from the loan detail',
      provenance: { agent: spec.agent, runId: ctx.runId, operations: ['dq.loss_quarters'], sources: ownSources },
      freshness: { kind: 'nightly_build', asOf: `${trend.at(-1)!.quarterEnd}T00:00:00Z` },
      a11y: { summary: `Line chart of the net charge-off ratio: ${trend.map((x) => `${quarterName(x.quarterEnd)} ${p2(x.ratio)}`).join(', ')}.` },
      data: {
        chartType: 'line',
        dataset: { dimensions: [{ name: 'x', displayName: 'Quarter', type: 'ordinal' }, { name: 'y', displayName: 'Ours' }, ...lines.map((l) => ({ name: l.key, displayName: l.name }))], source: trend.map((t) => [quarterName(t.quarterEnd), Math.round(t.ratio * 100) / 100, ...lines.map((l) => l.value)]) },
        series: [{ name: 'Ours', encode: { x: 'x', y: 'y' } }, ...lines.map((l) => ({ name: l.name, encode: { x: 'x', y: l.key }, comparison: true }))],
        axes: { y: [{ unit: 'percent', fromZero: true }] },
        legend: lines.length > 0,
      },
    };
    return block;
  };
  type GroupArgs = { group: 'new' | 'older'; category?: string; branch?: string; officer?: string; year?: string };
  /** Exactly the loans a new-or-older figure counted, as the loan file has them now. */
  const groupLoans = async (ctx: ModuleContext, a: GroupArgs) => {
    const r = await dq.newVsOlder({ ...scope(ctx), ...(a.branch ? { branch: a.branch } : {}), ...(a.category ? { category: a.category } : {}) });
    const wanted = (r?.loans ?? []).filter((l) => l.fresh === (a.group === 'new') && (!a.officer || l.officer.replace(/[.?!]/g, '').toLowerCase() === a.officer.replace(/[.?!]/g, '').toLowerCase()) && (!a.year || l.year === a.year));
    const list = wanted.length ? await dq.loans({ ...scope(ctx), loanIds: wanted.map((l) => l.loanId), minDays: 0, limit: 100 }) : [];
    const kind = a.category ? `${inWords(a.category)} ` : '';
    const of = `${a.branch ? ` at ${a.branch}` : ''}${a.officer ? ` made by ${a.officer}` : ''}${a.year ? ` made in ${a.year}` : ''}`;
    const when = new Date(`${r?.priorMonth ?? '1970-01-01'}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
    const what = a.group === 'new' ? `reached 60 days since ${when}` : `were already 60+ in ${when}`;
    if (!list.length) return { text: wanted.length ? `Those ${kind}loans${of} have since been closed or charged off.` : `No ${kind}loans${of} ${what} in your view.` };
    const total = list.reduce((s, l) => s + l.balance, 0);
    const gone = wanted.length - list.length;
    const columns = [{ field: 'name', headerName: 'Borrower', type: 'text' as const }, ...(a.category ? [] : [{ field: 'category', headerName: 'Category', type: 'text' as const }]), ...(a.branch ? [] : [{ field: 'branch', headerName: 'Branch', type: 'text' as const }]), { field: 'balance', headerName: 'Balance', type: 'currency' as const }, { field: 'days', headerName: 'Days late', type: 'number' as const }];
    return {
      text: `**${list.length} ${kind}${list.length === 1 ? 'loan' : 'loans'}**${of} that ${what}, **${m(total)}** as the loan file stands now.${gone > 0 ? ` ${gone} more ${gone === 1 ? 'has' : 'have'} since been closed or charged off.` : ''}${canCollect(ctx) ? ' Open a loan to see the member’s record, or send it to the collections team; DI contacts nobody.' : ''}`,
      blocks: [withRowActions(moduleTable(spec, `Loans${of} that ${what}`, ctx.runId, 'dq.loans', columns, list.map((l) => ({ name: l.name, category: l.category, branch: l.branch, balance: Math.round(l.balance), days: l.days }))), list.map((l) => loanRow(ctx, l)))],
      suggestions: [],
    };
  };
  /** An officer's largest 60+ loan in a band, so a single borrower doesn't read as a lending pattern. */
  const largestLate = async (ctx: ModuleContext, officer: string, band: Band) => {
    const [lo, hi] = BANDS[band];
    return (await dq.loans({ ...scope(ctx), officer, minDays: 60, minScore: lo, maxScore: hi, limit: 1 }))[0];
  };
  const loanKind = (category: string) => (category === 'Mortgage' ? 'mortgage' : category === 'HELOC' ? 'HELOC' : `${category.toLowerCase()} loan`);
  /** One officer's, or one channel's, loans in a credit band: the latest payers first, then the largest. */
  const bandLoans = async (ctx: ModuleContext, asked: RegExpExecArray) => {
    const band = bandOf(asked[1]!);
    const [lo, hi, , word] = BANDS[band];
    const channel = asked[2] ? (/^in/i.test(asked[2]) ? 'Indirect' : 'Direct') : undefined;
    const officer = asked[3];
    const r = await dq.byOriginator({ ...scope(ctx), minScore: lo, maxScore: hi });
    const row = officer ? r.byOfficer.find((o) => o.key.replace(/[.?!]/g, '').toLowerCase() === officer.replace(/[.?!]/g, '').toLowerCase()) : channel ? r.byChannel.find((c) => c.key === channel) : r.total;
    const whose = `${channel ? `${channel.toLowerCase()} ` : ''}loans${officer ? ` made by ${row?.key ?? officer}` : ''}`;
    if (!row?.loans) return { text: `There are no open ${word} ${whose} in your view.` };
    const list = await dq.loans({ ...scope(ctx), minDays: 0, minScore: lo, maxScore: hi, latestFirst: true, limit: 25, ...(officer ? { officer: row.key } : {}), ...(channel ? { indirect: channel === 'Indirect' } : {}) });
    const columns = [{ field: 'name', headerName: 'Borrower', type: 'text' as const }, { field: 'category', headerName: 'Loan type', type: 'text' as const }, { field: 'balance', headerName: 'Balance', type: 'currency' as const }, { field: 'score', headerName: 'Score', type: 'text' as const }, { field: 'days', headerName: 'Days late', type: 'number' as const }];
    const top = officer ? await largestLate(ctx, row.key, band) : undefined;
    const single = top && row.d60 && top.balance >= row.d60 / 3 ? ` ${Math.round((top.balance / row.d60) * 100)}% of the late amount is one ${m(top.balance)} ${loanKind(top.category)}.` : '';
    return {
      text: `**${row.loans.toLocaleString('en-US')} ${word} ${whose}**, ${m(row.balance)}; **${m(row.d60)}** (${p2(row.ratio60)}) is 60+ days past due.${single}${row.loans > list.length ? ` Here are the ${list.length} furthest behind${list.some((l) => l.days < 60) ? ', some of them under 60 days' : ''}.` : ''} Open a loan to see the member’s record${canCollect(ctx) ? ', or send a late one to the collections team; DI contacts nobody' : ''}.`,
      blocks: [withRowActions(moduleTable(spec, `${cap(word)} ${whose}`, ctx.runId, 'dq.loans', columns, list.map((l) => ({ name: l.name, category: l.category, balance: Math.round(l.balance), score: l.score === null ? '—' : String(l.score), days: l.days }))), list.map((l) => (l.days > 0 ? loanRow(ctx, l) : { link: loanRow(ctx, l).link })))],
      suggestions: [`Who makes our ${word} loans?`],
    };
  };
  const spec: ModuleSpec = {
    id: 'delinquency',
    prefix: 'dq',
    agent: 'Delinquency',
    request: new RegExp(`${BAND_LOANS.source}|${GROUP_LOANS.source}|${ASSIGN_COLLECTIONS.source}|${NEW_OR_OLDER.source}|${ORIGINATOR.source}|${/\broll ?rates?\b|\brolled\b|\bvintages?\b|\bcohorts?\b|\baging\b|\bdays past due\b|\bdelinquency buckets?\b|\b30\+|\b30[-–]59\b|\b30 (day|plus)\b|\bcure rate|\bcured\b|\b(largest|biggest|top|most) delinquent\b|\bdelinquent loans to work\b|\bworst (segments?|branches and products)\b|\b(drives?|driving) (our |the )?delinquency\b|\bdelinquency drivers?\b|\bnet charge-?off|\bcharge-?off ratio|\ballowance coverage|^(?![\s\S]*\b(?:chart|graph|plot)\b)[\s\S]*?(?:\bnpl\b|\bnon-?performing loans?\b)|\bcollections (list|queue)\b|\b(loan|credit) recoveries\b|\brecoveries (on|from) (charged|charge)|\bwhich loans (were |did we |have we )?charged? ?off\b|\b(largest|biggest|top) charge-?offs?\b|\bcharge-?offs? (by|per) (loan|category|type|product)|\bcharge-?offs? and recoveries\b|\brecoveries (by|per)\b|\brecovered (on|from) (charged|charge)/.source}${cu ? `|${ALLOWANCE.source}` : ''}`, 'i'),
    exact: new RegExp(`(?:${BAND_LOANS.source})|(?:${LOSS_RATIO.source})${cu ? `|(?:${ALLOWANCE.source})` : ''}`, 'i'),
    noAccess: NO_ACCESS,
    sources: [{ kind: 'table', label: 'Delinquency history (month-end)', ref: 'table:hist_loan_dq_month' }],
    prompt: ({ tenant, user, title }) => `You are the Delinquency agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) manages credit quality. Buckets are the 5300's: Current, 30–59, 60–89, 90–179, 180–359 and 360+ days; 60+ is reportable delinquency. Roll rates are the share of last month's balance in a status that moved to each status this month.

- "Show delinquency by aging bucket", "how much is 30 to 59 days?": dq_aging, optionally for one loan category.
- "What are our roll rates?", "how much rolled from 30 to 60?", "what's the cure rate?": dq_rolls.
- "How are recent vintages performing?": dq_vintages.
- "Which branches and products are worst?": dq_segments.
- "Show the largest delinquent loans", "which auto loans are 90+ days?", "60+ loans at Eastgate": dq_loans with min_days, category and branch.
- "Who makes our subprime loans?", "near-prime delinquency by officer": dq_by_originator with band.
- "Is Eastgate's 60+ delinquency new loans or older ones?", "underwriting or collections?": dq_new_vs_older, optionally a branch and category.
- "Assign the 60+ loans at Eastgate to collections", "assign loan 1234 to collections": dq_assign. It hands them to the collections team's queue, for approval; nobody is contacted by DI.
- "What's our net charge-off ratio?", "against plan and peers?", "allowance coverage?", "what's our NPL ratio?": dq_losses.
- "Net charge-off trend", "why did the ratio change?", "which loan types moved it?": dq_loss_trend.
- "Net charge-off ratio by loan type": dq_loss_types.
- "Does delinquency lead charge-offs?", "delinquency and charge-offs by month": dq_loss_monthly.
- "Show charge-offs and recoveries by loan type", "which loans were charged off this year?", "largest charge-offs": dq_chargeoffs, optionally one category.
${cu ? `- "Allowance coverage", "are our reserves enough?": dq_allowance. "Coverage by quarter, why did it move?": dq_allowance_trend. "Are we under-reserved?", "how does it compare with DI's estimate?": dq_allowance_enough. "What would a recession add?": dq_allowance_recession. "What was this quarter's provision?", "roll the allowance forward": dq_provision. "Coverage by loan type": dq_allowance_types.
` : ''}- Apart from dq_assign you only read. Working a loan is the collector's action: you never contact a borrower or change a loan.`,
    plan: (text) => {
      const t = text.toLowerCase();
      const category = toCategory(t);
      const branch = /\b(?:at|for|in) ([A-Z][a-z]+)(?:'s|’s)?\b/.exec(text.replace(/\b(?:at|for|in) (?:the |our )?(?:collections?|Auto|Mortgage|HELOC|Personal|Business|Consumer|Commercial)\b/g, ''))?.[1];
      const grouped = GROUP_LOANS.exec(text.trim());
      if (grouped) return { tool: 'dq_loans', args: { group: /reached/i.test(grouped[2]!) ? 'new' : 'older', ...(category ? { category } : {}), ...(grouped[1] ? { branch: grouped[1] } : {}), ...(grouped[3] ? { officer: grouped[3] } : {}), ...(grouped[4] ? { year: grouped[4] } : {}) } };
      const behind = BAND_LOANS.exec(text.trim());
      if (behind) return { tool: 'dq_loans', args: { min_days: 1, ...(behind[3] ? { officer: behind[3] } : {}) } };
      const by = MADE_BY.exec(text);
      if (by) {
        const days = /\b(30|60|90|180|360)\s*\+|\b(30|60|90|180|360) days/.exec(t);
        return { tool: 'dq_loans', args: { min_days: days ? Number(days[1] ?? days[2]) : 30, officer: by[1] } };
      }
      if (ORIGINATOR.test(text)) return { tool: 'dq_by_originator', args: { band: /\bsub-?prime\b/i.test(text) ? 'subprime' : /\bnear[- ]prime\b/i.test(text) ? 'near_prime' : 'below_prime' } };
      if (NEW_OR_OLDER.test(text)) return { tool: 'dq_new_vs_older', args: { ...(category ? { category } : {}), ...(branch ? { branch } : {}) } };
      if (ASSIGN_COLLECTIONS.test(text)) {
        const ids = [...text.matchAll(/\bloans? #?(\d{3,})\b/gi)].map((x) => Number(x[1]));
        const days = /\b(30|60|90|180|360)\s*\+|\b(30|60|90|180|360) days/.exec(t);
        return { tool: 'dq_assign', args: { ...(ids.length ? { loan_ids: ids } : {}), min_days: days ? Number(days[1] ?? days[2]) : 60, ...(category ? { category } : {}), ...(branch ? { branch } : {}) } };
      }
      if (LOSS_RATIO.test(text)) {
        if (SIDE_BY_SIDE.test(t)) return { tool: 'dq_loss_monthly', args: {} };
        if (BY_TYPE.test(t) && /ratio|rate\b/.test(t)) return { tool: 'dq_loss_types', args: {} };
        if (MOVEMENT.test(t)) return { tool: 'dq_loss_trend', args: {} };
      }
      const reserve = cu ? allowanceRequest(text) : null;
      if (reserve) return { tool: reserve, args: {} };
      if (CHARGE_OFF_DETAIL.test(t)) return { tool: 'dq_chargeoffs', args: category ? { category } : {} };
      if (/charge-?off|allowance|coverage|\bnco\b|loss|\bnpl\b|non-?performing/.test(t)) return { tool: 'dq_losses', args: {} };
      if (/roll|cure|migrat/.test(t)) return { tool: 'dq_rolls', args: {} };
      if (/vintage|cohort|year (opened|booked|made)|origination year/.test(t)) return { tool: 'dq_vintages', args: {} };
      if (/worst|segments?|hot ?spots?|drive|driving|drivers?/.test(t)) return { tool: 'dq_segments', args: {} };
      if (/\bloans\b.*(largest|biggest|top|work|list|which|show)|(largest|biggest|top|most) delinquent/.test(t)) {
        const days = /\b(30|60|90|180|360)\s*\+|\b(30|60|90|180|360) days/.exec(t);
        return { tool: 'dq_loans', args: { min_days: days ? Number(days[1] ?? days[2]) : 60, ...(category ? { category } : {}), ...(branch ? { branch } : {}) } };
      }
      return { tool: 'dq_aging', args: category ? { category } : {} };
    },
    tools: [
      {
        name: 'dq_aging',
        description: 'The latest month-end by aging bucket (Current to 360+ days) with the 30+ and 60+ ratios, and each loan category by bucket. Optionally one category.',
        input: z.object({ category: z.string().max(40).optional() }).strict(),
        run: async (a: { category?: string }, ctx) => {
          guard(ctx);
          const g = await dq.aging(scope(ctx));
          const cat = a.category ? g.categories.find((c) => c.category.toLowerCase() === a.category!.toLowerCase()) : null;
          if (a.category && !cat) return { text: `There are no ${a.category} loans in your view.` };
          const own = ownBranch(ctx);
          const lead = cat
            ? `${cat.category} loans${own ? ` at ${own}` : ''}, ${g.label}: **${p2(cat.ratio30)}** 30+ and **${p2(cat.ratio60)}** 60+ days past due, of ${m(cat.balance)}.`
            : own
              ? `At ${own} in ${g.label}, **${p2(g.ratio30)}** of loans are 30+ days past due (${m(g.delinquent30)}) and **${p2(g.ratio60)}** are 60+ (${m(g.delinquent60)}).`
              : `At ${g.label}, **${p2(g.ratio30)}** of loans are 30+ days past due (${m(g.delinquent30)}) and **${p2(g.ratio60)}** are 60+ (${m(g.delinquent60)}), the 5300’s reportable delinquency.`;
          const worst = [...g.categories].sort((x, y) => y.ratio60 - x.ratio60)[0];
          return {
            text: `${lead}${!cat && worst ? ` **${worst.category}** has the highest 60+ ratio, ${p2(worst.ratio60)}.` : ''}`,
            blocks: [
              moduleTable(spec, `Aging at ${g.label}`, ctx.runId, 'dq.aging', [{ field: 'bucket', headerName: 'Days past due', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'count', headerName: 'Loans', type: 'number' }, { field: 'pct', headerName: 'Share of loans', type: 'text' }], (cat ? DQ_BUCKETS.map((b) => ({ bucket: b, balance: Math.round(cat.by[b] ?? 0), count: 0, pct: p2(((cat.by[b] ?? 0) / (cat.balance || 1)) * 100) })) : g.buckets.map((b) => ({ bucket: b.bucket, balance: Math.round(b.balance), count: b.count, pct: p2(b.pct) })))),
              ...(cat ? [] : [withRowActions(moduleTable(spec, 'Loan categories by days past due', ctx.runId, 'dq.aging.category', [{ field: 'category', headerName: 'Category', type: 'text' }, { field: 'd30', headerName: '30–59 days', type: 'currency' }, { field: 'd60', headerName: '60–89 days', type: 'currency' }, { field: 'd90', headerName: '90+ days', type: 'currency' }, { field: 'r30', headerName: '30+', type: 'text' }, { field: 'r60', headerName: '60+', type: 'text' }], g.categories.map((c) => ({ category: c.category, d30: Math.round(c.by[DQ_BUCKETS[1]!] ?? 0), d60: Math.round(c.by[DQ_BUCKETS[2]!] ?? 0), d90: Math.round(DQ_BUCKETS.slice(3).reduce((s, b) => s + (c.by[b] ?? 0), 0)), r30: p2(c.ratio30), r60: p2(c.ratio60) }))), g.categories.map((c) => ({ link: segmentLink(c.category) })))]),
            ],
            suggestions: ['What are our roll rates?', 'Show the largest delinquent loans'],
          };
        },
      },
      {
        name: 'dq_rolls',
        description: 'Roll rates: of last month’s balance in each status, the share in each status this month (the matrix), and the key forward rolls and the 30-day cure rate over six months.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const r = await dq.rolls(scope(ctx));
          const key = (name: string) => r.series.find((s) => s.name === name)!;
          const now = (name: string) => key(name).rates[key(name).rates.length - 1]!.rate;
          const avg = (name: string) => key(name).rates.slice(0, -1).reduce((s, x) => s + x.rate, 0) / Math.max(1, key(name).rates.length - 1);
          const c30 = now('Current to 30');
          const r3060 = now('30 to 60');
          const cure = r.cure[r.cure.length - 1]!.rate;
          return {
            text: `In ${r.label}, **${p2(c30)}** of current balances rolled to 30 days (${c30 > avg('Current to 30') ? 'up' : 'down'} from a ${p2(avg('Current to 30'))} average), **${p1(r3060)}** of 30-day balances rolled to 60 and **${p1(now('60 to 90'))}** of 60-day to 90. **${p1(cure)}** of 30-day balances cured. ${r3060 > avg('30 to 60') + 2 ? 'The 30-to-60 roll is above its recent average, which leads the 60+ ratio by a month or two.' : 'Forward rolls are near their recent averages.'}`,
            blocks: [
              moduleTable(spec, `Roll rates, ${r.label}`, ctx.runId, 'dq.rolls.matrix', [{ field: 'from', headerName: 'Last month', type: 'text' }, ...[...DQ_BUCKETS, 'Charged off'].map((b) => ({ field: b, headerName: b, type: 'text' as const }))], r.matrix.map((row) => ({ from: row.from, ...Object.fromEntries(Object.entries(row.to).map(([k, v]) => [k, v ? p1(v) : '–'])) }))),
              moduleTable(spec, 'Forward rolls by month', ctx.runId, 'dq.rolls.series', [{ field: 'name', headerName: 'Roll', type: 'text' }, ...key('Current to 30').rates.map((x) => ({ field: x.month, headerName: x.label, type: 'text' as const }))], r.series.map((s) => ({ name: s.name, ...Object.fromEntries(s.rates.map((x) => [x.month, p2(x.rate)])) }))),
            ],
            suggestions: ['Which branches and products are worst?'],
          };
        },
      },
      {
        name: 'dq_vintages',
        description: 'Delinquency by the year loans were made: balance, loans, 30+ and 60+ ratios per vintage.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const v = (await dq.vintages(scope(ctx))).filter((x) => x.balance > 0);
          const recent = v.slice(-3);
          const older = v.slice(0, -3);
          const avgOld = older.reduce((s, x) => s + x.ratio60 * x.balance, 0) / Math.max(1, older.reduce((s, x) => s + x.balance, 0));
          const avgNew = recent.reduce((s, x) => s + x.ratio60 * x.balance, 0) / Math.max(1, recent.reduce((s, x) => s + x.balance, 0));
          return {
            text: `Loans made in ${recent.map((x) => x.vintage).join(', ')} run **${p2(avgNew)}** 60+ delinquent, against **${p2(avgOld)}** for older vintages. ${avgNew > avgOld ? 'Newer lending is performing worse, worth a look at recent underwriting.' : 'Newer lending is performing no worse than older loans.'} Young loans are still seasoning, so their ratios usually rise for a year or two.`,
            blocks: [moduleTable(spec, 'Delinquency by vintage', ctx.runId, 'dq.vintages', [{ field: 'vintage', headerName: 'Year opened', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'loans', headerName: 'Loans', type: 'number' }, { field: 'r30', headerName: '30+', type: 'text' }, { field: 'r60', headerName: '60+', type: 'text' }], [...v].reverse().slice(0, 15).map((x) => ({ vintage: String(x.vintage), balance: Math.round(x.balance), loans: x.loans, r30: p2(x.ratio30), r60: p2(x.ratio60) })))],
          };
        },
      },
      {
        name: 'dq_segments',
        description: 'Branch and loan category pairs with the highest 60+ ratio (at least $1M outstanding), with the change over three months.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const s = await dq.segments(scope(ctx));
          if (!s.length) return { text: 'No branch and product pair has enough balance to compare.' };
          const rising = s.filter((x) => x.changeBp > 0).sort((a, b) => b.changeBp - a.changeBp)[0];
          const own = ownBranch(ctx);
          const header = own ? 'Product' : 'Branch and product';
          return {
            text: `The highest 60+ ratio is **${s[0]!.category} at ${s[0]!.branch}**, ${p2(s[0]!.ratio60)} of ${m(s[0]!.balance)}.${rising ? ` The fastest rise over three months is ${rising.category} at ${rising.branch}, up ${rising.changeBp} bp.` : ''} Select a ${header.toLowerCase()} to see its late loans.`,
            blocks: [withRowActions(moduleTable(spec, own ? `Highest 60+ by product at ${own}` : 'Highest 60+ by branch and product', ctx.runId, 'dq.segments', [{ field: 'segment', headerName: header, type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'r60', headerName: '60+', type: 'text' }, { field: 'change', headerName: 'Change, 3 months', type: 'text' }], s.map((x) => ({ segment: own ? x.category : `${x.branch} · ${x.category}`, branch: x.branch, category: x.category, balance: Math.round(x.balance), r60: p2(x.ratio60), change: `${x.changeBp > 0 ? '+' : x.changeBp < 0 ? '−' : ''}${Math.abs(x.changeBp)} bp` }))), s.map((x) => segmentRow(ctx, x.category, x.ratio60, x.branch)))],
            suggestions: [`Show the largest delinquent ${s[0]!.category.toLowerCase()} loans`, `Is the 60+ delinquency at ${s[0]!.branch} new loans or older ones?`],
          };
        },
      },
      {
        name: 'dq_loans',
        description: 'The largest open loans at least min_days past due, optionally one category, branch or loan officer who made them: borrower, product, branch, balance, days and bucket.',
        input: z.object({ min_days: z.number().int().min(1).max(720).default(60), category: z.string().max(40).optional(), branch: z.string().max(40).optional(), officer: z.string().max(80).optional().describe('The loan officer who made the loans, by full name'), limit: z.number().int().min(1).max(50).default(20), group: z.enum(['new', 'older']).optional().describe('The loans behind dq_new_vs_older: new = reached 60 days last quarter, older = already 60+ then.'), year: z.string().regex(/^\d{4}$/).optional().describe('With group: the year the loans were made.') }).strict(),
        run: async (a: { min_days: number; category?: string; branch?: string; officer?: string; limit: number; group?: 'new' | 'older'; year?: string }, ctx) => {
          guard(ctx);
          const behind = BAND_LOANS.exec((ctx.question ?? '').trim());
          if (behind) return bandLoans(ctx, behind);
          if (a.group) return groupLoans(ctx, a as GroupArgs);
          const branch = a.branch ?? ownBranch(ctx);
          const list = await dq.loans({ ...scope(ctx), minDays: a.min_days, category: a.category, branch: a.branch, officer: a.officer, limit: a.limit });
          const at = `${branch ? ` at ${branch}` : ''}${a.officer ? ` made by ${a.officer}` : ''}`;
          if (!list.length) return { text: `No ${a.category ? `${inWords(a.category)} ` : ''}loans${at} are ${a.min_days}+ days past due in your view.` };
          const total = list.reduce((s, l) => s + l.balance, 0);
          // The ratios by branch and category are month-end figures; these loans are as the file stands now. Say so, or the totals look wrong.
          const [monthEnd] = await dq.months(1);
          const asOf = monthEnd ? ` This is the loan file as it stands now; delinquency ratios are as of ${new Date(`${monthEnd}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })}, so totals can differ.` : '';
          const kind = a.category ? `${a.category} ` : '';
          // A full page means there may be more, so only then are these "the largest".
          const cut = list.length >= a.limit;
          const loans = `${inWords(kind)}${list.length === 1 && !cut ? 'loan' : 'loans'}`;
          const head = cut
            ? `The ${list.length} largest ${loans}${at} ${a.min_days}+ days past due total **${m(total)}**.`
            : `${list.length} ${loans}${at} ${list.length === 1 ? 'is' : 'are'} ${a.min_days}+ days past due, **${m(total)}** in all.`;
          const first = list[0]!;
          const largest = list.length === 1 ? ` It is ${first.name}’s ${inWords(first.category)} loan` : ` The largest is ${first.name}’s ${inWords(first.category)} loan`;
          const columns = [
            { field: 'name', headerName: 'Borrower', type: 'text' as const },
            // With category and branch both showing, the member number would push the next step off the screen.
            ...(!a.category && !branch ? [] : [{ field: 'member', headerName: 'Member', type: 'text' as const }]),
            ...(a.category ? [] : [{ field: 'category', headerName: 'Category', type: 'text' as const }]),
            ...(branch ? [] : [{ field: 'branch', headerName: 'Branch', type: 'text' as const }]),
            { field: 'balance', headerName: 'Balance', type: 'currency' as const },
            { field: 'days', headerName: 'Days late', type: 'number' as const },

          ];
          const title = `${cut ? 'Largest ' : ''}${cut ? inWords(kind) : `${inWords(kind).charAt(0).toUpperCase()}${inWords(kind).slice(1)}`}${!cut && !kind ? 'Loans' : 'loans'}${at} ${a.min_days}+ days past due`;
          const assign = `Assign the ${a.min_days}+ ${inWords(kind)}loans${at} to collections`;
          return {
            text: `${head}${largest}${a.branch || branch ? '' : ` at ${first.branch}`}, ${m(first.balance)}, ${first.days} days past due.${asOf}${canCollect(ctx) ? ' Open a loan to see the member’s record, or send them to the collections team; DI contacts nobody.' : ''}`,
            blocks: [withTableActions(withRowActions(moduleTable(spec, title, ctx.runId, 'dq.loans', columns, list.map((l) => ({ name: l.name, member: `…${l.last4}`, category: l.category, branch: l.branch, balance: Math.round(l.balance), days: l.days, bucket: l.bucket, channel: l.channel }))), list.map((l) => loanRow(ctx, l))), canCollect(ctx) ? [{ label: 'Assign them all to collections', ask: assign }] : [])],
            // The button above the list already offers the assignment; no chip repeats it.
            suggestions: [],
          };
        },
      },
      {
      name: 'dq_by_originator',
        description: 'Open loans in a credit band (subprime under 620, near prime 620–679, or below prime under 680), by originating loan officer and by channel (direct or indirect), with each one’s 60+ delinquency against the band’s.',
        input: z.object({ band: z.enum(['subprime', 'near_prime', 'below_prime']).default('below_prime') }).strict(),
        run: async (a: { band: Band }, ctx) => {
          guard(ctx);
          const behind = BAND_LOANS.exec((ctx.question ?? '').trim());
          if (behind) return bandLoans(ctx, behind);
          const [lo, hi, name, word] = BANDS[a.band];
          const r = await dq.byOriginator({ ...scope(ctx), minScore: lo, maxScore: hi });
          if (!r.total.loans) return { text: `There are no open ${name.toLowerCase()} loans in your view.` };
          const named = (o: { key: string }) => o.key !== 'No officer on file';
          // Looks high: at least 5% of the band and 1.5 times its 60+ rate. Stands out: still so without
          // their largest late loan, since one borrower is no pattern to take up with a manager.
          const bar = r.total.ratio60 * 1.5;
          const out: typeof r.byOfficer = [];
          const oneBig: { o: (typeof r.byOfficer)[number]; top: NonNullable<Awaited<ReturnType<typeof largestLate>>>; share: number }[] = [];
          for (const o of r.byOfficer.filter((x) => named(x) && x.balance >= r.total.balance * 0.05 && x.ratio60 >= bar).sort((x, y) => y.ratio60 - x.ratio60)) {
            const top = await largestLate(ctx, o.key, a.band);
            if (top && ((o.d60 - top.balance) / (o.balance - top.balance || 1)) * 100 < bar) oneBig.push({ o, top, share: Math.round((top.balance / o.d60) * 100) });
            else out.push(o);
          }
          const shown = r.byOfficer.slice(0, 15);
          // Each one who stands out can be taken up with their branch's manager.
          const reviewers = new Map<string, string>();
          if (acts.people && ctx.modules.includes('tasks')) {
            for (const o of out) {
              const person = (await acts.people.users(o.key)).find((u) => u.name === o.key);
              const manager = person?.branch ? await managerOf(person.branch) : null;
              if (manager && manager.name !== ctx.user.name) reviewers.set(o.key, manager.name);
            }
          }
          // The task carries why it was raised.
          const review = (o: { key: string; ratio60: number }) => `Create a task for ${reviewers.get(o.key)} to review ${o.key.replace(/[.?!]/g, '')}’s ${word} lending, ${p2(o.ratio60)} 60+ days late against ${p2(r.total.ratio60)}`;
          const ind = r.byChannel.find((c) => c.key === 'Indirect');
          const dir = r.byChannel.find((c) => c.key === 'Direct');
          const names = oneBig.map((x) => x.o.key);
          const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');
          const kinds = new Set(oneBig.map((x) => loanKind(x.top.category)));
          const kind = kinds.size === 1 ? [...kinds][0]! : 'loan';
          const least = Math.min(...oneBig.map((x) => x.share));
          const high = names.length > 1 ? `${listed} look high, but one ${kind} is ${least >= 45 ? 'about half' : `${least}%`} or more of each one’s late amount.` : `${listed} looks high, but one ${kind} is ${least}% of the late amount.`;
          const stand = out.length
            ? `${out.length === 1 ? 'One officer stands' : `${['Two', 'Three', 'Four', 'Five'][out.length - 2] ?? out.length} officers stand`} out at 1.5 times that rate or more: ${out.map((o) => `**${o.key}** (${p2(o.ratio60)} of ${m(o.balance)})`).join(', ')}.${oneBig.length ? ` ${high}` : ''} Who made a loan isn’t why it went bad.`
            : oneBig.length
              ? `**No officer stands out** once single large loans are set aside: ${high}`
              : 'No officer with at least 5% of them runs at 1.5 times that rate or more.';
          const channels = ind && dir ? ` Indirect (dealer) loans ${ind.ratio60 <= dir.ratio60 ? 'are no worse' : 'run worse'} (${p2(ind.ratio60)} against ${p2(dir.ratio60)} direct).` : '';
          const cols = (first: string) => [{ field: 'key', headerName: first, type: 'text' as const }, { field: 'balance', headerName: 'Balance', type: 'currency' as const }, { field: 'late', headerName: '60+ amount', type: 'currency' as const }, { field: 'r60', headerName: '60+', type: 'text' as const }];
          const row = (x: { key: string; loans: number; balance: number; d60: number; ratio60: number }) => ({ key: x.key, loans: x.loans, balance: Math.round(x.balance), late: Math.round(x.d60), r60: p2(x.ratio60) });
          // From an officer's row: a review where there is a pattern, else the one loan behind the rate.
          const officerRow = (o: (typeof r.byOfficer)[number]) => {
            if (!named(o)) return {};
            const big = oneBig.find((x) => x.o.key === o.key);
            const record = big ? loanRow(ctx, big.top).link : undefined;
            // A row action is one line in a narrow column, so a long name gives way to a shorter form.
            const fits = (full: string, short: string) => (full.length <= 23 ? full : short);
            const manager = reviewers.get(o.key);
            const step = manager ? { label: fits(`Ask ${manager}`, `Ask ${manager.split(' ')[0]!.slice(0, 15)}`), link: askLink(review(o)) } : record ? { label: fits(`${big!.top.name}’s ${m(big!.top.balance)}`, `Open the ${m(big!.top.balance)} loan`), link: record } : undefined;
            return { link: askLink(`Show the ${word} loans made by ${o.key.replace(/[.?!]/g, '')}`), ...(step ? { actions: [step] } : {}) };
          };
          return {
            text: `${name} loans are **${m(r.total.balance)}** (${r.total.loans.toLocaleString('en-US')} loans), **${p2(r.total.ratio60)}** 60+ days past due. ${stand}${channels} Select an officer to see their loans.`,
            blocks: [
              withRowActions(moduleTable(spec, `${name} loans by loan officer`, ctx.runId, 'dq.originator.officer', cols('Loan officer'), shown.map(row)), shown.map(officerRow)),
              withRowActions(moduleTable(spec, `${name} loans by channel`, ctx.runId, 'dq.originator.channel', [...cols('Channel'), { field: 'loans', headerName: 'Loans', type: 'count' as const }], r.byChannel.map(row)), r.byChannel.map((c) => ({ link: askLink(`Show the ${word} ${c.key.toLowerCase()} loans`) }))),
            ],
            suggestions: [...(out[0] && reviewers.has(out[0].key) ? [review(out[0])] : oneBig[0] ? [`Show the ${word} loans made by ${oneBig[0].o.key.replace(/[.?!]/g, '')}`] : []), 'Is our 60+ delinquency new loans or older ones?'],
          };
        },
      },
      {
        name: 'dq_new_vs_older',
        description: 'Of the loans 60+ days past due at the latest month-end, those that reached 60 days in the last quarter against those already 60+ three months before, with who made the new ones (officer, channel, year made, loan type) and their credit score at origination against the book. Says whether it points to underwriting or to collections. Optionally a branch and category.',
        input: z.object({ branch: z.string().max(40).optional(), category: z.string().max(40).optional() }).strict(),
        run: async (a: { branch?: string; category?: string }, ctx) => {
          guard(ctx);
          const r = await dq.newVsOlder({ ...scope(ctx), ...(a.branch ? { branch: a.branch } : {}), ...(a.category ? { category: a.category } : {}) });
          const at = a.branch ? ` at ${a.branch}` : '';
          const kind = a.category ? `${a.category.toLowerCase()} ` : '';
          if (!r || !(r.fresh.count + r.older.count)) return { text: `No ${kind}loans${at} are 60+ days past due in your view.` };
          const total = r.fresh.balance + r.older.balance;
          const share = (r.fresh.balance / total) * 100;
          const when = new Date(`${r.priorMonth}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
          const top = r.byOfficer[0];
          const reads = share >= 50
            ? `Most of it is new: that points to **underwriting**, or to fresh stress in the loans made lately, more than to collections.`
            : `Most of it was already 60+ in ${when} and hasn’t cured: that points to **collections** more than to underwriting.`;
          const score = r.fresh.avgScore && r.bookScore ? ` The new ones averaged a ${r.fresh.avgScore} credit score at origination, against ${r.bookScore} for the ${kind}book${at}.` : '';
          const lead = top && r.fresh.count ? ` ${top.key} made the most of the new ones (${top.count}, ${m(top.balance)}); ${r.byChannel.map((c) => `${c.key.toLowerCase()} ${c.count}`).join(', ')}.` : '';
          const row = (g: { key: string; count: number; balance: number }) => ({ key: g.key, count: g.count, balance: Math.round(g.balance) });
          const cols = (first: string) => [{ field: 'key', headerName: first, type: 'text' as const }, { field: 'count', headerName: 'Loans newly 60+', type: 'count' as const }, { field: 'balance', headerName: 'Balance', type: 'currency' as const }];
          const ask = (group: 'new' | 'older', by = '') => askLink(groupAsk(group, kind, at, by));
          return {
            text: `Of **${m(total)}** in ${kind}loans${at} 60+ days past due, **${m(r.fresh.balance)}** (${share.toFixed(0)}%, ${r.fresh.count} loans) reached 60 days since ${when}, and **${m(r.older.balance)}** (${r.older.count}) was already there. ${reads}${score}${lead} The data says who and when, not why a borrower fell behind.`,
            blocks: [
              withRowActions(moduleTable(spec, `New and older 60+${at}`, ctx.runId, 'dq.new_vs_older', [{ field: 'group', headerName: 'Loans 60+', type: 'text' }, { field: 'count', headerName: 'Loans', type: 'count' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'score', headerName: 'Score at origination', type: 'text' }], [
                { group: `Reached 60 days since ${when}`, count: r.fresh.count, balance: Math.round(r.fresh.balance), score: r.fresh.avgScore ? String(r.fresh.avgScore) : '—' },
                { group: `Already 60+ in ${when}`, count: r.older.count, balance: Math.round(r.older.balance), score: r.older.avgScore ? String(r.older.avgScore) : '—' },
              ]), [r.fresh.count ? { link: ask('new') } : {}, r.older.count ? { link: ask('older') } : {}]),
              ...(r.fresh.count ? [withRowActions(moduleTable(spec, 'Newly 60+, by who made them', ctx.runId, 'dq.new_vs_older.officer', cols('Loan officer'), r.byOfficer.slice(0, 10).map(row)), r.byOfficer.slice(0, 10).map((o) => ({ link: ask('new', `, made by ${o.key}`) }))), withRowActions(moduleTable(spec, 'Newly 60+, by year made', ctx.runId, 'dq.new_vs_older.year', cols('Year made'), r.byYear.slice(0, 8).map(row)), r.byYear.slice(0, 8).map((y) => (/^\d{4}$/.test(y.key) ? { link: ask('new', `, made in ${y.key}`) } : {})))] : []),
            ],
            suggestions: [...(r.fresh.count ? [groupAsk('new', kind, at)] : []), ...(canCollect(ctx) ? [`Assign the 60+ ${kind}loans${at} to collections`] : [])],
          };
        },
      },
      {
        name: 'dq_assign',
        description: `Prepare handing loans at least min_days past due to the collections team's queue, for approval: one loan or several by loan_ids, or all of them for a branch and category (up to ${ASSIGN_CAP}, largest first). Loans already with the team are left out. DI contacts nobody and changes no loan.`,
        input: z.object({ loan_ids: z.array(z.number().int().positive()).min(1).max(ASSIGN_CAP).optional(), min_days: z.number().int().min(1).max(720).default(60), category: z.string().max(40).optional(), branch: z.string().max(40).optional() }).strict(),
        run: async (a: { loan_ids?: number[]; min_days: number; category?: string; branch?: string }, ctx) => {
          guard(ctx);
          if (!canCollect(ctx) || !acts.collections) throw new CoreError('NO_ACCESS', 'Sending loans to the collections team isn’t part of your DI access.');
          // A loan named by number is assigned whatever its days past due, as long as it's late at all.
          const found = await dq.loans({ ...scope(ctx), minDays: a.loan_ids ? 1 : a.min_days, category: a.category, branch: a.branch, loanIds: a.loan_ids, limit: ASSIGN_CAP });
          const at = a.branch ? ` at ${a.branch}` : '';
          const kind = a.category ? `${a.category.toLowerCase()} ` : '';
          if (!found.length) throw new CoreError('NOT_FOUND', a.loan_ids ? 'That loan isn’t past due in your view.' : `No ${kind}loans${at} are ${a.min_days}+ days past due in your view.`);
          const already = await acts.collections.queued(found.map((l) => l.loanId));
          const open = found.filter((l) => !already.has(l.loanId));
          if (!open.length) throw new CoreError('NOT_FOUND', found.length === 1 ? 'That loan is already with the collections team.' : `All ${found.length} are already with the collections team.`);
          const total = open.reduce((s, l) => s + l.balance, 0);
          const one = open.length === 1 ? open[0]! : null;
          const what = one ? `${one.name}’s ${one.category.toLowerCase()} loan` : `${open.length} ${kind}loans${at}`;
          const skipped = already.size ? ` ${already.size} already with the team ${already.size === 1 ? 'is' : 'are'} left out.` : '';
          return {
            change: {
              summary: `Send ${what} to the collections team`,
              changes: [
                // The loan's state stays as it is; only who works it changes, so that is the before and after.
                ...open.slice(0, 7).map((l) => ({ label: `${l.name} (…${l.last4}), ${l.days} days, ${m(l.balance)}`.slice(0, 60), before: 'Not assigned', after: 'Collections queue' })),
                ...(open.length > 7 ? [{ label: `${open.length - 7} more, ${m(open.slice(7).reduce((s, l) => s + l.balance, 0))}`, before: 'Not assigned', after: 'Collections queue' }] : []),
              ],
              text: `I’ve prepared a request to send ${what}, **${m(total)}**${one ? '' : ' in all'}, to the collections team.${skipped} DI contacts nobody, and no loan changes.`,
              done: `Sent ${what}, ${m(total)}, to the collections team.`,
              risk: 'medium',
              records: open.length,
              apply: { loanIds: open.map((l) => l.loanId), branches: [...new Set(open.map((l) => l.branch))], total, what },
              blocks: open.length > 7 ? [aboutPeople(moduleTable(spec, `Going to the collections team`, ctx.runId, 'dq.assign', [{ field: 'name', headerName: 'Borrower', type: 'text' }, { field: 'category', headerName: 'Category', type: 'text' }, { field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'days', headerName: 'Days past due', type: 'number' }], open.map((l) => ({ name: l.name, category: l.category, branch: l.branch, balance: Math.round(l.balance), days: l.days }))), open.map((l) => l.partyId))] : [],
            },
          };
        },
        apply: async (p: { loanIds: number[]; branches: string[]; total: number; what: string }, meta, ctx) => {
          await acts.collections!.queue(p.loanIds, { approvalId: meta.approvalId, actor: ctx.user.name });
          // The follow-through: the branch's manager is asked for a plan, so the loans have an owner at the branch too.
          const manager = p.branches.length === 1 ? await managerOf(p.branches[0]!) : null;
          return {
            text: `Sent ${p.what}, ${m(p.total)}, to the collections team. They’ll see ${p.loanIds.length === 1 ? 'it' : 'them'} in their queue; DI contacted nobody.${manager ? ` ${manager.name} manages ${p.branches[0]}; you can ask for a recovery plan.` : ''}`,
            suggestions: [...(manager && manager.name !== ctx.user.name ? [`Create a task for ${manager.name} to send ${ctx.user.name} a recovery plan for ${p.branches[0]}’s 60+ loans`] : []), ...(ctx.modules.includes('followthrough') ? ['How are the loans we sent to collections doing?'] : [])],
          };
        },
      },
      {
        name: 'dq_chargeoffs',
        description: 'Charge-offs and recoveries loan by loan, year to date through the latest Call Report quarter: by loan category (loans, charged off, recovered, net), the largest charge-offs with what has come back, and for the whole institution the Call Report lines they add up to. Optionally one category.',
        input: z.object({ category: z.string().max(40).optional() }).strict(),
        run: async (a: { category?: string }, ctx) => {
          guard(ctx);
          const c = await dq.chargeOffs({ ...scope(ctx), ...(a.category ? { category: a.category } : {}) });
          if (!c) return { text: 'Charge-offs loan by loan aren’t loaded for this institution.' };
          if (!c.total.count && !c.total.recovered) return { text: `No ${a.category ? `${a.category.toLowerCase()} ` : ''}loans in your view were charged off between ${c.from} and ${c.to}.` };
          const label = `${c.from.slice(0, 4)} through ${c.to}`;
          const top = c.byCategory[0];
          const ties = c.reported
            ? ` They add up to the ${c.reported.form} for that quarter: ${m(c.reported.chargeOffs)} charged off and ${m(c.reported.recoveries)} recovered${Math.abs(c.reported.chargeOffs - c.total.chargedOff) < 1 && Math.abs(c.reported.recoveries - c.total.recovered) < 1 ? '' : ` (detail ${m(c.total.chargedOff)} and ${m(c.total.recovered)})`}.`
            : '';
          const since = c.since.count ? ` Since then, ${c.since.count} more ${c.since.count === 1 ? 'loan was' : 'loans were'} charged off (${m(c.since.amount)}), for next quarter’s report.` : '';
          return {
            text: `From ${label}, **${c.total.count} loans** were charged off for **${m(c.total.chargedOff)}**, and **${m(c.total.recovered)}** came back on loans charged off earlier: net **${m(c.total.net)}**, ${c.total.chargedOff ? p1((c.total.recovered / c.total.chargedOff) * 100) : '0%'} recovered.${!a.category && top ? ` ${top.category} loans are the largest net loss, ${m(top.net)} from ${top.count} loans.` : ''}${ties}${since}`,
            blocks: [
              moduleTable(spec, `Charge-offs and recoveries, ${label}`, ctx.runId, 'dq.chargeoffs.category', [{ field: 'category', headerName: 'Category', type: 'text' }, { field: 'count', headerName: 'Loans charged off', type: 'number' }, { field: 'chargedOff', headerName: 'Charged off', type: 'currency' }, { field: 'recovered', headerName: 'Recovered', type: 'currency' }, { field: 'net', headerName: 'Net', type: 'currency' }], [...c.byCategory, { category: 'Total', ...c.total }].map((x) => ({ category: x.category, count: x.count, chargedOff: Math.round(x.chargedOff), recovered: Math.round(x.recovered), net: Math.round(x.net) }))),
              aboutPeople(moduleTable(spec, 'Largest charge-offs', ctx.runId, 'dq.chargeoffs.loans', [{ field: 'name', headerName: 'Borrower', type: 'text' }, { field: 'member', headerName: 'Member', type: 'text' }, { field: 'category', headerName: 'Category', type: 'text' }, { field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'date', headerName: 'Charged off', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'recovered', headerName: 'Recovered so far', type: 'currency' }, { field: 'channel', headerName: 'Channel', type: 'text' }], c.largest.map((l) => ({ name: l.name, member: `…${l.last4}`, category: l.category, branch: l.branch, date: l.date, amount: Math.round(l.amount), recovered: Math.round(l.recovered), channel: l.channel }))), c.largest.map((l) => l.partyId)),
            ],
            suggestions: ['What’s our net charge-off ratio?', 'Show the largest delinquent loans'],
          };
        },
      },
      {
        name: 'dq_losses',
        description: 'Net charge-offs year to date and the annualized net charge-off ratio against this year’s plan and the peer median, the allowance for credit losses and its coverage of problem loans; for a bank, the nonperforming loans ratio (nonaccrual plus 90+ days past due) too. From the latest 5300 or FFIEC Call Report.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const l = await dq.losses();
          if (!l) return { text: 'Charge-offs and the allowance come from the Call Report, which isn’t loaded for this institution.' };
          const bench = await dq.lossBenchmarks();
          const trend = await dq.lossQuarterly();
          // A bank reads its nonperforming loans (RC-N nonaccrual plus 90+ days past due); a credit union, 60+ delinquency.
          const npl = l.bank && l.nplRatio !== null ? ` Nonperforming loans are **${m(l.nonperforming ?? 0)}**, an NPL ratio of **${p2(l.nplRatio)}** of loans.` : '';
          const peerNote = bench.peer && /illustrative/i.test(bench.peer.source) ? ' (an illustrative figure)' : '';
          const compared = [
            ...(bench.plan ? [`**${against(l.ncoRatio, bench.plan.value)}** the ${p2(bench.plan.value)} plan`] : []),
            ...(bench.peer ? [`**${against(l.ncoRatio, bench.peer.value)}** the ${p2(bench.peer.value)} peer median${peerNote}`] : []),
          ];
          const versus = compared.length ? ` That is ${compared.join(' and ')}.` : '';
          const whole = ownBranch(ctx) || ctx.purviewBranches ? ' These are the whole institution’s figures, as filed.' : '';
          return {
            text: `Net charge-offs are **${m(l.netChargeOffs)}** year to date, an annualized **${p2(l.ncoRatio)}** of average loans (${book(l.averageLoans)}, the mean of this quarter’s and last year-end’s).${versus}${npl} The allowance is ${m(l.allowance)}, ${p2(l.allowanceToLoans)} of loans${l.coverage !== null ? `, covering ${l.bank ? 'nonperforming loans' : '60+ delinquency'} at quarter-end **${l.coverage.toFixed(2)} times**` : ''}.${whole}`,
            blocks: [
              ...(compared.length
                ? [moduleTable(lossTable, `Net charge-off ratio at ${quarterName(l.quarterEnd)}`, ctx.runId, 'dq.losses', [{ field: 'measure', headerName: 'Measure', type: 'text' }, { field: 'ratio', headerName: 'Ratio', type: 'text' }, { field: 'source', headerName: 'From', type: 'text' }], [
                    { measure: 'Actual, annualized', ratio: p2(l.ncoRatio), source: `${l.bank ? 'FFIEC Call Report' : '5300'}, year to date` },
                    ...(bench.plan ? [{ measure: 'Plan', ratio: p2(bench.plan.value), source: bench.plan.source }] : []),
                    ...(bench.peer ? [{ measure: 'Peer median', ratio: p2(bench.peer.value), source: bench.peer.source.replace(/^Peer median:\s*/, '') }] : []),
                  ])]
                : []),
              ...(trend.length > 1 ? [quarterChart(ctx, trend, bench)] : []),
            ],
            sources: lossSources,
            // The chance is for those who see the budget or the stress test.
            // Someone with one branch is offered that branch's own ratio by name: the figures above are the institution's.
            suggestions: [ownBranch(ctx) ? `Why did ${ownBranch(ctx)}’s net charge-off ratio change?` : 'Why did our net charge-off ratio change?', 'Net charge-off ratio by loan type', ...(cu ? ['Is our allowance enough?'] : []), ...(ctx.modules.includes('budget') || ctx.modules.includes('camels') ? ['How likely are net charge-offs to exceed plan?'] : [])],
          };
        },
      },
      {
        name: 'dq_loss_trend',
        description: 'The net charge-off ratio against a year earlier, each recent quarter’s own ratio against plan and peers, and which loan types moved it. Someone who sees one branch gets that branch throughout.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const filed = await dq.lossTrend();
          const by = await dq.lossByCategory(scope(ctx));
          const narrowed = Boolean(ctx.purviewBranches);
          if (!filed.length || (narrowed && !by)) return { text: 'Charge-offs come from the Call Report, which isn’t loaded for this institution.' };
          const bench = await dq.lossBenchmarks();
          const quarters = await dq.lossQuarterly(scope(ctx));
          const own = ownBranch(ctx);
          const who = own ?? (narrowed ? 'your branches' : null);
          const of = who ? ` at ${who}` : '';
          // The institution's own figures are the filed ones; a branch's come from its loans. Year to date against year to date.
          const last = filed.at(-1)!;
          const yearAgo = filed.find((x) => x.quarterEnd === `${Number(last.quarterEnd.slice(0, 4)) - 1}${last.quarterEnd.slice(4)}`) ?? null;
          const now = narrowed ? by!.total.ratio : last.ratio;
          const was = narrowed ? by!.total.priorRatio : (yearAgo?.ratio ?? null);
          const lead = who ? `At ${who}, the` : 'The';
          const moved = `${lead} net charge-off ratio is **${p2(now)}** year to date at ${quarterName(last.quarterEnd)}${was === null ? '.' : `, against **${p2(was)}** a year earlier (${bp(now - was)}).`}`;
          const low = quarters.length ? quarters.reduce((x, y) => (y.ratio < x.ratio ? y : x)) : null;
          const high = quarters.length ? quarters.reduce((x, y) => (y.ratio > x.ratio ? y : x)) : null;
          const range = low && high && quarters.length > 1 ? ` Taken one quarter at a time, the last ${quarters.length} have run from ${p2(low.ratio)} to ${p2(high.ratio)}.` : '';
          const changes = (by?.categories ?? []).filter((c) => c.change !== null && Math.round(c.change * 100) !== 0).sort((x, y) => Math.abs(y.change!) - Math.abs(x.change!));
          const cause = changes.length
            ? ` By loan type, ${changes.slice(0, 4).map((c) => `**${inWords(c.category)}** ${c.change! > 0 ? 'added' : 'took off'} ${Math.abs(Math.round(c.change! * 100))} bp`).join(', ')}. DI can show where the change sits by loan type; it can’t see why borrowers stopped paying.`
            : by?.priorTo
              ? ' No loan type moved it by a basis point.'
              : '';
          const table = narrowed ? ownTable : lossTable;
          return {
            text: `${moved}${range}${cause}`,
            blocks: [
              ...(quarters.length > 1 ? [quarterChart(ctx, quarters, bench, of)] : []),
              ...(by?.priorTo
                ? [moduleTable(table, `What moved it${of}, ${quarterName(by.priorTo)} to ${quarterName(by.to)}`, ctx.runId, 'dq.loss_trend.category', [{ field: 'category', headerName: 'Loan type', type: 'text' }, { field: 'before', headerName: `Net, ${quarterName(by.priorTo)} YTD`, type: 'text' }, { field: 'now', headerName: `Net, ${quarterName(by.to)} YTD`, type: 'text' }, { field: 'change', headerName: 'Effect on the ratio', type: 'text' }], [
                    ...[...by.categories].sort((x, y) => Math.abs(y.change ?? 0) - Math.abs(x.change ?? 0)).map((c) => ({ category: typeName(c.category), before: money(c.priorNet ?? 0), now: money(c.net), change: c.change === null ? '—' : bp(c.change) })),
                    { category: 'All loans', before: money(by.total.priorNet ?? 0), now: money(by.total.net), change: by.total.priorRatio === null ? '—' : bp(by.total.ratio - by.total.priorRatio) },
                  ])]
                : []),
            ],
            sources: narrowed ? ownSources : lossSources,
            suggestions: ['Net charge-off ratio by loan type', 'Which loans were charged off this year?', 'Show delinquency 60+ and net charge-offs by month'],
          };
        },
      },
      {
        name: 'dq_loss_types',
        description: 'The net charge-off ratio of each loan type: its net losses against its own average balance, year to date and annualized, beside the same period a year earlier.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const by = await dq.lossByCategory(scope(ctx));
          if (!by) return { text: 'Charge-offs loan by loan aren’t loaded for this institution.' };
          const highest = [...by.categories].sort((x, y) => y.ratio - x.ratio)[0]!;
          const largest = by.categories[0]!;
          const own = ownBranch(ctx);
          return {
            text: `${own ? `At ${own}, year` : 'Year'} to date at ${quarterName(by.to)}, **${inWords(highest.category)}** loans lose the most for their size, **${p2(highest.ratio)}** annualized, against ${p2(by.total.ratio)} for all loans.${largest.category !== highest.category ? ` The most dollars are in **${inWords(largest.category)}**, ${money(largest.net)} net, ${p2(largest.ratio)}.` : ` They are also the most dollars, ${money(largest.net)} net.`}`,
            blocks: [
              moduleTable(ctx.purviewBranches ? ownTable : lossTable, `Net charge-off ratio by loan type${own ? ` at ${own}` : ''}, ${quarterName(by.to)} year to date`, ctx.runId, 'dq.loss_types', [{ field: 'category', headerName: 'Loan type', type: 'text' }, { field: 'ratio', headerName: 'Ratio, annualized', type: 'text' }, ...(by.priorTo ? [{ field: 'before', headerName: `${quarterName(by.priorTo)} ratio`, type: 'text' as const }] : []), { field: 'net', headerName: 'Net charged off', type: 'text' }, { field: 'average', headerName: 'Average balance', type: 'text' }], [
                ...[...by.categories].sort((x, y) => y.ratio - x.ratio).map((c) => ({ category: typeName(c.category), ratio: p2(c.ratio), before: c.priorRatio === null ? '—' : p2(c.priorRatio), net: money(c.net), average: book(c.average) })),
                { category: 'All loans', ratio: p2(by.total.ratio), before: by.total.priorRatio === null ? '—' : p2(by.total.priorRatio), net: money(by.total.net), average: book(by.total.average) },
              ]),
            ],
            sources: ctx.purviewBranches ? ownSources : lossSources,
            suggestions: ['Why did our net charge-off ratio change?', 'Which loans were charged off this year?'],
          };
        },
      },
      ...(cu ? allowanceTools(dq, () => spec, lossSources) : []),
      {
        name: 'dq_loss_monthly',
        description: '60+ delinquency and net charge-offs month by month over the loan history (two years), side by side. It states no lag: the history is too short to measure one.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          guard(ctx);
          const months = await dq.lossMonthly(scope(ctx));
          if (!months || months.length < 6) return { text: 'There isn’t enough monthly loan history to set delinquency beside charge-offs.' };
          const avg = (xs: typeof months, k: 'ratio60' | 'lossRatio') => xs.reduce((s, x) => s + x[k], 0) / xs.length;
          const recent = months.slice(-6);
          const first = months.slice(0, 6);
          const own = ownBranch(ctx);
          const block: ChartBlock = {
            id: newBlockId('cht'),
            type: 'chart',
            version: '2.0.0',
            title: `60+ delinquency and net charge-offs by month${own ? ` at ${own}` : ''}`,
            subtitle: 'Net charge-offs are each month’s, annualized; single months swing',
            provenance: { agent: spec.agent, runId: ctx.runId, operations: ['dq.loss_monthly'], sources: ownSources },
            freshness: { kind: 'nightly_build', asOf: `${months.at(-1)!.month}T00:00:00Z` },
            a11y: { summary: `Line chart of 60+ delinquency and annualized net charge-offs by month from ${months[0]!.label} to ${months.at(-1)!.label}.` },
            data: {
              chartType: 'line',
              dataset: { dimensions: [{ name: 'x', displayName: 'Month', type: 'ordinal' }, { name: 'dq', displayName: '60+ delinquency' }, { name: 'nco', displayName: 'Net charge-offs' }], source: months.map((x) => [x.label, Math.round(x.ratio60 * 100) / 100, Math.round(x.lossRatio * 100) / 100]) },
              series: [{ name: '60+ delinquency', encode: { x: 'x', y: 'dq' } }, { name: 'Net charge-offs, annualized', encode: { x: 'x', y: 'nco' } }],
              axes: { y: [{ unit: 'percent', fromZero: true }] },
              legend: true,
            },
          };
          const span = (xs: typeof months) => `${xs[0]!.label} to ${xs.at(-1)!.label}`;
          const moved = (k: 'ratio60' | 'lossRatio') => {
            const d = Math.round((avg(recent, k) - avg(first, k)) * 100);
            return d === 0 ? 'held level' : `${d > 0 ? 'rose' : 'fell'} ${Math.abs(d)} bp`;
          };
          return {
            text: `${own ? `At ${own}, 60+` : '60+'} delinquency **${moved('ratio60')}** and annualized net charge-offs **${moved('lossRatio')}**, comparing ${span(recent)} with ${span(first)}: delinquency averaged ${p2(avg(recent, 'ratio60'))} against ${p2(avg(first, 'ratio60'))}, charge-offs ${p2(avg(recent, 'lossRatio'))} against ${p2(avg(first, 'lossRatio'))}. Charge-offs usually trail delinquency by some months, but DI doesn’t state a lag for ${own ?? 'this institution'}: ${months.length} months is too short to measure one.`,
            blocks: [
              block,
              moduleTable(ownTable, `Month by month${own ? ` at ${own}` : ''}`, ctx.runId, 'dq.loss_monthly', [{ field: 'month', headerName: 'Month', type: 'text' }, { field: 'dq', headerName: '60+ delinquency', type: 'text' }, { field: 'net', headerName: 'Net charged off', type: 'text' }, { field: 'nco', headerName: 'Annualized', type: 'text' }], [...months].reverse().map((x) => ({ month: x.label, dq: p2(x.ratio60), net: money(x.net), nco: p2(x.lossRatio) }))),
            ],
            sources: ownSources,
            suggestions: ['What are our roll rates?', 'Why did our net charge-off ratio change?'],
          };
        },
      },
    ],
  };
  return spec;
}
