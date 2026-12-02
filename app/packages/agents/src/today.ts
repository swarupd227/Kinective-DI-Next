// "What should I do today?" One ranking, in code, across referrals and the loan pipeline, used by the
// conversation, Home and the pages, so they cannot disagree. The agent notices the work and prepares
// what it can: follow-ups for someone who looks after others, and the next question for everyone.
import type { ApprovalCardBlock, DiTake, ListBlock } from '@dinext/block-schemas';
import { usd, type ApprovalRecord as Approval, type InboxItem, type PayoutBatch, type PipelineApplication, type PipelineFound, type Scorecard } from '@dinext/di-core';
import { newBlockId } from './answer.ts';
import type { ToolCallRecord } from './audit.ts';
import { inStatus, midSentence as lower, type GatewayContext, type ToolGateway } from './gateway.ts';
import { GOAL_AGENT, type GoalThread } from './goal.ts';
import { periodClosed } from './incentives.ts';
import type { ModuleWork } from './moduleAgent.ts';
import { mostWaitOn, money, taskCard } from './pipelineAgent.ts';
import type { RunSink } from './sink.ts';

export const TODAY_REQUEST = /\bwhat (else )?should (i|we) (do|work on|focus on|start with|tackle)\b|\bplan (my|our) day\b|\bwhat needs (me|my attention)\b|\bwhere should i start\b|\bget (me|us) ready for (the|my|our) (day|week)\b/i;

const MAX_ITEMS = 5;
const FOLLOW_UPS = 3;
const DAY = 86_400_000;

export interface TodayWho {
  user: { id: string; name: string };
  apps: string[];
  purviewBranches?: string[];
  employeeId?: number;
  lap?: GatewayContext['lap'];
  gi?: GatewayContext['gi'];
  retention?: boolean;
  /** Waiting work from the other modules. */
  moreWork?: () => Promise<ModuleWork[]>;
}

export interface TodayItem {
  id: string;
  kind: 'referral' | 'application' | 'totals' | 'payouts' | 'certificates' | 'module';
  title: string;
  why: string;
  badge: string;
  link: string;
  /** What to ask DI to act on this item. */
  ask: string;
  weight: number;
  /** The figure that leads the row on Home. */
  lead?: string;
  amount?: number;
  /** Days past the threshold, or past the due date. */
  past?: number;
  /** Next steps on the card itself (M3, F3): each a request to DI. */
  actions?: { label: string; ask: string }[];
}

export interface TodayPlan {
  items: TodayItem[];
  overdue: number;
  stalled: { count: number; dollars: number };
  /** Applications to chase through their owners, for someone who looks after others. */
  followUps: number[];
}

/** Frontline staff work their own list; leads and everyone else look after the team's. */
export const worksOwnList = (who: Pick<TodayWho, 'employeeId' | 'lap'>) => who.employeeId !== undefined && !who.lap?.leads;

/** Dollars and time past the threshold both count, so neither a big new stall nor a small old one hides. */
export const applicationWeight = (a: PipelineApplication) => 30 + Math.min(a.amount / 10_000, 30) + (a.daysInStatus - (a.threshold ?? 0)) * 3;

const overdueDays = (i: InboxItem, now: number) => Math.max(1, Math.ceil((now - Date.parse(i.dueAt)) / DAY));
const referralWeight = (i: InboxItem, now: number) => 40 + overdueDays(i, now) * 6 + (i.priority === 'Urgent' ? 25 : i.priority === 'High' ? 15 : 0);
const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;
/** A loan product as it reads inside a sentence: “Credit Card” is “credit card”, “HELOC” stays. */
const product = (name: string) => lower(name).replace(/ Card\b/g, ' card');

