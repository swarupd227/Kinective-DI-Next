// The Morning Briefing for a branch manager: who is moving money out of the branch, the complaint
// past its deadline, who on the team is behind pace and the member appointments today. Each part ends
// in something to do: retention calls handed to staff, a task for whoever meets a member without
// checking, taking the complaint on. DI never contacts a member: the calls are staff tasks, with the
// opening line drafted for whoever makes them.
import { z } from 'zod';
import type { ListBlock } from '@dinext/block-schemas';
import { CoreError, type Appointment, type GoalsService, type IssueService, type MoneyLeaving, type MorningService, type OnboardingService, type ReferralService, type Scorecard, type TaskService } from '@dinext/di-core';
import { newBlockId } from './answer.ts';
import { askLink, moduleTable, withRowActions, withTableActions, type ModuleContext, type ModuleSpec, type ModuleWork } from './moduleAgent.ts';
import type { MemberLink } from './records.ts';

export const MORNING_AGENT = 'Morning Briefing';
/** The referral type a retention call is, the same one the Retention agent creates. */
const CALL_TYPE = 'retention_follow_up';
export const MORNING_CALL_CAP = 30;
const TOP = 10;

export const MONEY_LEAVING_REQUEST = /\b(?:who(?:['’]s| is) |members? |customers? )?(?:moving|taking|pulling) (?:their )?money out\b|\bmoney (?:leaving|going out of|walking out of) (?:my |the |our )?branch\b|\bmoney leaving\b|\bwhose money is leaving\b/i;
export const MORNING_REQUEST = /\b(?:my |the |a )?morning (?:brief(?:ing)?|summary|update)\b|\bbrief me (?:on|for) (?:my |the )?(?:day|morning)\b|\bwhat happened (?:at|in) (?:my |the )?branch\b/i;
const APPOINTMENTS_REQUEST = /\b(?:today['’]s|my branch['’]s|the branch['’]s|our) (?:member )?appointments\b|\bwho (?:is|are) (?:my team |we )?(?:meeting|seeing) today\b|\bappointments? today\b/i;
const CALLS = /\b(?:create|make|set up|hand out|assign)\b[^.?!]{0,40}\b(?:retention )?calls?\b[^.?!]{0,60}\b(?:money|moving|leaving)\b|\bassign (?:a )?retention call for\b|\bcreate (?:a )?retention call for\b/i;
const CHECKING_FLAG = /\bremind\s+(.+?)\s+to offer checking to\s+(.+?)(?:\s+at\s+[\d:]+\s*(?:am|pm)?)?\s*$/i;
const TAKE = /\btake (?:ownership of|over|on) (?:issue |case |complaint )?#?(\d{3,7})\b/i;
/** "Where is Aaron Ibrahim's money going?" (S2). */
export const MONEY_TRAIL = /\b[Ww]here (?:is|did|has|does) ((?:[A-Z][\w.'’-]*)(?: [A-Z][\w.'’-]+)?)['’]s money (?:go|going|gone|went)\b|\b[Ww]here is the money going for ((?:[A-Z][\w.'’-]*)(?: [A-Z][\w.'’-]+)?)(?:, (?:number )?ending (\d{4}))?/;
const NO_ACCESS = 'The morning briefing is for branch managers.';

const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const short = (n: number) => (n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `$${Math.round(n / 1_000)}K` : usd(n));
const one = (n: number, a: string, b: string) => `${n.toLocaleString('en-US')} ${n === 1 ? a : b}`;
const first = (name: string) => name.split(/\s+/)[0]!;
/** "2026-09-29" as "Sep 29". */
const on = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const time = (startsAt: string) => {
  const [h, m] = startsAt.slice(11, 16).split(':').map(Number) as [number, number];
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
};

/** The opening line a staff member can use, for the reason the money is leaving. */
export function openingLine(m: Pick<MoneyLeaving, 'name' | 'signals'>, branch: string, staff?: string) {
  const why = m.signals.includes('Direct deposit stopped') ? 'I noticed your direct deposit stopped coming to us' : m.signals.includes('Share closed') ? 'I saw you closed one of your accounts with us' : 'I noticed a large amount moved out of your account';
  return `“Hi ${first(m.name)}, it’s ${staff ? first(staff) : '[your name]'} at ${branch}. ${why}, and wanted to check everything’s all right and whether we can help.”`;
}

/** Month-to-date against pace: the share of the month gone, and each counted goal against that share of its target. */
export function pace(c: Pick<Scorecard, 'goals' | 'periodEnd' | 'asOf'>) {
  const end = new Date(`${c.periodEnd}T00:00:00Z`);
  const elapsed = Math.min(1, new Date(`${c.asOf}T00:00:00Z`).getUTCDate() / end.getUTCDate());
  const behind = c.goals
    .filter((g) => !g.qualifier && g.unit !== 'score' && g.target > 0 && g.actual < g.target * elapsed)
    .map((g) => ({ name: g.name, unit: g.unit, actual: g.actual, expected: Math.round(g.target * elapsed), short: Math.round(g.target * elapsed - g.actual) }));
  return { elapsed, behind };
}

export interface MorningDeps {
  morning: MorningService;
  issues: IssueService;
  goals: GoalsService;
  referrals: ReferralService;
  tasks: TaskService;
  people: Pick<OnboardingService, 'colleague' | 'lightestColleague'>;
  memberLink?: MemberLink | null;
  /** The work day: the day after the last build, as the calendar counts it. */
  today: () => string;
  /** The institution's name, for the opening line. */
  institution?: string;
}

export interface Morning {
  branch: string;
  asOf: string;
  leaving: Awaited<ReturnType<MorningService['moneyLeaving']>>;
  overdueIssue: Awaited<ReturnType<IssueService['list']>>['items'][number] | null;
  overdueIssues: number;
  behind: { name: string; employeeId: number; role: string; goals: ReturnType<typeof pace>['behind'] }[];
  appointments: Appointment[];
}

const branchOf = (ctx: ModuleContext) => {
  if (!ctx.modules.includes('morning')) throw new CoreError('NO_ACCESS', NO_ACCESS);
  const b = ctx.purviewBranches;
  if (!b || b.length !== 1) throw new CoreError('NO_ACCESS', 'The morning briefing covers one branch, the one you manage.');
  return b[0]!;
};

/** Everything the briefing says, read once. A part that fails is left out, never the whole morning. */
export async function readMorning(deps: MorningDeps, ctx: ModuleContext): Promise<Morning> {
  const branch = branchOf(ctx);
  const day = deps.today();
  const [leaving, issues, team, appointments] = await Promise.all([
    deps.morning.moneyLeaving([branch]).catch(() => null),
    deps.issues.list({ overdueOnly: true, branch }, ctx).catch(() => ({ items: [], count: 0 })),
    deps.goals.team(branch, { employeeId: ctx.employeeId, leads: true }, ctx).catch(() => [] as Scorecard[]),
    deps.morning.appointments([branch], day).catch(() => []),
  ]);
  // The one furthest past its deadline: it opened first among those overdue.
  const overdue = [...issues.items].sort((a, b) => a.resolveBy.localeCompare(b.resolveBy));
  const behind = team
    .filter((c) => c.employeeId !== ctx.employeeId)
    .map((c) => ({ name: c.name, employeeId: c.employeeId, role: c.role, goals: pace(c).behind }))
    .filter((c) => c.goals.length)
    .sort((a, b) => b.goals.length - a.goals.length || a.name.localeCompare(b.name));
  return { branch, asOf: leaving?.asOf ?? team[0]?.asOf ?? day, leaving, overdueIssue: overdue[0] ?? null, overdueIssues: overdue.length, behind, appointments };
}

const goalShort = (g: ReturnType<typeof pace>['behind'][number]) => (g.unit === 'currency' ? `${short(g.actual)} of the ${short(g.expected)} expected by now on ${g.name.toLowerCase()}` : `${g.actual} of the ${g.expected} expected by now on ${g.name.toLowerCase()}`);

/** Three to five sentences, every figure from the read above. */
export function morningSummary(m: Morning, extra: { stalled?: { count: number; noFollowUp: number } } = {}) {
  const s: string[] = [];
  const l = m.leaving;
  if (l?.count) {
    const lead = l.items[0]!;
    s.push(`**${one(l.count, 'member is', 'members are')} moving money out of ${m.branch}** (last ${l.days} days, ${short(l.deposits)} still on deposit); start with ${lead.name}, ${short(lead.deposits)} on deposit and a member ${one(lead.years, 'year', 'years')}.`);
  }
  if (extra.stalled?.count) s.push(`${one(extra.stalled.count, 'application has', 'applications have')} stalled${extra.stalled.noFollowUp ? `, ${extra.stalled.noFollowUp} with no follow-up yet` : ''}.`);
  if (m.overdueIssue) s.push(`${m.overdueIssues === 1 ? 'One complaint is' : `${m.overdueIssues} complaints are`} past due; the oldest, #${m.overdueIssue.issueId} from ${m.overdueIssue.source}, was due ${on(m.overdueIssue.resolveBy)} and is with ${m.overdueIssue.owner ?? 'nobody'}.`);
  if (m.behind.length) s.push(`${m.behind.map((b) => b.name).join(' and ')} ${m.behind.length === 1 ? 'is' : 'are'} behind pace this month.`);
  const noChecking = m.appointments.filter((a) => !a.hasChecking);
  if (m.appointments.length) s.push(`${one(m.appointments.length, 'member appointment', 'member appointments')} today${noChecking.length ? `, ${noChecking.length} with ${noChecking.length === 1 ? 'a member' : 'members'} who ${noChecking.length === 1 ? 'has' : 'have'} no checking` : ''}.`);
  return s.slice(0, 5).join(' ');
}

const ITEM = (o: ListBlock['data']['items'][number]) => o;

/** The briefing's cards: each says what happened and what to do, and its buttons start the doing. */
export function morningList(m: Morning, runId: string): ListBlock | null {
  const items: ListBlock['data']['items'] = [];
  const l = m.leaving;
  if (l?.count) {
    const lead = l.items[0]!;
    const n = Math.min(TOP, l.count);
    items.push(ITEM({ id: 'mb_leaving', icon: 'alert', title: `Money leaving ${m.branch}: ${one(l.count, 'member', 'members')}`, subtitle: `${short(l.deposits)} on deposit with members holding $25K or more whose direct deposit stopped, who closed a share, made a large withdrawal or whose balance halved in ${l.days} days. Most at stake: ${lead.name}, ${short(lead.deposits)}, a member ${one(lead.years, 'year', 'years')}. ${lead.reason}`.slice(0, 240), lead: short(l.deposits), link: askLink(`Who is moving money out of my branch?`), badge: { label: 'Money leaving', tone: 'danger' }, actions: [{ label: `Create ${n} retention calls`.slice(0, 30), link: askLink(`Create retention calls for the top ${n} members moving money out`) }, { label: 'See who', link: askLink('Who is moving money out of my branch?') }] }));
  }
  const i = m.overdueIssue;
  if (i) {
    const late = Math.max(1, Math.round((Date.parse(m.asOf) - Date.parse(i.resolveBy)) / 86_400_000));
    items.push(ITEM({ id: 'mb_issue', icon: 'alert', title: `Complaint #${i.issueId} is ${one(late, 'day', 'days')} past due`, subtitle: `${i.member}, ${i.category.toLowerCase()} from ${i.source}, opened ${on(i.opened)}, due ${on(i.resolveBy)}. ${i.owner ? `With ${i.owner}` : 'Nobody has it'}, ${i.status.toLowerCase()}.${m.overdueIssues > 1 ? ` ${m.overdueIssues - 1} more past due.` : ''}`, lead: `${late}d late`, link: askLink(`Summarize case ${i.issueId}`), badge: { label: 'Past due', tone: 'danger' }, actions: [{ label: 'Take ownership', link: askLink(`Take ownership of issue ${i.issueId}`) }, ...(i.status !== 'Escalated' ? [{ label: 'Escalate', link: askLink(`Escalate issue ${i.issueId} to the compliance officer`) }] : []), { label: 'Summarize', link: askLink(`Summarize case ${i.issueId}`) }] }));
  }
  for (const b of m.behind.slice(0, 2)) {
    const theirs = m.appointments.filter((a) => a.owner === b.name);
    const open = theirs.filter((a) => !a.hasChecking);
    items.push(ITEM({ id: `mb_pace_${b.employeeId}`, icon: 'member', title: `${b.name} is behind pace`, subtitle: `${b.goals.map(goalShort).join('; ')} so far this month.${open.length ? ` Today: ${open.map((a) => `${a.member} at ${time(a.startsAt)}, no checking`).join('; ')}.` : theirs.length ? ` ${one(theirs.length, 'member appointment', 'member appointments')} today.` : ''}`.slice(0, 240), link: askLink(`How is ${b.name} doing?`), badge: { label: 'Behind pace', tone: 'warning' }, actions: [...open.slice(0, 1).flatMap((a) => [{ label: 'Prepare for the meeting', link: askLink(`Prepare me for my meeting with ${a.member}, ending ${a.memberNumber.slice(-4)}`) }, { label: 'Flag no checking', link: askLink(`Remind ${b.name} to offer checking to ${a.member} at ${time(a.startsAt)}`) }]), { label: 'Coach everyone behind', link: askLink('Tell the people who are behind') }].slice(0, 3) }));
  }
  if (!items.length) return null;
  return { id: newBlockId('mbr'), type: 'list', version: '1.0.0', title: 'Your morning', provenance: { agent: MORNING_AGENT, runId, operations: ['morning.read'], sources: [{ kind: 'table', label: 'Alerts on accounts and people, share transactions', ref: 'table:cdm_person_alert' }, { kind: 'table', label: 'Issues', ref: 'table:cpm_issue' }, { kind: 'table', label: 'Goals', ref: 'table:gi_goal' }] }, freshness: { kind: 'none' }, data: { layout: 'list', items } };
}

/** Today's member appointments, each opening the member, with the two things to do before it. */
export function appointmentList(m: Pick<Morning, 'appointments'>, runId: string, memberLink?: MemberLink | null): ListBlock | null {
  if (!m.appointments.length) return null;
  return {
    id: newBlockId('apt'),
    type: 'list',
    version: '1.0.0',
    title: 'Today’s appointments',
    provenance: { agent: MORNING_AGENT, runId, operations: ['morning.appointments'], sources: [{ kind: 'table', label: 'Calendar events', ref: 'table:cal_event' }] },
    freshness: { kind: 'none' },
    data: {
      layout: 'list',
      items: m.appointments.map((a) => ({
        id: `apt${a.eventId}`,
        icon: 'calendar',
        title: `${time(a.startsAt)} ${a.member} with ${a.owner}`,
        subtitle: `${a.title}. ${short(a.deposits)} on deposit${a.hasChecking ? '' : ', no checking'}.`,
        lead: time(a.startsAt),
        link: memberLink ? memberLink(a.partyId) : askLink(`Prepare me for my meeting with ${a.member}, ending ${a.memberNumber.slice(-4)}`),
        ...(a.hasChecking ? {} : { badge: { label: 'No checking', tone: 'warning' as const } }),
        actions: [{ label: 'Prepare for the meeting', link: askLink(`Prepare me for my meeting with ${a.member}, ending ${a.memberNumber.slice(-4)}`) }, ...(a.hasChecking ? [] : [{ label: 'Flag no checking', link: askLink(`Remind ${a.owner} to offer checking to ${a.member} at ${time(a.startsAt)}`) }])],
      })),
    },
  };
}

export function morningModule(deps: MorningDeps): ModuleSpec {
  const sources: ModuleSpec['sources'] = [{ kind: 'table', label: 'Alerts on accounts and people', ref: 'table:cdm_person_alert' }, { kind: 'table', label: 'Share transactions', ref: 'table:cdm_share_transaction' }];
  const leavingTable = (list: MoneyLeaving[], ctx: ModuleContext, branch: string, asOf: string, helper: string | null) => {
    const shown = list.slice(0, 25);
    const table = moduleTable(spec, 'Members moving money out', ctx.runId, 'morning.leaving', [{ field: 'name', headerName: 'Member', type: 'text' }, { field: 'deposits', headerName: 'On deposit', type: 'currency' }, { field: 'years', headerName: 'Years a member', type: 'number' }, { field: 'reason', headerName: 'What happened', type: 'text' }], shown.map((m) => ({ name: `${m.name} (…${m.last4})`, deposits: m.deposits, years: m.years, reason: m.reason })), asOf);
    const rows = withRowActions(table, shown.map((m) => ({ ...(deps.memberLink && ctx.modules.includes('records-members') ? { link: deps.memberLink(m.partyId) } : {}), actions: [{ label: 'Create a retention call', link: askLink(`Create a retention call for ${m.name} (…${m.last4})`) }, { label: 'Where did it go?', link: askLink(`Where is the money going for ${m.name}, ending ${m.last4}?`) }, ...(helper ? [{ label: `Assign to ${first(helper)}`.slice(0, 30), link: askLink(`Assign a retention call for ${m.name} (…${m.last4}) to ${helper}`) }] : [])] })));
    return withTableActions(rows, [{ label: `Create retention calls for the top ${Math.min(TOP, list.length)}`, ask: `Create retention calls for the top ${Math.min(TOP, list.length)} members moving money out` }]);
  };
  const spec: ModuleSpec = {
    id: 'morning',
    prefix: 'mb',
    agent: MORNING_AGENT,
    request: new RegExp([MORNING_REQUEST.source, MONEY_LEAVING_REQUEST.source, APPOINTMENTS_REQUEST.source, CALLS.source, CHECKING_FLAG.source, TAKE.source].join('|'), 'i'),
    noAccess: NO_ACCESS,
    sources,
    prompt: ({ tenant, user, title }) => `You are the Morning Briefing agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) runs one branch and starts the day here.

- mb_briefing: the whole morning: money leaving, the complaint past due, who is behind pace, today's member appointments.
- mb_money_leaving: members moving money out of the branch in the last 30 days, most at stake first.
- mb_retention_calls (top, members, assign_to): retention calls for those members, as staff tasks with the opening line drafted. Returns approval_required.
- mb_appointments: today's member appointments, with whether each member has checking.
- mb_checking_flag (member): a task for whoever meets that member today, to offer checking. Returns approval_required.
- mb_issue_take (issue_id): take ownership of an issue. Returns approval_required.
DI never contacts a member: calls and offers are made by staff.`,
    plan: (t) => {
      const take = TAKE.exec(t);
      if (take) return { tool: 'mb_issue_take', args: { issue_id: Number(take[1]) } };
      const flag = CHECKING_FLAG.exec(t);
      if (flag) return { tool: 'mb_checking_flag', args: { member: flag[2]!.replace(/[.?!]$/, '') } };
      if (CALLS.test(t)) {
        const to = /\bto ([A-Z][\w.'’-]+(?: [A-Z][\w.'’-]+)?)\s*$/.exec(t.replace(/[.?!]$/, ''));
        const forOne = /\bcall for (.+?)(?: to [A-Z][\w.'’-]+(?: [A-Z][\w.'’-]+)?)?\s*[.?!]?$/i.exec(t);
        const top = /\btop (\d{1,2})\b/i.exec(t);
        return { tool: 'mb_retention_calls', args: { ...(forOne ? { members: [forOne[1]!.trim()] } : { top: top ? Number(top[1]) : TOP }), ...(to && forOne ? { assign_to: to[1] } : {}) } };
      }
      if (APPOINTMENTS_REQUEST.test(t)) return { tool: 'mb_appointments', args: {} };
      if (MONEY_LEAVING_REQUEST.test(t)) return { tool: 'mb_money_leaving', args: {} };
      return { tool: 'mb_briefing', args: {} };
    },
    today: async (ctx): Promise<ModuleWork | null> => {
      const branch = branchOf(ctx);
      const l = await deps.morning.moneyLeaving([branch]);
      if (!l?.count) return null;
      const n = Math.min(TOP, l.count);
      return { id: 'mb_leaving', title: `${one(l.count, 'member', 'members')} moving money out`, why: `${short(l.deposits)} on deposit with members whose direct deposit stopped, who closed a share or whose balance halved. Most at stake: ${l.items[0]!.name}.`, badge: 'Money leaving', ask: 'Who is moving money out of my branch?', weight: 95, actions: [{ label: `Create ${n} retention calls`, ask: `Create retention calls for the top ${n} members moving money out` }, { label: 'See who', ask: 'Who is moving money out of my branch?' }] };
    },
    tools: [
      {
        name: 'mb_briefing',
        description: 'The branch manager’s morning: members moving money out, the complaint furthest past due, staff behind pace this month and today’s member appointments, each with what to do.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          const m = await readMorning(deps, ctx);
          const cards = morningList(m, ctx.runId);
          const apts = appointmentList(m, ctx.runId, ctx.modules.includes('records-members') ? deps.memberLink : null);
          const text = morningSummary(m);
          return { text: text || `Nothing at ${m.branch} needs you this morning.`, blocks: [cards, apts].filter((b) => b !== null), suggestions: [m.leaving?.count ? `Create retention calls for the top ${Math.min(TOP, m.leaving.count)} members moving money out` : null, m.overdueIssue ? `Take ownership of issue ${m.overdueIssue.issueId}` : null, 'What should I do today?'].filter((s): s is string => Boolean(s)) };
        },
      },
      {
        name: 'mb_money_leaving',
        description: 'Members of the branch moving money out in the last 30 days (direct deposit stopped, a share closed, a large withdrawal or shares down by half), most at stake first, with each one’s reason.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          const branch = branchOf(ctx);
          const l = await deps.morning.moneyLeaving([branch]);
          if (!l) return { text: 'Alerts and transactions aren’t loaded for this institution yet.' };
          if (!l.count) return { text: `Nobody at ${branch} shows money leaving in the last 30 days.` };
          const [lead] = l.items;
          const helper = await deps.people.lightestColleague(branch, ctx.employeeId ?? null).catch(() => null);
          const signals = (k: MoneyLeaving['signals'][number]) => l.items.filter((m) => m.signals.includes(k)).length;
          const parts = [['direct deposit stopped', signals('Direct deposit stopped')], ['closed a share', signals('Share closed')], ['made a large withdrawal', signals('Large withdrawal')], ['balance halved', signals('Balance down by half')]].filter(([, n]) => Number(n) > 0).map(([w, n]) => `${n} ${w}`);
          return {
            text: `**${one(l.count, 'member', 'members')}** at ${branch} show money leaving in the last ${l.days} days, each with $25K or more on deposit and **${usd(l.deposits)}** in all: ${parts.join(', ')}. Most at stake is **${lead!.name}**, ${usd(lead!.deposits)} on deposit and a member ${one(lead!.years, 'year', 'years')}: ${lead!.reason.charAt(0).toLowerCase()}${lead!.reason.slice(1)} Longer-standing members with more on deposit come first. A call is a staff task: DI doesn’t contact members.`,
            blocks: [leavingTable(l.items, ctx, branch, l.asOf, helper?.name ?? null)],
            suggestions: [`Create retention calls for the top ${Math.min(TOP, l.count)} members moving money out`, ...(helper ? [`Assign a retention call for ${lead!.name} (…${lead!.last4}) to ${helper.name}`] : [])],
            sources,
          };
        },
      },
      {
        name: 'mb_retention_calls',
        description: 'Prepare retention calls for members moving money out: the top N, or members by name. Each is a staff task with the reason and a drafted opening line, to a named colleague or the branch queue. Nobody already with an open retention call gets another. Returns approval_required.',
        input: z.object({ top: z.number().int().min(1).max(MORNING_CALL_CAP).optional(), members: z.array(z.string().min(2).max(80)).min(1).max(MORNING_CALL_CAP).optional(), assign_to: z.string().min(2).max(80).optional() }).strict(),
        run: async (a: { top?: number; members?: string[]; assign_to?: string }, ctx) => {
          const branch = branchOf(ctx);
          const l = await deps.morning.moneyLeaving([branch]);
          if (!l?.count) throw new CoreError('NOT_FOUND', `Nobody at ${branch} shows money leaving in the last 30 days.`);
          const wanted = a.members?.length
            ? a.members.map((n) => {
                const last4 = /…(\d{4})\)?\s*$/.exec(n)?.[1];
                const hits = l.items.filter((m) => m.name.toLowerCase().includes(n.toLowerCase().replace(/\s*\(.*\)$/, '').trim()) && (!last4 || m.last4 === last4));
                if (hits.length !== 1) throw new CoreError(hits.length ? 'INVALID' : 'NOT_FOUND', hits.length ? `${hits.length} members moving money out match “${n}”. Which one?` : `${n} isn’t on the list of members moving money out of ${branch}.`);
                return hits[0]!;
              })
            : l.items.slice(0, a.top ?? TOP);
          const to = a.assign_to ? await deps.people.colleague(a.assign_to, branch) : null;
          const open = await deps.referrals.openFor(CALL_TYPE, wanted.map((m) => m.partyId));
          const calls = wanted.filter((m) => !open.has(m.partyId));
          if (!calls.length) throw new CoreError('INVALID', wanted.length === 1 ? `${wanted[0]!.name} already has an open retention call.` : 'Everyone on that list already has an open retention call.');
          const route = await deps.referrals.route(CALL_TYPE, calls[0]!.partyId);
          const where = to ? to.name : route.queueName;
          const check = await deps.referrals.check({ typeId: CALL_TYPE, fields: { preferred_contact: 'Phone' } });
          const items = calls.map((m) => ({ partyId: m.partyId, name: `${m.name} (…${m.last4})`, notes: `${m.reason} A member ${one(m.years, 'year', 'years')}, ${usd(m.deposits)} on deposit. Opening: ${openingLine(m, branch, to?.name)} Staff call: DI doesn’t contact the member.`.slice(0, 300) }));
          const skipped = wanted.length - calls.length;
          return {
            change: {
              summary: `Create ${one(calls.length, 'retention call', 'retention calls')} for members moving money out of ${branch}`,
              changes: items.slice(0, 8).map((m, k) => ({ label: `${m.name}, ${short(calls[k]!.deposits)} on deposit`, before: 'No call planned', after: `Retention call → ${where}` })),
              text: `I’ve prepared ${one(calls.length, 'retention call', 'retention calls')} for ${to ? to.name : `the ${route.queueName} queue`}, each with the reason and an opening line to use.${skipped ? ` ${one(skipped, 'member already has', 'members already have')} an open call, so ${skipped === 1 ? 'they’re' : 'they’re'} left out.` : ''} Nobody is contacted until someone on your team calls.`,
              done: `Created ${one(calls.length, 'retention call', 'retention calls')} for ${where}. They’re in the referral queue with the opening line on each.`,
              risk: 'medium',
              records: calls.length,
              apply: { items, typeId: CALL_TYPE, fields: check.fields, toQueueId: route.queueId, assigneeEmployeeId: to?.employeeId ?? null, branch },
              ...(to ? { notify: [{ employeeId: to.employeeId, title: `${one(calls.length, 'retention call', 'retention calls')} from ${ctx.user.name}`, detail: `Members moving money out of ${branch}`, link: '/workflows/referrals/inbox' }] } : {}),
            },
          };
        },
        apply: async (p: { items: { partyId: number; name: string; notes: string }[]; typeId: string; fields: Record<string, string | number>; toQueueId: string; assigneeEmployeeId: number | null; branch: string }, meta, ctx) => {
          let made = 0;
          for (const [k, item] of p.items.entries()) {
            const route = await deps.referrals.route(p.typeId, item.partyId);
            await deps.referrals.create({ typeId: p.typeId, partyId: item.partyId, fields: p.fields, notes: item.notes, priority: 'High', toQueueId: route.queueId, ...(p.assigneeEmployeeId ? { assigneeEmployeeId: p.assigneeEmployeeId } : {}) }, { approvalId: `${meta.approvalId}.${k}`, runId: ctx.runId, userId: ctx.user.id, userName: ctx.user.name, employeeId: ctx.employeeId }, ctx);
            made++;
          }
          return { text: `Created ${one(made, 'retention call', 'retention calls')} for members moving money out of ${p.branch}. Each has the reason and an opening line.`, suggestions: ['Show the tasks I’ve given others', 'Give me my morning briefing'] };
        },
      },
      {
        name: 'mb_appointments',
        description: 'Today’s member appointments at the branch, earliest first, with who meets them, what they hold on deposit and whether they have checking.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          const branch = branchOf(ctx);
          const list = await deps.morning.appointments([branch], deps.today());
          if (!list.length) return { text: `No member appointments at ${branch} today.` };
          const none = list.filter((x) => !x.hasChecking);
          const block = appointmentList({ appointments: list }, ctx.runId, ctx.modules.includes('records-members') ? deps.memberLink : null)!;
          return { text: `**${one(list.length, 'member appointment', 'member appointments')}** at ${branch} today.${none.length ? ` ${none.map((x) => `${x.member} (${time(x.startsAt)}, with ${x.owner})`).join(' and ')} ${none.length === 1 ? 'has' : 'have'} no checking: worth offering one.` : ''}`, blocks: [block], suggestions: none.slice(0, 1).map((x) => `Remind ${x.owner} to offer checking to ${x.member} at ${time(x.startsAt)}`) };
        },
      },
      {
        name: 'mb_checking_flag',
        description: 'Prepare a task for whoever meets a member today, to offer checking, with talking points. The member must have an appointment today and no checking. Returns approval_required.',
        input: z.object({ member: z.string().min(2).max(80) }).strict(),
        run: async (a: { member: string }, ctx) => {
          const branch = branchOf(ctx);
          const list = await deps.morning.appointments([branch], deps.today());
          const hits = list.filter((x) => x.member.toLowerCase().includes(a.member.toLowerCase().trim()));
          if (hits.length !== 1) throw new CoreError(hits.length ? 'INVALID' : 'NOT_FOUND', hits.length ? `${hits.length} appointments today match “${a.member}”. Which one?` : `${a.member} has no appointment at ${branch} today.`);
          const x = hits[0]!;
          if (x.hasChecking) throw new CoreError('INVALID', `${x.member} already has checking.`);
          const title = `Offer checking to ${x.member} at ${time(x.startsAt)}`;
          const notes = `${x.member} has ${usd(x.deposits)} on deposit and no checking. At the ${time(x.startsAt)} appointment (${x.title}), ask how they pay bills and get paid, and offer checking with direct deposit. Flagged by ${ctx.user.name}.`;
          return { change: { summary: `Task for ${x.owner}: ${title.charAt(0).toLowerCase()}${title.slice(1)}`, changes: [{ label: x.owner, before: 'No task', after: title }], text: `I’ve prepared a task for **${x.owner}** with the talking points.`, done: `Gave ${x.owner} the task to offer checking to ${x.member}.`, risk: 'low', apply: { title, notes, owner: { userId: x.ownerUserId, name: x.owner }, due: deps.today() } } };
        },
        apply: async (p: { title: string; notes: string; owner: { userId: string; name: string }; due: string }, meta, ctx) => deps.tasks.create(p, { approvalId: meta.approvalId, actor: ctx.user.name, on: deps.today() }),
      },
      {
        name: 'mb_issue_take',
        description: 'Prepare taking ownership of an issue: it becomes the viewer’s, and the history says from whom. Returns approval_required.',
        input: z.object({ issue_id: z.number().int().positive() }).strict(),
        run: async (a: { issue_id: number }, ctx) => {
          branchOf(ctx);
          if (ctx.employeeId === undefined) throw new CoreError('NO_ACCESS', 'Only staff can take an issue on.');
          const i = await deps.issues.get(a.issue_id, ctx);
          if (i.closed) throw new CoreError('INVALID', `Issue #${i.issueId} is already closed.`);
          if (i.owner === ctx.user.name) throw new CoreError('INVALID', `Issue #${i.issueId} is already yours.`);
          return { change: { summary: `Take ownership of issue #${i.issueId}`, changes: [{ label: `#${i.issueId}, ${i.member}`, before: i.owner ?? 'Unassigned', after: ctx.user.name }], text: `I’ve prepared taking on issue #${i.issueId}. It’s ${i.status.toLowerCase()} and was due ${on(i.resolveBy)}.`, done: `Issue #${i.issueId} is yours now. The history says you took it on${i.owner ? ` from ${i.owner}` : ''}.`, risk: 'low', apply: { issueId: i.issueId, from: i.owner } } };
        },
        apply: async (p: { issueId: number; from: string | null }, _m, ctx) => {
          await deps.issues.take(p.issueId, { employeeId: ctx.employeeId!, name: ctx.user.name }, { actor: ctx.user.name, from: p.from });
          return { text: `Issue #${p.issueId} is yours now.`, suggestions: [`Summarize case ${p.issueId}`, `Escalate issue ${p.issueId} to the compliance officer`] };
        },
      },
    ],
  };
  return spec;
}

