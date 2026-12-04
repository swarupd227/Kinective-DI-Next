// Compliance & Problem Management agent (spec 24.24). It logs and finds issues, escalates them and
// drafts case summaries from the record. It proposes a source and category for a person to confirm,
// and never decides whether something is a regulatory complaint under a rule. Closing an issue from
// a regulator is high risk, with the issue number typed (AI-AGT-241).
import { z } from 'zod';
import { CoreError, findPerson, ISSUE_REGULATORS, ISSUE_ROOT_CAUSES, type BalanceHistoryService, type GeographyService, type InsiderService, type IssueService } from '@dinext/di-core';
import type { Pool } from '@dinext/tenant-db';
import { aboutPeople, moduleTable, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';

const need = (ctx: ModuleContext) => {
  if (!ctx.modules.includes('compliance')) throw new CoreError('NO_ACCESS', 'Compliance issues aren’t part of your DI access.');
};

const CATEGORY_WORDS: [RegExp, string][] = [[/\bfees?\b|\bcharge/i, 'Fees'], [/\boverdraft/i, 'Overdraft'], [/\bcard\b|\bdispute|\bfraud/i, 'Card dispute'], [/\bloan\b|\bpayment\b|\bpayoff/i, 'Loan servicing'], [/\blocked\b|\blogin\b|\baccess\b|\bfrozen/i, 'Account access']];
/** A first suggestion for a person to confirm on the card, never a classification. */
export const proposeCategory = (text: string) => CATEGORY_WORDS.find(([w]) => w.test(text))?.[1] ?? 'Service';

const SOURCES = ['Call In', 'Branch', 'Email', 'BBB', ...ISSUE_REGULATORS];
const longDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const label = (id: number) => `issue #${id}`;
/** Capitalized words after "at", "in" or "for" that aren't a branch: question words, sources, months. */
const NOT_BRANCH = ['The', 'My', 'Our', 'What', 'Who', 'That', 'Today', 'All', 'Every', 'Each', 'Branch', 'Call', 'Email', 'Member', 'Members', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** The branch a question names ("open complaints for Westport"), checked against real branch names when the tool runs. */
export const namedBranch = (t: string) => [/\b(?:at|in|for) ([A-Z][a-z]+)\b/g, /\b([A-Z][a-z]+)['’]s\b/g].flatMap((re) => [...t.matchAll(re)].map((x) => x[1]!)).find((w) => !NOT_BRANCH.includes(w));

/** Loans to insiders: directors, officials, executive officers, principal shareholders, employees. */
export const INSIDER = /\binsider (loans?|lending|credit)\b|\breg(ulation)? ?o\b|\b215\.4\b|\b701\.21\b|\bloans? to (our )?(insiders|officials|directors|the board|board members|executive officers|employees|staff)\b|\b(official|director|employee|staff)[- ]owned loans?\b|\b(officials|directors|employees)['’] loans\b/i;

/** Voided and reversed transactions, fee refunds by employee, returned loan payments (ESP phase 4). */
export const REVERSALS = /\b(?:voided|reversed|voids|reversals?)\b[^.?!]*\b(?:transactions?|fees?|payments?|entries)\b|\b(?:transactions?|fees?|payments?|entries)\b[^.?!]*\b(?:voided|reversed)\b|\bfee (?:reversals?|refunds?)\b|\brefund(?:ed|s|ing)? (?:the most |so many |more )?fees\b|\breturned (?:loan )?payments\b/i;

/** Lending by the income level of the borrower's census tract (ESP phase 8): CRA and fair-lending reviews. */
export const LMI_REQUEST =
  /\bcra\b|\bcommunity reinvestment\b|\blow[- ](?:and|&|to)[- ]moderate[- ]income\b|\blmi\b|\b(?:low|moderate)[- ]income (?:tracts?|areas?|neighbou?rhoods?|census tracts?)\b|\bcensus tracts?\b|\bassessment area\b|\bunderserved (?:areas?|tracts?|neighbou?rhoods?|communities)\b|\bredlining\b/i;

export function complianceModule(issues: IssueService, pool: Pool, insiders?: InsiderService, history?: BalanceHistoryService, geo?: GeographyService): ModuleSpec {
  /** A branch the question named: a real one the viewer may see, or nothing for a word that isn't a branch. */
  const branchOf = async (asked: string | undefined, ctx: ModuleContext) => {
    const name = asked?.trim().toLowerCase();
    if (!name) return undefined;
    const [rows] = await pool.query('SELECT name FROM cdm_location ORDER BY int_id');
    const found = (rows as { name: string }[]).map((r) => r.name).find((b) => b.toLowerCase() === name);
    if (!found) return undefined;
    const mine = ctx.purviewBranches;
    if (mine && !mine.includes(found)) throw new CoreError('NO_ACCESS', `That’s outside the branches you can see, so I can’t show ${found}’s issues. Your access covers ${mine.join(', ')}.`);
    return found;
  };
  const spec: ModuleSpec = {
    id: 'compliance',
    prefix: 'cpm',
    agent: 'Compliance & Problem Management',
    request: new RegExp(`${/\b(complaints?|CFPB|NCUA|OCC|FDIC|BBB|root causes?)\b|\bregulatory issues?\b|\bopen issues\b|\bcompliance issues?\b|\b(past[- ]due|overdue) issues\b|\b(?:issue|case) #?\d{3,}\b|\binsider (loans?|lending|credit)\b|\breg(ulation)? ?o\b|\b215\.4\b|\b701\.21\b|\bloans? to (our )?(insiders|officials|directors|the board|board members|executive officers)\b|\b(official|director|employee|staff)[- ]owned loans?\b/.source}|${REVERSALS.source}|${LMI_REQUEST.source}`, 'i'),
    noAccess: 'Compliance issues aren’t part of your DI access.',
    sources: [{ kind: 'table', label: 'Issues', ref: 'table:cpm_issue' }],
    prompt: ({ tenant, user, title }) => `You are the Compliance & Problem Management agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) works member and regulatory issues.

- "Which regulatory issues are open more than 3 weeks?": cpm_issues_list. Three weeks is older_than_days 21.
- "Show the open complaints for Westport": cpm_issues_list with branch "Westport".
- "Summarize case 4471": cpm_issue_get.
- "What are the top root causes?": cpm_root_causes.
- "Log a complaint from James Lee about a double fee": cpm_issue_create. Don't decide if it's a regulatory complaint under any rule: a person confirms the source on the card.
- "Show our insider loans", "are we within Regulation O?", "loans to directors and officials": cpm_insider_loans. It reports the record; whether something is a violation is for the compliance officer.
- "Show voided and reversed transactions", "who refunds the most fees?", "any returned loan payments?": cpm_reversals. It reports the record; whether a refund was wrong is for the branch manager or compliance officer.
- "How much do we lend in low- and moderate-income tracts?", "CRA", "lending by census tract income": cpm_lmi. It reports where loans went against where households live; whether lending meets the institution's obligations is the compliance officer's call.
- "Escalate issue 3307": cpm_issue_escalate. "Close issue 3307 with resolution: ...": cpm_issue_close, with a root cause only if the user gave one.`,
    today: async (ctx) => {
      const f = await issues.list({ overdueOnly: true }, ctx);
      if (!f.count) return null;
      const reg = f.items.filter((i) => i.kind === 'regulatory').length;
      return { id: 'issues', title: `${f.count} ${f.count === 1 ? 'issue' : 'issues'} past due`, why: `${reg ? `${reg} regulatory. ` : ''}The oldest has been open ${f.oldestDays} days.`, badge: 'Past due', ask: 'Show my overdue open issues', weight: reg ? 110 : 70 };
    },
    plan: (text) => {
      const t = text.trim().replace(/[.!?]+$/, '');
      const id = Number(/\b(?:issue|case) #?(\d{3,})\b/i.exec(t)?.[1] ?? NaN);
      if (INSIDER.test(t) && !id && !/^\s*log\b/i.test(t)) return { tool: 'cpm_insider_loans', args: {} };
      if (LMI_REQUEST.test(t) && !id && !/^\s*log\b/i.test(t)) return { tool: 'cpm_lmi', args: {} };
      if (REVERSALS.test(t) && !id && !/^\s*log\b/i.test(t)) return { tool: 'cpm_reversals', args: {} };
      if (/^\s*log\b|\b(log|record|open) (a |an )?(complaint|issue)\b/i.test(t)) {
        const who = /\bfrom ((?:[A-Z][\w'-]*\s?){1,3})/.exec(t)?.[1]?.trim();
        if (!who) return { say: 'Who is the complaint from?' };
        return { tool: 'cpm_issue_create', args: { member: who, summary: /\babout (.+)$/i.exec(t)?.[1] ?? t, ...(SOURCES.find((s) => new RegExp(`\\b${s}\\b`, 'i').test(t)) ? { source: SOURCES.find((s) => new RegExp(`\\b${s}\\b`, 'i').test(t)) } : {}) } };
      }
      if (/\bescalate\b/i.test(t) && id) return { tool: 'cpm_issue_escalate', args: { issue_id: id } };
      if (/\bclose\b/i.test(t) && id) {
        const cause = ISSUE_ROOT_CAUSES.find((c) => new RegExp(`\\broot cause:?\\s*${c}\\b`, 'i').test(t));
        return { tool: 'cpm_issue_close', args: { issue_id: id, resolution: /\bresolution:?\s*(.+?)(?:,?\s*root cause.*)?$/i.exec(t)?.[1] ?? '', ...(cause ? { root_cause: cause } : {}) } };
      }
      if (id) return { tool: 'cpm_issue_get', args: { issue_id: id } };
      if (/\broot causes?\b/i.test(t)) return { tool: 'cpm_root_causes', args: {} };
      const weeks = /\b(?:more than|over|older than) (\d+) weeks?\b/i.exec(t);
      const days = /\b(?:more than|over|older than) (\d+) days?\b/i.exec(t);
      const branch = namedBranch(t);
      return { tool: 'cpm_issues_list', args: { ...(branch ? { branch } : {}), ...(/\bregulatory\b/i.test(t) ? { kind: 'regulatory' } : {}), ...(SOURCES.find((s) => new RegExp(`\\b${s}\\b`).test(t)) ? { source: SOURCES.find((s) => new RegExp(`\\b${s}\\b`).test(t)) } : {}), ...(weeks ? { older_than_days: Number(weeks[1]) * 7 } : days ? { older_than_days: Number(days[1]) } : {}), ...(/\boverdue\b/i.test(t) ? { overdue_only: true } : {}) } };
    },
    tools: [
      {
        name: 'cpm_lmi',
        description: 'Loans made over the last 12 months by the income level of the borrower’s census tract (low, moderate, middle, upper), against the share of the market’s households in tracts of each level; the share in low- and moderate-income tracts by branch and product.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx: ModuleContext) => {
          if (!ctx.modules.includes('compliance')) throw new CoreError('NO_ACCESS', 'Compliance issues aren’t part of your DI access.');
          const x = geo ? await geo.lmi(12, ctx.purviewBranches ?? undefined) : null;
          if (!x) return { text: 'Census geography isn’t loaded for this institution yet, so DI can’t place loans in tracts.' };
          const low = x.byLevel.find((l) => l.level === 'Low')!;
          const mod = x.byLevel.find((l) => l.level === 'Moderate')!;
          const sorted = [...x.byBranch].filter((b) => b.loans >= 50).sort((a, b) => a.lmiPct - b.lmiPct);
          const lowest = sorted[0];
          const gap = Math.round((x.lmi.householdsPct - x.lmi.lmiPct) * 10) / 10;
          return {
            text: [
              `Of the ${x.geocoded.toLocaleString('en-US')} loans made over the last 12 months that geocode to a tract, **${x.lmi.lmiPct}% went to borrowers in low- and moderate-income tracts** (${low.loansPct}% low, ${mod.loansPct}% moderate), where ${x.lmi.householdsPct}% of the market’s households live.`,
              gap > 2 ? `That is ${gap} points below where households live.` : gap < -2 ? `That is ${Math.abs(gap)} points above where households live.` : 'That is in line with where households live.',
              lowest && sorted.length > 1 ? `${lowest.name} has the lowest share, ${lowest.lmiPct}% of its ${lowest.loans.toLocaleString('en-US')} loans.` : '',
              x.loans > x.geocoded ? `${(x.loans - x.geocoded).toLocaleString('en-US')} loans didn’t geocode to a tract and are left out.` : '',
              'Whether this meets the institution’s obligations is the compliance officer’s call.',
            ].filter(Boolean).join(' '),
            blocks: [
              moduleTable(spec, 'Loans by tract income level, last 12 months', ctx.runId, 'compliance.lmi.level', [{ field: 'level', headerName: 'Tract income', type: 'text' }, { field: 'tracts', headerName: 'Tracts', type: 'count' }, { field: 'households', headerName: 'Households', type: 'text' }, { field: 'loans', headerName: 'Loans', type: 'count' }, { field: 'share', headerName: 'Share of loans', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }], x.byLevel.map((l) => ({ level: l.level, tracts: l.tracts, households: `${l.householdsPct}%`, loans: l.loans, share: `${l.loansPct}%`, amount: l.amount }))),
              moduleTable(spec, 'Share in low- and moderate-income tracts by branch', ctx.runId, 'compliance.lmi.branch', [{ field: 'name', headerName: 'Branch', type: 'text' }, { field: 'loans', headerName: 'Loans', type: 'count' }, { field: 'lmi', headerName: 'In LMI tracts', type: 'count' }, { field: 'share', headerName: 'Share', type: 'text' }], x.byBranch.map((b) => ({ name: b.name, loans: b.loans, lmi: b.lmi, share: `${b.lmiPct}%` }))),
              moduleTable(spec, 'Share in low- and moderate-income tracts by product', ctx.runId, 'compliance.lmi.product', [{ field: 'name', headerName: 'Product', type: 'text' }, { field: 'loans', headerName: 'Loans', type: 'count' }, { field: 'lmi', headerName: 'In LMI tracts', type: 'count' }, { field: 'share', headerName: 'Share', type: 'text' }], x.byProduct.map((b) => ({ name: b.name, loans: b.loans, lmi: b.lmi, share: `${b.lmiPct}%` }))),
            ],
            sources: [{ kind: 'table', label: 'Census tracts and where each address geocodes', ref: 'table:cen_address_map' }],
          };
        },
      },
      {
        name: 'cpm_insider_loans',
        description: 'Loans to insiders: directors, committee members, executive officers, principal shareholders (officials) and employees. Each official’s open loans and commitments against the board-approval threshold (Regulation O for a bank, NCUA 701.21(d) for a credit union), loans made without a recorded board approval, a bank’s lending limit and the aggregate against capital, and employees’ loans.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const r = insiders ? await insiders.loans() : null;
          if (!r) return { text: 'Insiders and their loans aren’t loaded for this institution.' };
          const money = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : `$${Math.round(n).toLocaleString('en-US')}`);
          const who = r.bank ? 'directors, executive officers and principal shareholders' : 'directors, committee members and executive officers';
          const missing = r.exceptions.flatMap((x) => x.unapproved.map((l) => ({ ...l, name: x.name, title: x.title })));
          const exceptions = missing.length
            ? ` **${missing.length} ${missing.length === 1 ? 'loan has' : 'loans have'} no board approval on record** though the official is over the threshold: ${missing.map((l) => `${l.name} (${l.title}), ${/^[aeiou]/i.test(l.category) ? 'an' : 'a'} ${l.category.toLowerCase()} loan of ${money(l.original)} opened ${l.opened}`).join('; ')}. Worth confirming with the board minutes before the next exam.`
            : ' Every loan over the threshold has the board’s approval on record.';
          const limit = r.bank && r.aggregateToCapital !== null ? ` Together insiders’ credit is ${r.aggregateToCapital.toFixed(1)}% of capital (the limit is 100%)${r.exceptions.some((x) => x.overLendingLimit) ? '; one insider is over the 15% lending limit' : ', and each insider is within the 15% lending limit'}.` : '';
          return {
            text: `Under ${r.rule}, **${r.officials.borrowers} of ${r.officials.people}** ${who} borrow from us: **${r.officials.loans} loans, ${money(r.officials.balance)}** outstanding. ${r.needingApproval} ${r.needingApproval === 1 ? 'is' : 'are'} over the ${money(r.threshold)} board-approval threshold.${exceptions}${limit} Employees hold ${r.employees.loans} loans (${money(r.employees.balance)}) across ${r.employees.borrowers} people; their rates should come from a benefit program open to all staff. Whether anything is a violation is the compliance officer’s call.`,
            blocks: [
              moduleTable(spec, 'Insiders and their loans', ctx.runId, 'cpm.insiders', [{ field: 'name', headerName: 'Name', type: 'text' }, { field: 'title', headerName: 'Role', type: 'text' }, { field: 'loans', headerName: 'Open loans', type: 'number' }, { field: 'committed', headerName: 'Loans and lines', type: 'currency' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'approval', headerName: 'Board approval', type: 'text' }], r.list.filter((x) => x.loans).map((x) => ({ name: x.name, title: x.title, loans: x.loans, committed: Math.round(x.committed), balance: Math.round(x.balance), approval: x.kind === 'Employee' ? 'Not required' : !x.needsApproval ? 'Under threshold' : x.unapproved.length ? `Missing (${x.unapproved.length})` : 'On record' }))),
            ],
            suggestions: ['Show the open regulatory issues'],
          };
        },
      },
      {
        name: 'cpm_reversals',
        description: 'Voided and reversed transactions over the last 30 days: teller entries keyed wrong and voided, fees charged and refunded by employee (and whether one refunds far more than the others at the branch), and loan payments returned unpaid.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const r = history ? await history.exceptions() : null;
          if (!r) return { text: 'Voided and reversed transactions aren’t loaded for this institution; DI keeps posted transactions only.' };
          const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
          const out = r.standsOut[0];
          const flag = out
            ? ` **${out.name}** at ${out.branch} refunded **${out.reversals} fees (${money(out.amount)})**, ${out.againstPeers!.toFixed(1)} times the average of the other reps there${out.topMember && out.topMember.reversals >= 4 ? `, ${out.topMember.reversals} of them for ${out.topMember.name}` : ''}. Worth a look by the branch manager.`
            : ' No rep’s refunds stand out from the others at the same branch.';
          return {
            text: `From ${longDate(r.from)} to ${longDate(r.to)}: **${r.voids} entries voided** and keyed again, **${r.feeRefunds.count} fees refunded** (${money(r.feeRefunds.amount)}) and **${r.returnedPayments.count} loan payments returned** unpaid (${money(r.returnedPayments.amount)}).${flag} None of these moved a balance: posted transactions leave out what was voided and the pairs that cancel. Whether a refund was wrong is the branch manager’s or compliance officer’s call.`,
            blocks: [
              moduleTable(spec, 'Fee refunds by employee', ctx.runId, 'cpm.reversals.reps', [{ field: 'name', headerName: 'Employee', type: 'text' }, { field: 'branch', headerName: 'Branch', type: 'text' }, { field: 'refunds', headerName: 'Fees refunded', type: 'number' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'peers', headerName: 'Against others at the branch', type: 'text' }, { field: 'member', headerName: 'Most for one member', type: 'text' }], r.reps.map((x) => ({ name: x.name, branch: x.branch, refunds: x.reversals, amount: Math.round(x.amount), peers: x.againstPeers === null ? '—' : `${x.againstPeers.toFixed(1)}×`, member: x.topMember ? `${x.topMember.name} (${x.topMember.reversals})` : '—' }))),
              moduleTable(spec, 'Voided and reversed, by reason', ctx.runId, 'cpm.reversals.reasons', [{ field: 'kind', headerName: 'Kind', type: 'text' }, { field: 'account', headerName: 'Account', type: 'text' }, { field: 'reason', headerName: 'Reason', type: 'text' }, { field: 'count', headerName: 'Count', type: 'number' }, { field: 'amount', headerName: 'Amount', type: 'currency' }], r.byKind.map((x) => ({ kind: x.kind, account: x.account, reason: x.reason, count: x.count, amount: Math.round(x.amount) }))),
            ],
            suggestions: ['Show the open regulatory issues'],
          };
        },
      },
      {
        name: 'cpm_issues_list',
        description: 'Open issues, oldest first, with owner and status. Filter by kind, source, age or branch.',
        input: z.object({ branch: z.string().max(40).optional(), kind: z.enum(['customer', 'regulatory']).optional(), source: z.string().max(24).optional(), older_than_days: z.number().int().min(0).max(365).optional(), overdue_only: z.boolean().optional() }).strict(),
        run: async (a: { branch?: string; kind?: string; source?: string; older_than_days?: number; overdue_only?: boolean }, ctx) => {
          need(ctx);
          const branch = await branchOf(a.branch, ctx);
          const f = await issues.list({ kind: a.kind, source: a.source, olderThan: a.older_than_days, overdueOnly: a.overdue_only, branch }, ctx);
          const at = branch ? ` at ${branch}` : '';
          if (!f.count) return { text: `No open issues${at} match that.` };
          const by = f.bySource.map((s) => `${s.count} ${s.source}`).join(', ');
          return {
            text: `**${f.count} ${f.count === 1 ? 'issue' : 'issues'}${at}**: ${by}. The oldest has been open **${f.oldestDays} days**.`,
            blocks: [aboutPeople(moduleTable(spec, 'Issues', ctx.runId, 'cpm.issue.list', [{ field: 'id', headerName: 'Issue', type: 'text' }, { field: 'member', headerName: 'Member', type: 'text' }, { field: 'source', headerName: 'Source', type: 'text' }, { field: 'opened', headerName: 'Opened', type: 'date' }, { field: 'age', headerName: 'Age', type: 'days' }, { field: 'owner', headerName: 'Owner', type: 'text' }, { field: 'status', headerName: 'Status', type: 'text' }], f.items.slice(0, 25).map((i) => ({ id: `#${i.issueId}`, member: `${i.member} (…${i.last4})`, source: i.source, opened: i.opened, age: i.ageDays, owner: i.owner ?? 'Unassigned', status: i.overdue ? `${i.status}, past due` : i.status })), f.asOf), f.items.slice(0, 25).map((i) => i.partyId))],
            suggestions: f.items.slice(0, 1).map((i) => `Summarize case ${i.issueId}`),
          };
        },
      },
      {
        name: 'cpm_issue_get',
        description: 'One issue with its full history, as a draft summary quoting dates and actions from the record.',
        input: z.object({ issue_id: z.number().int().positive() }).strict(),
        run: async (a: { issue_id: number }, ctx) => {
          need(ctx);
          const i = await issues.get(a.issue_id, ctx);
          const steps = i.history.map((h) => `${longDate(h.at)}: ${h.action}${h.note ? `. ${h.note}` : ''}`);
          return {
            text: `**AI draft – verify before use.** Issue #${i.issueId} is a ${i.kind} ${i.category.toLowerCase()} issue from ${i.source}, for ${i.member}: ${i.summary}. It opened on ${longDate(i.opened)}, is **${i.status}**, and is with ${i.owner ?? 'nobody yet'}.${i.resolution ? ` Resolution: ${i.resolution}${i.rootCause ? ` Root cause: ${i.rootCause}.` : ''}` : ` It’s due by ${longDate(i.resolveBy)}.`}\n\n${steps.map((s) => `- ${s}`).join('\n')}`,
            suggestions: i.closed ? [] : [`Escalate issue ${i.issueId} to the compliance officer`],
          };
        },
      },
      {
        name: 'cpm_root_causes',
        description: 'Root causes of issues closed in the last 90 days, largest first.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const r = await issues.rootCauses(ctx);
          if (!r.causes.length) return { text: 'No issues with a root cause closed in the last 90 days.' };
          const [top] = r.causes;
          return { text: `**${top!.cause}** is the top root cause, with ${top!.count} of the ${r.causes.reduce((n, c) => n + c.count, 0)} issues closed in the last 90 days.`, blocks: [moduleTable(spec, 'Root causes', ctx.runId, 'cpm.issue.list', [{ field: 'cause', headerName: 'Root cause', type: 'text' }, { field: 'count', headerName: 'Issues', type: 'count' }], r.causes, r.asOf)] };
        },
      },
      {
        name: 'cpm_issue_create',
        description: 'Prepare a new issue for a member. Source and category are proposals a person confirms on the card. Returns approval_required.',
        input: z.object({ member: z.string().min(2).max(80), summary: z.string().min(3).max(200), source: z.string().max(24).optional(), category: z.string().max(40).optional() }).strict(),
        run: async (a: { member: string; summary: string; source?: string; category?: string }, ctx) => {
          need(ctx);
          const who = await findPerson(pool, a.member, ctx);
          const source = SOURCES.find((s) => s.toLowerCase() === a.source?.toLowerCase()) ?? 'Call In';
          const category = a.category ?? proposeCategory(a.summary);
          return { change: { summary: `Log a ${category.toLowerCase()} issue for ${who.name}`, changes: [{ label: 'Member', before: '—', after: `${who.name}, ${who.branch}` }, { label: 'Source (proposed)', before: '—', after: source }, { label: 'Category (proposed)', before: '—', after: category }, { label: 'Summary', before: '—', after: a.summary }], text: `I’ve prepared an issue for **${who.name}**. The source and category are my proposal, so please check them.`, done: `Logged the issue for **${who.name}**. Its due dates come from the ${source} service level.`, risk: 'medium', apply: { partyId: who.partyId, branchId: who.branchId, source, category, summary: a.summary, ownerId: ctx.employeeId ?? null } } };
        },
        apply: async (p: Parameters<IssueService['create']>[0], meta, ctx) => void (await issues.create(p, { approvalId: meta.approvalId, actor: ctx.user.name })),
      },
      {
        name: 'cpm_issue_escalate',
        description: 'Prepare an escalation of an issue to the compliance officer. Returns approval_required.',
        input: z.object({ issue_id: z.number().int().positive(), note: z.string().max(300).optional() }).strict(),
        run: async (a: { issue_id: number; note?: string }, ctx) => {
          need(ctx);
          const i = await issues.get(a.issue_id, ctx);
          if (i.closed) throw new CoreError('INVALID', `${label(i.issueId)} is already closed.`);
          return { change: { summary: `Escalate ${label(i.issueId)} to the compliance officer`, changes: [{ label: `#${i.issueId}, ${i.member}`, before: i.status, after: 'Escalated' }], text: `I’ve prepared the escalation of ${label(i.issueId)}.`, done: `Escalated ${label(i.issueId)} to the compliance officer.`, risk: 'medium', apply: { issueId: i.issueId, note: a.note ?? null } } };
        },
        apply: async (p: { issueId: number; note: string | null }, _m, ctx) => issues.escalate(p.issueId, p.note, { actor: ctx.user.name }),
      },
      {
        name: 'cpm_issue_close',
        description: 'Prepare closing an issue. A resolution is required, and a regulatory issue also needs a root cause. Closing one from a regulator is high risk. Returns approval_required.',
        input: z.object({ issue_id: z.number().int().positive(), resolution: z.string().max(300).optional(), root_cause: z.string().max(40).optional() }).strict(),
        run: async (a: { issue_id: number; resolution?: string; root_cause?: string }, ctx) => {
          need(ctx);
          const i = await issues.get(a.issue_id, ctx);
          if (i.closed) throw new CoreError('INVALID', `${label(i.issueId)} is already closed.`);
          if (!a.resolution?.trim()) throw new CoreError('INVALID', `What was the resolution for ${label(i.issueId)}?`);
          const cause = ISSUE_ROOT_CAUSES.find((c) => c.toLowerCase() === a.root_cause?.toLowerCase()) ?? null;
          if (i.kind === 'regulatory' && !cause) throw new CoreError('INVALID', `Closing a regulatory issue needs a root cause: ${ISSUE_ROOT_CAUSES.join(', ')}. Which one is it?`);
          const regulator = ISSUE_REGULATORS.includes(i.source);
          return { change: { summary: `Close ${label(i.issueId)} from ${i.source}`, changes: [{ label: `#${i.issueId}, ${i.member}`, before: i.status, after: 'Closed' }, { label: 'Resolution', before: '—', after: a.resolution }, ...(cause ? [{ label: 'Root cause', before: '—', after: cause }] : [])], text: `I’ve prepared the close of ${label(i.issueId)}.${regulator ? ' It’s from a regulator, so it has to be confirmed on screen.' : ''}`, done: `Closed ${label(i.issueId)}. It stays on the record for examiners.`, risk: regulator ? 'high' : 'medium', ...(regulator ? { typed: { prompt: `Type ${i.issueId} to close this ${i.source} issue`, expected: String(i.issueId) } } : {}), apply: { issueId: i.issueId, resolution: a.resolution, rootCause: cause } } };
        },
        apply: async (p: { issueId: number; resolution: string; rootCause: string | null }, _m, ctx) => issues.close(p.issueId, p.resolution, p.rootCause, { actor: ctx.user.name }),
      },
    ],
  };
  return spec;
}