function applicationItem(a: PipelineApplication, own: boolean, chased = false): TodayItem {
  const over = a.daysInStatus - (a.threshold ?? 0);
  // Whether anyone is chasing it yet: an open follow-up task means the card doesn't offer another.
  const chase = chased ? ' A follow-up is already open.' : ' No follow-up yet.';
  return {
    id: `a${a.applicationId}`,
    kind: 'application',
    title: `${a.name}: ${money(a.amount)} ${product(a.product)}`,
    why: `${days(a.daysInStatus)} ${inStatus(a.status)}, ${over} over the ${a.threshold}-day threshold.${a.hold ? ` ${a.hold.label}.` : ''}${own || !a.owner ? '' : ` With ${a.owner.name}.`}${chase}`,
    badge: chased ? 'Stalled' : 'No follow-up',
    link: `/m/lap?id=${a.applicationId}`,
    ask: own || chased ? `Why is application #${a.applicationId} stuck?` : `Create a follow-up task for application #${a.applicationId}`,
    weight: applicationWeight(a),
    lead: money(a.amount),
    amount: a.amount,
    past: over,
    // The card says who has it and what it waits on; its buttons chase it.
    actions: chased
      ? [{ label: 'Why is it stuck?', ask: `Why is application #${a.applicationId} stuck?` }]
      : own
      ? [{ label: 'Create a follow-up', ask: `Create a follow-up task for application #${a.applicationId}` }, { label: 'Why is it stuck?', ask: `Why is application #${a.applicationId} stuck?` }]
      : [...(a.owner ? [{ label: `Follow up with ${a.owner.name.split(' ')[0]}`.slice(0, 30), ask: `Create a follow-up task for application #${a.applicationId}` }] : []), { label: 'Why is it stuck?', ask: `Why is application #${a.applicationId} stuck?` }],
  };
}

function referralItem(i: InboxItem, own: boolean, now: number): TodayItem {
  const late = overdueDays(i, now);
  return {
    id: `r${i.comId}`,
    kind: 'referral',
    title: `${i.name}: ${lower(i.typeLabel)}`,
    why: `Overdue by ${days(late)}.${own || !i.assignee ? '' : ` With ${i.assignee.name}.`}${i.notes ? ` ${i.notes.replace(/^(Attrition score \d+ of 10: )([A-Z])(?=[a-z])/, (_, said: string, first: string) => said + first.toLowerCase())}` : ''}`.slice(0, 240),
    badge: 'Overdue',
    link: `/workflows/referrals/inbox?id=${i.comId}`,
    ask: `Prepare me for my meeting with ${i.name}${i.last4 ? `, ending ${i.last4}` : ''}`,
    weight: referralWeight(i, now),
    lead: `${late}d late`,
    past: late,
  };
}

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** Payouts waiting for this approver: one line, because money waits on nobody else. */
function payoutSummary(all: PayoutBatch[]) {
  const open = all.filter((b) => b.waiting);
  const [first] = open;
  if (!first) return null;
  const month = first.period.split(' ')[0]!;
  const one = open.length === 1;
  const flagged = open.reduce((n, b) => n + b.flagged, 0);
  const facts = `${people(open.reduce((n, b) => n + b.waiting, 0))}, ${usd(open.reduce((n, b) => n + b.total, 0))}${flagged ? `, ${flagged} flagged` : ''}`;
  const where = one ? first.branch : `${open.length} branches`;
  return { month, where, title: `${month} payouts: ${where}`, facts, ask:one ? `Show the ${month} payouts for ${first.branch} for approval` : `Show the ${month} payouts` };
}

function payoutItem(all: PayoutBatch[]): TodayItem | null {
  const p = payoutSummary(all);
  return p && { id: 'payouts', kind: 'payouts', title: p.title, why: `${p.facts}. Waiting for your approval.`, badge: 'To approve', link: '/m/gi', ask: p.ask, weight: 200 };
}