/** Where a member's money goes (S2), for anyone who meets members: its own module, so frontline staff have it too. */
export function moneyTrailModule(deps: Pick<MorningDeps, 'morning'>): ModuleSpec {
  const trailSpec: ModuleSpec = {
    id: 'trail',
    prefix: 'trail',
    agent: 'Money Trail',
    request: MONEY_TRAIL,
    noAccess: 'Member transactions aren’t part of your DI access.',
    sources: [{ kind: 'table', label: 'ACH and direct deposit feed', ref: 'table:cdm_transaction' }],
    prompt: ({ tenant, user, title }) => `You are the Money Trail agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) wants to know where one member's money goes.

- trail_member (member): direct deposits by who pays them and whether they stopped, regular payments out by payee, and the last 30 days of transfers and withdrawals.`,
    plan: (t) => {
      const m = MONEY_TRAIL.exec(t);
      return { tool: 'trail_member', args: { member: m?.[1] ?? m?.[2] ?? t, ...(m?.[3] ? { ending: m[3] } : {}) } };
    },
    tools: [
      {
        name: 'trail_member',
        description: 'Where one member’s money goes: direct deposits by who pays them and whether they stopped, regular payments out by payee (a mortgage or loan held elsewhere), and the last 30 days of transfers and withdrawals by kind.',
        input: z.object({ member: z.string().min(2).max(80), ending: z.string().regex(/^\d{4}$/).optional().describe('The last four digits of their member number, when names repeat') }).strict(),
        run: async (a: { member: string; ending?: string }, ctx) => {
          if (!ctx.modules.includes('trail')) throw new CoreError('NO_ACCESS', 'Member transactions aren’t part of your DI access.');
          const hits = (await deps.morning.member(a.member, ctx.purviewBranches)).filter((h) => !a.ending || h.last4 === a.ending);
          if (hits.length !== 1) throw new CoreError(hits.length ? 'INVALID' : 'NOT_FOUND', hits.length ? `${hits.length} members are called ${a.member}: ${hits.map((h) => `${h.name} (…${h.last4}) at ${h.branch}`).join(', ')}. Which one?` : `I couldn’t find a member called ${a.member}${a.ending ? ` ending ${a.ending}` : ''} that you can see.`);
          const who = hits[0]!;
          const t = await deps.morning.moneyTrail(who.partyId);
          if (!t) return { text: 'Transactions aren’t loaded for this institution yet.' };
          const stopped = t.deposits.filter((d) => d.stopped);
          const elsewhere = t.payments.filter((p) => p.monthly).slice(0, 3);
          const parts = [
            ...stopped.map((d) => `direct deposit from **${d.from}** (${usd(d.each)}) stopped after ${on(d.last)}`),
            ...t.deposits.filter((d) => !d.stopped).slice(0, 1).map((d) => `direct deposit from ${d.from} (${usd(d.each)}) still arrives`),
            ...elsewhere.map((p) => `pays **${p.to}** ${usd(p.each)} a month`),
          ];
          const out = t.out30.reduce((n, o) => n + o.amount, 0);
          const lead = parts.length ? `${who.name}: ${parts.join('; ')}.` : `${who.name} has no direct deposits or regular payments in the transaction feed.`;
          const offer = elsewhere.find((p) => /mtg|mortgage|cooper|loan|auto|finance|bank/i.test(p.to));
          const rows = [
            ...t.deposits.map((d) => ({ kind: 'Direct deposit in', who: d.from, amount: d.each, last: d.last, note: d.stopped ? 'Stopped' : 'Arriving' })),
            ...t.payments.slice(0, 6).map((p) => ({ kind: 'Payment out', who: p.to, amount: p.each, last: p.last, note: p.monthly ? `Monthly, ${p.times} times` : `${p.times} ${p.times === 1 ? 'time' : 'times'}` })),
            ...t.out30.map((o) => ({ kind: `${o.kind}, last 30 days`, who: o.channel, amount: o.amount, last: t.asOf, note: `${o.count} ${o.count === 1 ? 'time' : 'times'}` })),
          ];
          return {
            text: `${lead}${out ? ` In the last 30 days, ${usd(out)} left their shares, most as ${t.out30[0]!.kind.toLowerCase()}.` : ''}${offer ? ` The payment to ${offer.to} looks like a loan held elsewhere: a refinance conversation is worth having.` : ''} From the transaction feed as of ${on(t.asOf)}.`,
            blocks: rows.length ? [moduleTable(trailSpec, `Where ${who.name}’s money goes`, ctx.runId, 'trail.member', [{ field: 'kind', headerName: 'What', type: 'text' }, { field: 'who', headerName: 'From or to', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'last', headerName: 'Last', type: 'date' }, { field: 'note', headerName: 'Pattern', type: 'text' }], rows, t.asOf)] : [],
            suggestions: [`Prepare me for my meeting with ${who.name}, ending ${who.last4}`, ...(ctx.modules.includes('morning') ? [`Create a retention call for ${who.name} (…${who.last4})`] : [])],
            sources: [{ kind: 'table', label: 'ACH and direct deposit feed', ref: 'table:cdm_transaction' }, { kind: 'table', label: 'Share transactions', ref: 'table:cdm_share_transaction' }],
          };
        },
      },
    ],
  };
  return trailSpec;
}