/** What needs this person now. Each read goes through the gateway, so access is the tools' access. */
export async function buildToday(who: TodayWho, gateway: ToolGateway, now = Date.now()): Promise<TodayPlan> {
  const ctx: GatewayContext = { ...who, runId: 'today', threadId: 'today', members: new Map() };
  const own = worksOwnList(who);
  const referrals = await gateway.call('referral_inbox_list', { box: own ? 'mine' : 'team', overdue_only: true }, ctx, 'inbox');
  const pipeline = await gateway.call('lap_applications_list', { stalled_only: true }, ctx, 'pipeline');
  const overdue = (referrals.ok && referrals.inbox) || [];
  const found = pipeline.ok ? pipeline.found : undefined;
  const apps = found?.items ?? [];
  const chased = new Set(pipeline.ok ? (pipeline.followUpOpen ?? []) : []);
  const items = [...overdue.map((i) => referralItem(i, own, now)), ...apps.map((a) => applicationItem(a, found?.view === 'mine', chased.has(a.applicationId)))];
  // Totals-only access: the work is real, but there is nobody to name.
  if (found?.detailsHidden && found.count) items.push({ id: 'totals', kind: 'totals', title: `${found.count} applications have stalled`, why: `Worth ${money(found.dollars)}, mostly ${found.byProduct[0]!.product.split(' ').map((w) => (/^[A-Z]{2,}$/.test(w) ? w : w.toLowerCase())).join(' ')} loans.`, badge: 'Stalled', link: '/m/lap', ask: 'Show the pipeline by product', weight: 60 });
  const payouts = who.gi?.approves ? await gateway.call('gi_payouts_list', {}, ctx, 'incentives') : null;
  const owed = payouts?.ok && payouts.batches ? payoutItem(payouts.batches) : null;
  if (owed) items.push(owed);
  const maturing = who.retention ? await gateway.call('deposit_certificates_maturing', { days: 30, at_risk_only: true }, ctx, 'retention') : null;
  const found30 = maturing?.ok ? maturing.maturing?.found : undefined;
  if (found30?.count) {
    const ask = 'Which certificates mature in the next 30 days and are at risk?';
    items.push({ id: 'certificates', kind: 'certificates', title: `${found30.count} ${found30.count === 1 ? 'certificate' : 'certificates'} at risk`, why: `${money(found30.dollars)} maturing in the next 30 days, and ${found30.count === 1 ? 'it looks' : 'they look'} likely to leave.`, badge: 'At risk', link: `/c/new?q=${encodeURIComponent(ask)}`, ask, weight: 90, actions: [{ label: 'Create retention calls', ask: `Create retention calls for the ${found30.count === 1 ? 'at-risk certificate' : `${found30.count} at-risk certificates`} maturing in the next 30 days` }, { label: 'See who', ask }] });
  }
  const more = (await who.moreWork?.()) ?? [];
  // A module's card that covers the stalled applications stands for them: one row each, once.
  if (more.some((w) => w.covers === 'applications')) for (let n = items.length - 1; n >= 0; n--) if (items[n]!.kind === 'application') items.splice(n, 1);
  for (const w of more) items.push({ ...w, kind: 'module', link: `/c/new?q=${encodeURIComponent(w.ask)}` });
  items.sort((a, b) => b.weight - a.weight);
  // Each kind of work keeps a place, so big loans can't hide an overdue referral.
  const top = items.slice(0, MAX_ITEMS);
  for (const missing of items.filter((i, n) => n >= MAX_ITEMS && i.kind !== 'totals' && !top.some((t) => t.kind === i.kind)).slice(0, 1)) top[top.length - 1] = missing;
  const chase = found?.view === 'mine' ? [] : [...apps].sort((a, b) => applicationWeight(b) - applicationWeight(a)).filter((a) => a.owner && a.owner.employeeId !== who.employeeId && !chased.has(a.applicationId));
  return { items: top, overdue: overdue.length, stalled: { count: found?.count ?? 0, dollars: found?.dollars ?? 0 }, followUps: chase.slice(0, FOLLOW_UPS).map((a) => a.applicationId) };
}

/** Why the first item leads, compared in code against its own kind of work, so it is always true. */
export function whyFirst(items: TodayItem[]) {
  const [first, ...rest] = items;
  const peers = rest.filter((i) => i.kind === first?.kind);
  if (!first || !peers.length) return '';
  const beats = (key: 'amount' | 'past') => peers.every((i) => (first[key] ?? 0) > (i[key] ?? 0));
  if (first.kind === 'referral') return beats('past') ? 'It leads because it is the most overdue here.' : 'It leads because it is overdue and marked high priority.';
  // Only applications are ranked on dollars and days; other work says nothing rather than something untrue.
  if (first.kind !== 'application') return '';
  if (beats('amount') && beats('past')) return 'It leads because it is both the largest application here and the furthest past its threshold.';
  if (beats('amount')) return 'It leads because it is the largest application here.';
  if (beats('past')) return 'It leads because it is the furthest past its threshold.';
  return 'It leads on its size and how long it has waited, together.';
}

export function todayText(p: TodayPlan) {
  const [first] = p.items;
  if (!first) return 'Nothing is overdue or stalled, so you’re clear to get on with your day.';
  const n = p.overdue + p.stalled.count;
  const rest = n > p.items.length ? ` In all, ${p.overdue ? `${p.overdue} overdue ${p.overdue === 1 ? 'referral' : 'referrals'}` : ''}${p.overdue && p.stalled.count ? ' and ' : ''}${p.stalled.count ? `${p.stalled.count} stalled ${p.stalled.count === 1 ? 'application' : 'applications'}` : ''}.` : '';
  return `Start with **${first.title}**. ${first.why}${whyFirst(p.items) ? ` ${whyFirst(p.items)}` : ''}${rest}`;
}

/** Rows that start with their own count lead with it; a payout leads with what it's worth. */
export const leadOf = (why: string, title: string) => /^\d[\d,]*/.exec(title)?.[0] ?? /\$\d[\d,]*(?:\.\d+)?[KM]?/.exec(why)?.[0]?.replace(/\.00$/, '');

/** A row that leads with its figure doesn't say it again: "Jeffrey Newman: personal loan". */
export function unrepeated(title: string, lead: string | undefined) {
  if (!lead) return title;
  if (title.startsWith(`${lead} `)) return title.slice(lead.length + 1).replace(/^./, (c) => c.toUpperCase());
  return title.replace(`: ${lead} `, ': ');
}

/** The ranked list. On Home, each item starts the work; in a conversation it opens the record. */
export function todayList(p: TodayPlan, runId: string, opts: { startsWork?: boolean; label?: string } = {}): ListBlock {
  return {
    id: newBlockId('tdy'),
    type: 'list',
    version: '1.0.0',
    title: 'Your day',
    provenance: { agent: GOAL_AGENT, runId, operations: ['today.rank'], sources: [{ kind: 'workflow', label: 'Your work across DI', ref: 'workflow:today' }] },
    freshness: { kind: 'workflow_event' },
    ...(opts.label ? { output: { label: opts.label } } : {}),
    data: {
      layout: 'list',
      items: p.items.map((i) => ({ id: i.id, title: unrepeated(i.title, i.lead ?? leadOf(i.why, i.title)), subtitle: i.why, lead: i.lead ?? leadOf(i.why, i.title), link: opts.startsWork ? `/c/new?q=${encodeURIComponent(i.ask)}` : i.link, badge: { label: i.badge, tone: i.kind === 'payouts' || i.kind === 'certificates' || i.kind === 'module' ? ('warning' as const) : ('danger' as const) }, ...(i.actions?.length ? { actions: i.actions.slice(0, 2).map((a) => ({ label: a.label.slice(0, 30), link: `/c/new?q=${encodeURIComponent(a.ask)}` })) } : {}) })),
    },
  };
}

/** The Goals & Incentives page: payouts first for whoever approves them, then the person's own month. */
export function goalsTake(mine: Scorecard | null, batches: PayoutBatch[] | null): DiTake {
  const p = batches && payoutSummary(batches);
  if (p) return { headline: `${p.month} payouts are waiting for you at ${p.where}: ${p.facts}.`, action: { label: 'Review payouts', ask: p.ask } };
  if (mine) return periodClosed(mine) ? { headline: `${mine.period} has ended: you’d earned ${usd(mine.total)} by the last build, with final figures after the next one.`, action: { label: 'How did I do?', ask: `How did I do on my goals in ${mine.period}?` } } : { headline: `${mine.period}: you’ve earned ${usd(mine.total)} so far.`, action: { label: 'How am I doing?', ask: 'How am I doing on my goals this month?' } };
  return { headline: 'Nothing is waiting for you here.' };
}

export function pipelineTake(f: PipelineFound, own: boolean): DiTake {
  if (!f.count) return { headline: 'Nothing has stalled. The pipeline is moving.' };
  if (f.detailsHidden) return { headline: `${f.count} applications have stalled, worth ${money(f.dollars)}. ${f.byProduct[0]!.product} is the largest group, with ${f.byProduct[0]!.count}.${mostWaitOn(f)}`, action: { label: 'Show the pipeline by product', ask: 'Show the pipeline by product' } };
  const ranked = [...f.items].sort((a, b) => applicationWeight(b) - applicationWeight(a));
  const top = ranked[0]!;
  const n = Math.min(FOLLOW_UPS, ranked.length);
  const headline = `${f.count} ${f.count === 1 ? 'has' : 'have'} stalled. ${top.name}’s ${money(top.amount)} ${product(top.product)} matters most: ${days(top.daysInStatus)} ${inStatus(top.status)}, over the ${top.threshold}-day threshold.${top.hold ? ` ${top.hold.label}.` : ''}${mostWaitOn(f)}`;
  if (own) return { headline, action: { label: 'Why is it stuck?', ask: `Why is application #${top.applicationId} stuck?` } };
  return { headline, action: { label: `Create follow-ups for the ${n} most stalled`, ask: `Create follow-up tasks for applications ${ranked.slice(0, n).map((a) => `#${a.applicationId}`).join(', ')}` } };
}

/** The list beside DI's read: overdue first, most urgent at the top, so the one it names is row one. The rest stay oldest first. */
export const referralOrder = (items: InboxItem[], now = Date.now()) => [...items].sort((a, b) => Number(b.overdue) - Number(a.overdue) || (a.overdue && b.overdue ? referralWeight(b, now) - referralWeight(a, now) : 0));

export function referralTake(items: InboxItem[], own: boolean, now = Date.now()): DiTake {
  const late = items.filter((i) => i.overdue).sort((a, b) => referralWeight(b, now) - referralWeight(a, now));
  const top = late[0];
  if (!top) return { headline: items.length ? 'Nothing is overdue. Oldest work is first.' : 'Nothing is waiting.' };
  // Say why it is first: a raised priority outranks a few more days late. The count is on the page already, so it isn't repeated here.
  const late1 = days(overdueDays(top, now));
  const why = top.priority === 'Urgent' || top.priority === 'High' ? `${top.priority} priority and overdue by ${late1}` : late.length > 1 ? `overdue by ${late1}, the longest` : `overdue by ${late1}`;
  const who = own || !top.assignee ? '' : ` ${top.assignee.name} has it.`;
  return { headline: `Work ${top.name}’s ${lower(top.typeLabel)} first: ${why}.${who}`, action: own ? { label: 'Prepare me for the meeting', ask: `Prepare me for my meeting with ${top.name}${top.last4 ? `, ending ${top.last4}` : ''}` } : { label: 'Show what’s overdue', ask: 'Show my team’s overdue referrals' } };
}

export interface TodayOutcome {
  outcome: 'answer' | 'approval';
  toolCalls: ToolCallRecord[];
  approval?: { record: Approval; card: ApprovalCardBlock };
  superseded: string[];
}

export async function runToday(input: TodayWho & { runId: string; threadId: string; user: { id: string; name: string; title: string } }, deps: { gateway: ToolGateway; beatMs?: number }, state: GoalThread, sink: RunSink): Promise<TodayOutcome> {
  const beat = () => (deps.beatMs ? new Promise((r) => setTimeout(r, deps.beatMs)) : Promise.resolve());
  const toolCalls: ToolCallRecord[] = [];
  const has = (app: string) => input.apps.includes(app);
  sink.routing(GOAL_AGENT, 'Planning your day');
  const steps = [...(has('referrals') ? [{ id: 'referrals', label: 'Check your referrals' }] : []), ...(has('lap') ? [{ id: 'pipeline', label: 'Check the loan pipeline' }] : []), { id: 'rank', label: 'Rank what matters most' }];
  const plan = await buildToday(input, deps.gateway);
  const chase = plan.followUps.length > 0;
  const all = chase ? [...steps, { id: 'followups', label: 'Prepare follow-ups for you to approve' }] : steps;
  state.planId = sink.plan('Plan', GOAL_AGENT, all.map((s) => ({ ...s, agent: GOAL_AGENT, state: 'waiting' as const })), { task: true });
  state.stepIds = all.map((s) => s.id);
  for (const s of steps) {
    sink.step(state.planId, { id: s.id, state: 'running' });
    await beat();
    sink.step(state.planId, { id: s.id, state: 'done', resultSummary: s.id === 'referrals' ? `${plan.overdue} overdue` : s.id === 'pipeline' ? `${plan.stalled.count} stalled` : undefined });
  }
  await sink.text(todayText(plan), GOAL_AGENT);
  if (plan.items.length) await sink.block(todayList(plan, input.runId, { label: 'Your day' }));
  if (chase) {
    state.approvalStep = 'followups';
    sink.step(state.planId, { id: 'followups', state: 'running' });
    const ctx: GatewayContext = { ...input, members: new Map() };
    const r = await deps.gateway.call('lap_follow_ups_create', { application_ids: plan.followUps }, ctx, 'pipeline');
    toolCalls.push({ name: 'lap_follow_ups_create', input: { application_ids: plan.followUps }, ok: r.ok, ms: 0, error: r.ok ? undefined : r.code });
    if (r.ok && r.tasks) {
      const card = taskCard(r.tasks, input);
      sink.step(state.planId, { id: 'followups', state: 'needs_input', resultSummary: 'Waiting for your approval' });
      await sink.text('I’ve prepared follow-ups for the owners of the top stalled applications. Nothing goes out until you approve it.', GOAL_AGENT);
      await sink.block(card);
      return { outcome: 'approval', toolCalls, approval: { record: r.tasks.approval, card }, superseded: r.tasks.superseded };
    }
    sink.step(state.planId, { id: 'followups', state: 'skipped', resultSummary: 'They already have open tasks' });
  }
  for (const i of plan.items.slice(0, 2)) sink.suggestion(i.ask);
  return { outcome: 'answer', toolCalls, superseded: [] };
}
