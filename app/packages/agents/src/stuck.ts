// Stuck applications (Scenario 2): the loan officer's queue of applications that need them, why each
// is stuck with the evidence, the counteroffers that fit policy, and what to do about it. Underwriters
// make credit decisions: DI only works out what fits and hands it to them. DI never contacts a member:
// scripts, messages and notices are drafted into staff tasks for a person to send. Nothing is written
// to the loan system.
import { z } from 'zod';
import type { Block, ListBlock } from '@dinext/block-schemas';
import { CoreError, DRAFT_NOTICE_FROM, OUTCOMES, shortDay, type CounterOption, type PullThrough, type StuckApp, type StuckDetail, type StuckOutcome, type StuckReason, type StuckService, type StuckWho, type TaskService, type CalendarStore } from '@dinext/di-core';
import { newBlockId } from './answer.ts';
import { askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec, type ModuleWork } from './moduleAgent.ts';

export const STUCK_AGENT = 'Stuck Applications';
const NO_ACCESS = 'Stuck applications are for loan officers and the people who lead them.';
const UNDERWRITING = { userId: 'team:underwriting', name: 'Underwriting team' };
const SHOWN = 25;

const APP = String.raw`(?:application|app|loan)\s*#?(\d{1,7})`;
const QUEUE = /\bwhich (?:of )?(?:my |the |our |my branch['’]s )?(?:loan )?(?:applications?|apps|loans) (?:are |is )?(?:stuck|need (?:me|attention))\b|\bstuck applications?,? and why\b/i;
const DETAIL = new RegExp(String.raw`\bwhy is ${APP} stuck\b|\b(?:evidence|story|detail) (?:for|on|behind) ${APP}`, 'i');
const OPTIONS = new RegExp(String.raw`\b(?:counter ?offers?|options|structures?) (?:for|on) ${APP}`, 'i');
const SEND = new RegExp(String.raw`\bsend (?:option )?([ab])\b[^.?!]{0,30}${APP}[^.?!]{0,30}underwrit`, 'i');
const DRAFT = new RegExp(String.raw`\bdraft (?:the |a )?(call script|message|notice)[^.?!]{0,30}${APP}`, 'i');
const BOOK = new RegExp(String.raw`\bbook (?:a |the )?closing(?: appointment)? for ${APP}`, 'i');
const NOT_REACHED = /\brecord that we couldn['’]t reach [^(]{0,60}\(application #(\d{1,7})\)/i;
const RECORD = new RegExp(String.raw`\brecord (?:that )?${APP}[^.?!]{0,10}(documents? received|condition cleared|counter ?offer accepted|member not reached|not reached|financed elsewhere|withdrawn|incomplete)(?: (?:with|at|by) (a dealer|the dealer|another lender|a bank))?`, 'i');
const RESULTS = /\bpull.?through\b|\bwhy (?:are|were|do) (?:we |our )?(?:approved )?loans? (?:being )?(?:lost|lose)\b|\bwhy (?:are|did) we los(?:e|ing) (?:approved )?loans\b/i;
export const STUCK_REQUEST = new RegExp([QUEUE, DETAIL, OPTIONS, SEND, DRAFT, BOOK, NOT_REACHED, RECORD, RESULTS].map((r) => r.source).join('|'), 'i');

const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const one = (n: number, a: string, b: string) => `${n.toLocaleString('en-US')} ${n === 1 ? a : b}`;
const first = (name: string) => name.split(/\s+/)[0]!;
const product = (p: string) => p.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase()).replace(/ Card\b/g, ' card');
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const title = (a: Pick<StuckApp, 'name' | 'amount' | 'product' | 'applicationId'>) => `${a.name}: ${usd(a.amount)} ${product(a.product)} · #${a.applicationId}`;
/** A block under an answer whose sources the answer already shows. */
const bare = (b: Block): Block => ({ ...b, provenance: { ...b.provenance, sources: [] } });

const BADGE: Record<StuckReason, { label: string; tone: 'danger' | 'warning' | 'neutral' }> = {
  shopping: { label: 'Dealer risk', tone: 'danger' },
  structure: { label: 'Needs a new offer', tone: 'warning' },
  identity: { label: 'Identity check', tone: 'warning' },
  unfunded: { label: 'Not funded', tone: 'warning' },
  waiting: { label: 'Stalled', tone: 'neutral' },
};
/** What the queue card says about each kind, in the order they're worked. */
const KINDS: [StuckReason, string, string][] = [
  ['shopping', 'may go to a dealer today', 'may go to a dealer today'],
  ['structure', 'needs a different offer', 'need a different offer'],
  ['identity', 'has an identity check to fix', 'have an identity check to fix'],
  ['unfunded', 'was approved but never funded', 'were approved but never funded'],
];
export const queueSentence = (items: StuckApp[]) => KINDS.map(([k, a, b]) => ({ n: items.filter((x) => x.reason === k).length, a, b })).filter((k) => k.n).map((k) => `${k.n} ${k.n === 1 ? k.a : k.b}`).join(', ');

type Action = { label: string; ask: string };
/** The two things to do about an application, the first the one that moves it. */
export function nextActions(a: Pick<StuckApp, 'applicationId' | 'reason' | 'notice'>): Action[] {
  const id = a.applicationId;
  const script = { label: 'Draft the call script', ask: `Draft the call script for application #${id}` };
  const legal = { label: 'Draft Reg B notice', ask: `Draft the notice for application #${id}` };
  if (a.reason === 'shopping') return [script, { label: 'Book closing', ask: `Book a closing appointment for application #${id}` }];
  if (a.reason === 'structure') return [{ label: 'See the options', ask: `Show the options for application #${id}` }, script];
  if (a.reason === 'identity') return [{ label: 'Draft address message', ask: `Draft the message for application #${id}` }, ...(a.notice && a.notice.day >= DRAFT_NOTICE_FROM ? [legal] : [])];
  if (a.reason === 'unfunded') return [script, { label: 'Mark financed elsewhere', ask: `Record that application #${id} financed elsewhere with a dealer` }];
  return [{ label: 'Create a follow-up', ask: `Create a follow-up task for application #${id}` }, ...(a.notice && a.notice.day >= DRAFT_NOTICE_FROM ? [legal] : [])];
}

/** For someone who leads: ask the officer, and see the offers where there are any. */
export function leadActions(a: Pick<StuckApp, 'applicationId' | 'reason' | 'owner'>): Action[] {
  const id = a.applicationId;
  return [{ label: `Follow up with ${first(a.owner)}`.slice(0, 30), ask: `Create a follow-up task for application #${id}` }, ...(a.reason === 'structure' ? [{ label: 'See the options', ask: `Show the options for application #${id}` }] : [])];
}
/** Whether the viewer leads the person this application belongs to. */
const others = (a: Pick<StuckApp, 'ownerId'>, viewer?: { employeeId?: number; leads?: boolean }) => Boolean(viewer?.leads && a.ownerId !== viewer.employeeId);

export function queueList(items: StuckApp[], runId: string, viewer?: { employeeId?: number; leads?: boolean }): ListBlock {
  return {
    id: newBlockId('stk'),
    type: 'list',
    version: '1.0.0',
    title: 'Work these in order',
    provenance: { agent: STUCK_AGENT, runId, operations: ['stuck.queue'], sources: [] },
    freshness: { kind: 'none' },
    data: {
      layout: 'list',
      items: items.slice(0, SHOWN).map((a) => ({
        id: `stk${a.applicationId}`,
        title: title(a).slice(0, 160),
        subtitle: `${others(a, viewer) ? `With ${a.owner}. ` : ''}${a.why} ${a.risk}`.slice(0, 240),
        lead: a.due === 'Today by noon' ? 'By noon' : a.due,
        link: askLink(`Show the evidence for application #${a.applicationId}`),
        badge: BADGE[a.reason],
        actions: (others(a, viewer) ? leadActions(a) : nextActions(a)).slice(0, 2).map((x) => ({ label: x.label, link: askLink(x.ask) })),
      })),
    },
  };
}

/** What to do about it, in a sentence or two. Payroll is offered as proof only as far as policy says. */
export function advice(a: StuckDetail) {
  const pay = a.payroll ? ` Their pay from ${a.payroll.from} (${usd(a.payroll.each)}) arrives here: ${a.policy?.payrollProvesIncome === 'yes' ? 'send it to underwriting as proof of income instead of waiting for stubs.' : 'if credit policy accepts it as proof of income (not yet confirmed), it could replace the pay stubs.'}` : '';
  if (a.reason === 'shopping') return `Call before noon.${pay}`;
  if (a.reason === 'structure') return 'Look at the options and send one to underwriting before it is declined. The underwriter decides.';
  if (a.reason === 'identity') return `Ask them to confirm the new address in the app, or to bring photo ID and proof of address. It isn’t a decline.${a.notice ? ` Day ${a.notice.day} of 30: the notice of what’s missing is due ${shortDay(a.notice.due)}.` : ''}`;
  if (a.reason === 'unfunded') return 'Make a short, no-pressure call to ask what happened, and record the reason. If a dealer financed it, review the rate in 60 days.';
  return a.hold ? a.hold.nextStep : 'Ask its owner where it stands.';
}

/** Wording a staff member can use. It never mentions what DI inferred (a dealer, an inquiry, a payment). */
export function draft(kind: 'script' | 'message' | 'notice', a: StuckDetail, officer: string, institution: string) {
  const who = first(a.name);
  const loan = product(a.product);
  const payment = a.rate && a.term ? ` The approved rate is ${a.rate}% for ${a.term} months.` : '';
  if (kind === 'notice') {
    const needed = a.reason === 'identity' ? 'proof of your current address and a photo ID' : a.hold ? a.hold.label.replace(/ (?:hasn’t|isn’t) .*$| is outstanding$/, '').toLowerCase() : 'the information listed in our earlier request';
    const them = / and |s$/.test(needed) ? 'them' : 'it';
    return `Notice of incomplete application (draft for compliance review, not sent)\n\nDear ${a.name},\n\nWe received your application for a ${usd(a.amount)} ${loan} on ${shortDay(a.applied)}. To continue we need ${needed}.\n\nPlease send ${them} within 14 days of the date of this notice. If we don’t receive ${them}, we can’t consider your application further.\n\n${institution}`;
  }
  if (kind === 'message') {
    return a.reason === 'identity'
      ? `Hi ${who}, to finish your ${loan} application we need to confirm your address. Please confirm it in the app, or bring a photo ID and a recent bill showing it. This isn’t a decision on your application. ${officer}, ${a.branch}`
      : `Hi ${who}, there’s one step left on your ${loan} application. Can you finish it in the app, or tell me a good time to come in? ${officer}, ${a.branch}`;
  }
  if (a.reason === 'shopping') return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}. Your ${loan} is conditionally approved and I’d like to get it finished today. Can you come in, or send your pay stubs in the app?${payment ? payment : ''} If another way of confirming your income would help, I’ll check what we can accept.”`;
  if (a.reason === 'structure') return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}. I’m looking at your ${loan} application and may have an option that suits you better. Is now a good time to talk through your other payments?”`;
  if (a.reason === 'unfunded') return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}, following up on your ${loan} approval. Did you get everything sorted? If anything held you up, or you financed elsewhere, I’d like to hear it, with no pressure.”`;
  return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}. I’m calling about your ${loan} application: is there anything holding it up that I can help with?”`;
}

const OUTCOME_WORDS: Record<StuckOutcome, string> = { documents_received: 'Documents received', counter_accepted: 'Counteroffer accepted', not_reached: 'Member not reached', financed_elsewhere: 'Financed elsewhere', withdrawn: 'Withdrawn or incomplete' };

const listed = (all: string[]) => (all.length < 2 ? (all[0] ?? '') : `${all.slice(0, -1).join(', ')}${all.length > 2 ? ',' : ''} and ${all.at(-1)}`);
const NAMED = 3;

/** How approvals became loans: what is still due to close kept apart from what was lost. */
export function pullThroughSentence(r: PullThrough, where: string) {
  const total = r.categories.reduce((s, c) => ({ approved: s.approved + c.approved, funded: s.funded + c.funded, late: s.late + c.late }), { approved: 0, funded: 0, late: 0 });
  const open = r.unfunded.slice(0, NAMED).map((u) => `${u.name} (${usd(u.amount)} ${product(u.product)}, ${u.scheduled ? `closing ${shortDay(u.scheduled)}` : `no closing date since approval on ${shortDay(u.decided)}`})`);
  if (r.unfunded.length > NAMED) open.push(`${r.unfunded.length - NAMED} more`);
  const how = (l: PullThrough['lost'][number]) => (l.outcome === 'financed_elsewhere' ? `financed elsewhere${l.lenderType ? ` (${l.lenderType === 'Dealer' ? 'a dealer' : 'another lender'})` : ''}` : l.outcome === 'not_reached' ? 'not reached' : 'withdrew, reason not given');
  const lost = r.lost.length <= NAMED
    ? r.lost.map((l) => (l.outcome === 'not_reached' ? `we couldn’t reach ${l.name}` : `${l.name} ${how(l)}`))
    : [...new Set(r.lost.map(how))].map((h) => `${r.lost.filter((l) => how(l) === h).length} ${h}`);
  return [
    `**${total.funded} of ${total.approved} approved applications funded** ${where} in the last ${r.days} days; ${total.late || 'none'} of them late (more than 10 days after approval).`,
    r.unfunded.length ? `**${r.unfunded.length} approved but not funded yet**: ${listed(open)}.` : '',
    r.lost.length ? `${one(r.lost.length, 'application was', 'applications were')} lost in the same period: ${lost.join('; ')}.` : '',
  ].filter(Boolean).join(' ');
}

/** The follow-up each outcome leaves behind, so nothing is lost through silence. */
export function followUp(outcome: StuckOutcome, a: Pick<StuckDetail, 'applicationId' | 'name' | 'notice'>, me: { userId: string; name: string }, today: string) {
  const id = a.applicationId;
  if (outcome === 'documents_received') return { owner: me, due: today, title: `Move #${id} (${a.name}) to closing and book funding`, notes: 'Documents received. Clear the condition in the loan system and book the funding appointment.' };
  if (outcome === 'counter_accepted') return { owner: UNDERWRITING, due: today, title: `Update #${id} (${a.name}) to the accepted counteroffer`, notes: `${a.name} accepted the counteroffer. Update the application in the loan system.` };
  if (outcome === 'not_reached') return { owner: me, due: addDays(today, 2), title: `Try ${a.name} again about #${id}`, notes: 'Not reached. Call once more and send a secure message.' };
  if (outcome === 'financed_elsewhere') return { owner: me, due: addDays(today, 60), title: `Review ${a.name}’s rate for a refinance`, notes: `#${id} was financed elsewhere. Dealer rates are often higher than ours: check theirs and offer a refinance if it saves them money.` };
  return { owner: me, due: a.notice ? a.notice.due : addDays(today, 5), title: `Review the Regulation B notice for #${id} (${a.name})`, notes: 'Withdrawn or incomplete. Confirm which notice is due and send it after compliance review.' };
}

export interface StuckDeps {
  stuck: StuckService;
  tasks: TaskService;
  calendar: Pick<CalendarStore, 'create'>;
  /** The work day: the day after the last build, as the calendar counts it. */
  today: () => string;
  institution: string;
}

const whoOf = (ctx: ModuleContext): StuckWho => {
  if (!ctx.modules.includes('stuck')) throw new CoreError('NO_ACCESS', NO_ACCESS);
  // A loan officer works their own list; someone who leads sees what their branches hold.
  return { ...(ctx.employeeId !== undefined && !ctx.leads && ctx.purviewBranches?.length ? { employeeId: ctx.employeeId } : {}), branches: ctx.purviewBranches?.length ? ctx.purviewBranches : null };
};

const SOURCES: ModuleSpec['sources'] = [
  { kind: 'table', label: 'Loan applications', ref: 'table:cdm_loan_application' },
  { kind: 'table', label: 'Credit report detail', ref: 'table:cdm_credit_tradeline' },
  { kind: 'table', label: 'ACH and direct deposit feed', ref: 'table:cdm_transaction' },
];

export function stuckModule(deps: StuckDeps): ModuleSpec {
  const need = async (id: number, ctx: ModuleContext) => {
    if (!(await deps.stuck.loaded())) throw new CoreError('NOT_FOUND', 'The loan system detail behind stuck applications isn’t loaded for this institution yet.');
    const a = await deps.stuck.application(id, whoOf(ctx));
    if (!a) throw new CoreError('NOT_FOUND', `Application #${id} isn’t one you can see.`);
    return a;
  };
  const change = (n: number) => `${n >= 0 ? '+' : '−'}${usd(Math.abs(n))}`;
  const optionsTable = (a: StuckDetail, runId: string): Block => {
    const table = moduleTable(spec, `Options for ${a.name}, #${a.applicationId}`, runId, 'stuck.counteroffer', [{ field: 'option', headerName: 'Option', type: 'text' }, { field: 'payment', headerName: 'A month (change)', type: 'text' }, { field: 'dti', headerName: `DTI (max ${a.policy!.maxDti}%)`, type: 'text' }, { field: 'interest', headerName: 'Interest over term', type: 'currency' }], a.options!.map((o) => ({ option: `${o.label.replace(/, paying off the .*$/, ', pays off card')}, over ${o.months} months`, payment: `${usd(o.payment)} (${change(o.monthlyChange)})`, dti: `${o.dti}%, ${o.fits ? 'fits' : 'over'}`, interest: o.interest })), a.asOf);
    return bare(withRowActions(table, a.options!.map((o) => (o.key !== 'asked' && o.fits ? { actions: [{ label: 'Send to underwriting', link: askLink(`Send option ${o.key === 'smaller' ? 'A' : 'B'} for application #${a.applicationId} to underwriting`) }] } : undefined))));
  };
  /** One option in a sentence, for the suggestion handed to underwriting. */
  const told = (o: CounterOption) => `**${o.label}**: ${usd(o.payment)} a month (${change(o.monthlyChange)}) over ${o.months} months, debt-to-income ${o.dti}%, about ${usd(o.interest)} in interest over the term.`;
  /** What fits, leading with the option that leaves the most room, with what it costs over its term. */
  const said = (all: CounterOption[]) => {
    const fits = all.filter((o) => o.key !== 'asked' && o.fits).sort((a, b) => a.dti - b.dti);
    const [best, next] = fits;
    if (!best) return 'Neither a smaller loan nor paying off a card brings it within policy.';
    const letter = (o: CounterOption) => (o.key === 'smaller' ? 'A' : 'B');
    const line = (o: CounterOption) => `${usd(o.payment)} a month (${change(o.monthlyChange)}) over ${o.months} months, ${o.dti}%, about ${usd(o.interest)} in interest over the term`;
    return `**Option ${letter(best)} leaves the most room under the limit**: ${line(best)}${best.saves ? `, and about ${usd(best.saves)} a year less card interest at first` : ''}.${next ? ` Option ${letter(next)} also fits: ${line(next)}${next.saves ? '' : ', leaving the card as it is'}.` : ''}`;
  };
  const task = (p: { owner: { userId: string; name: string }; title: string; notes: string; due: string }, summary: string, changes: { label: string; before: string; after: string }[], text: string, done: string, risk: 'low' | 'medium' = 'low') => ({ change: { summary, changes, text, done, risk, apply: p } });
  const applyTask = async (p: { owner: { userId: string; name: string }; title: string; notes: string; due: string }, meta: { approvalId: string }, ctx: ModuleContext) => deps.tasks.create({ ...p, notes: p.notes.slice(0, 500) }, { approvalId: meta.approvalId, actor: ctx.user.name, on: deps.today() });
  const idArg = z.number().int().positive();

  const spec: ModuleSpec = {
    id: 'stuck',
    prefix: 'stk',
    agent: STUCK_AGENT,
    request: STUCK_REQUEST,
    shared: STUCK_REQUEST,
    noAccess: NO_ACCESS,
    complete: true,
    sources: SOURCES,
    prompt: ({ tenant, user, title: job }) => `You are the Stuck Applications agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${job}) keeps loan applications moving. Underwriters make credit decisions; you never approve, decline or change a loan, and you never contact a member.

- stk_queue: the applications that need someone, in the order to work them, with why each is stuck.
- stk_application (application_id): one application with its evidence and what to do.
- stk_counteroffer (application_id): the loan as asked against options that fit credit policy.
- stk_send_counter (application_id, option A or B): hand an option to underwriting. Returns approval_required.
- stk_draft (application_id, kind call_script, message or notice): wording for staff to use, saved as a task. Returns approval_required.
- stk_book (application_id): book a closing appointment. Returns approval_required.
- stk_outcome (application_id, outcome, lender_type): record what happened. Returns approval_required.
- stk_results: how many approved loans were funded, and why others were lost.
Reasons are likely, not certain: never tell the user to quote them to a member.`,
    plan: (t) => {
      let m = SEND.exec(t);
      if (m) return { tool: 'stk_send_counter', args: { application_id: Number(m[2]), option: m[1]!.toUpperCase() } };
      m = DRAFT.exec(t);
      if (m) return { tool: 'stk_draft', args: { application_id: Number(m[2]), kind: /script/i.test(m[1]!) ? 'call_script' : m[1]!.toLowerCase() } };
      m = BOOK.exec(t);
      if (m) return { tool: 'stk_book', args: { application_id: Number(m[1]) } };
      m = NOT_REACHED.exec(t);
      if (m) return { tool: 'stk_outcome', args: { application_id: Number(m[1]), outcome: 'not_reached' } };
      m = RECORD.exec(t);
      if (m) {
        const said_ = m[2]!.toLowerCase();
        const outcome = /document|condition/.test(said_) ? 'documents_received' : /counter/.test(said_) ? 'counter_accepted' : /reach/.test(said_) ? 'not_reached' : /elsewhere/.test(said_) ? 'financed_elsewhere' : 'withdrawn';
        return { tool: 'stk_outcome', args: { application_id: Number(m[1]), outcome, ...(m[3] ? { lender_type: /dealer/i.test(m[3]) ? 'Dealer' : 'Another lender' } : {}) } };
      }
      m = OPTIONS.exec(t);
      if (m) return { tool: 'stk_counteroffer', args: { application_id: Number(m[1]) } };
      m = DETAIL.exec(t);
      if (m) return { tool: 'stk_application', args: { application_id: Number(m[1] ?? m[2]) } };
      if (RESULTS.test(t)) return { tool: 'stk_results', args: {} };
      return { tool: 'stk_queue', args: {} };
    },
    today: async (ctx): Promise<ModuleWork | null> => {
      // The queue is for whoever works or leads it, not for an institution-wide reader.
      if (!ctx.purviewBranches?.length || !(await deps.stuck.loaded())) return null;
      const { items } = await deps.stuck.queue(whoOf(ctx));
      if (!items.length) return null;
      const lead = items[0]!;
      const rest = items.filter((x) => x.reason === 'waiting').length;
      const second = others(lead, ctx) ? leadActions(lead)[0]! : nextActions(lead).map((x) => ({ label: `${x.label.replace(/^Draft the /, 'Draft ')} for ${first(lead.name)}`.slice(0, 30), ask: x.ask }))[0]!;
      const reasons = [queueSentence(items), rest ? `${rest} more past ${rest === 1 ? 'its' : 'their'} time limit` : ''].filter(Boolean).join('; ');
      return { id: 'stk_queue', title: 'Stuck applications', lead: `${items.length} ${items.length === 1 ? 'app' : 'apps'}`, why: `First: ${lead.name} (#${lead.applicationId}). ${reasons}.`.slice(0, 240), badge: lead.reason === 'shopping' ? 'Dealer risk by noon' : lead.due === 'Today' ? 'Today' : 'This week', ask: 'Which applications are stuck, and why?', weight: 130, covers: 'applications', actions: [second, { label: 'See why', ask: 'Which applications are stuck, and why?' }] };
    },
    tools: [
      {
        name: 'stk_queue',
        description: 'The loan applications that need someone, in the order to work them: why each is stuck, the risk, when it is due and what to do.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          if (!(await deps.stuck.loaded())) return { text: 'The loan system detail behind stuck applications isn’t loaded for this institution yet.' };
          const { items, asOf } = await deps.stuck.queue(whoOf(ctx));
          if (!items.length) return { text: `Nothing is stuck as of ${shortDay(asOf)}.` };
          const clear = items.filter((x) => x.reason !== 'waiting');
          const rest = items.length - clear.length;
          const lead = items[0]!;
          return {
            text: `**${one(items.length, 'application needs', 'applications need')} attention**${clear.length ? `: ${queueSentence(clear)}${rest ? `; ${rest} more ${rest === 1 ? 'is' : 'are'} past ${rest === 1 ? 'its' : 'their'} time limit` : ''}` : ''}. Start with **${lead.name}** (#${lead.applicationId}), ${lead.due.toLowerCase()}.${items.length > SHOWN ? ` The first ${SHOWN} are listed.` : ''} Underwriters make the credit decisions; these keep each one moving.`,
            blocks: [queueList(items, ctx.runId, ctx)],
            suggestions: [`Show the evidence for application #${lead.applicationId}`, 'Show our pull-through and why loans were lost'],
          };
        },
      },
      {
        name: 'stk_application',
        description: 'One loan application: why it is stuck, the evidence behind that (status history, document requests, signals, addresses, credit report, payroll and payments), what to do, and what has been recorded.',
        input: z.object({ application_id: idArg }).strict(),
        run: async (a: { application_id: number }, ctx) => {
          const d = await need(a.application_id, ctx);
          const evidence = moduleTable(spec, 'What the records show', ctx.runId, 'stuck.evidence', [{ field: 'date', headerName: 'Date', type: 'text' }, { field: 'what', headerName: 'What', type: 'text' }, { field: 'source', headerName: 'Source', type: 'text' }], d.evidence.map((e) => ({ date: e.date ? (e.date.slice(0, 4) === d.asOf.slice(0, 4) ? shortDay(e.date) : `${shortDay(e.date)}, ${e.date.slice(0, 4)}`) : '', what: e.what, source: e.source })), d.asOf);
          const last = d.outcomes[0];
          return {
            text: `**${title(d)}** (${d.status.toLowerCase()}). ${d.why} **Risk:** ${d.risk} **Next:** ${advice(d)}${last ? ` Last recorded: ${OUTCOME_WORDS[last.outcome].toLowerCase()} by ${last.by} on ${shortDay(last.on)}.` : ''} These reasons are likely, not certain: don’t quote them to the member.`,
            blocks: [...(d.options ? [optionsTable(d, ctx.runId)] : []), bare(evidence)],
            suggestions: [...nextActions(d).map((x) => x.ask), `Record that we couldn’t reach ${first(d.name)} (application #${d.applicationId})`].slice(0, 3),
          };
        },
      },
      {
        name: 'stk_counteroffer',
        description: 'The loan as asked against the options that fit credit policy: a smaller amount, or a larger loan that pays off a higher-rate card, with payment, debt-to-income and interest saved. The underwriter decides.',
        input: z.object({ application_id: idArg }).strict(),
        run: async (a: { application_id: number }, ctx) => {
          const d = await need(a.application_id, ctx);
          if (!d.options) return { text: `Application #${d.applicationId} isn’t over a policy limit on what DI holds, so there’s no counteroffer to work out. ${d.why}` };
          const [asked, ...others] = d.options;
          return {
            text: `${said(d.options)} As asked, debt-to-income would be ${asked!.dti}% against a ${d.policy!.maxDti}% limit. Worked from the credit report at a ${d.policy!.rate}% policy rate. **The underwriter decides**; DI only shows what fits.`,
            blocks: [optionsTable(d, ctx.runId)],
            suggestions: others.filter((o) => o.fits).map((o) => `Send option ${o.key === 'smaller' ? 'A' : 'B'} for application #${d.applicationId} to underwriting`),
          };
        },
      },
      {
        name: 'stk_send_counter',
        description: 'Prepare handing option A (smaller loan) or B (consolidation) to underwriting as a suggested counteroffer, with the calculation. Returns approval_required.',
        input: z.object({ application_id: idArg, option: z.enum(['A', 'B']) }).strict(),
        run: async (a: { application_id: number; option: 'A' | 'B' }, ctx) => {
          const d = await need(a.application_id, ctx);
          const o = d.options?.find((x) => x.key === (a.option === 'A' ? 'smaller' : 'consolidate'));
          if (!o) throw new CoreError('INVALID', `There’s no option ${a.option} for application #${d.applicationId}.`);
          if (!o.fits) throw new CoreError('INVALID', `Option ${a.option} doesn’t fit policy: debt-to-income would be ${o.dti}%.`);
          const asked = d.options![0]!;
          const notes = `Suggested counteroffer from ${ctx.user.name} for ${d.name}, #${d.applicationId}. As asked: ${usd(asked.amount)}, ${asked.dti}% against ${d.policy!.maxDti}%. Option ${a.option}: ${usd(o.amount)}, ${usd(o.payment)}/month over ${o.months}, ${o.dti}%${o.saves ? `, saves about ${usd(o.saves)}/year` : ''}. Underwriting decides; log for fair lending.`;
          return task({ owner: UNDERWRITING, title: `Counteroffer to review: #${d.applicationId} ${d.name}, option ${a.option}`, notes, due: deps.today() }, `Send option ${a.option} for #${d.applicationId} to underwriting`, [{ label: `#${d.applicationId}, ${d.name}`, before: `As asked: ${usd(asked.amount)}, ${asked.dti}%`, after: `Suggested: ${usd(o.amount)}, ${o.dti}%` }], `I’ve prepared the suggestion for the **underwriting team**: ${told(o)} Nothing changes on the application unless an underwriter decides to.`, `Sent option ${a.option} for #${d.applicationId} to underwriting. It’s in the tasks you’ve given others.`, 'medium');
        },
        apply: applyTask,
      },
      {
        name: 'stk_draft',
        description: 'Prepare wording for staff to use about an application: a call script, a secure message, or a Regulation B notice of incompleteness for compliance review. Saved as a task; DI sends nothing. Returns approval_required.',
        input: z.object({ application_id: idArg, kind: z.enum(['call_script', 'message', 'notice']) }).strict(),
        run: async (a: { application_id: number; kind: 'call_script' | 'message' | 'notice' }, ctx) => {
          const d = await need(a.application_id, ctx);
          if (a.kind === 'notice' && !d.notice) throw new CoreError('INVALID', `Application #${d.applicationId} isn’t incomplete, so there’s no notice of incompleteness to draft.`);
          const kind = a.kind === 'call_script' ? 'script' : a.kind;
          const words = draft(kind, d, ctx.user.name, deps.institution);
          const what = { script: 'Call', message: 'Send a secure message to', notice: 'Review the notice for' }[kind];
          const due = kind === 'notice' ? d.notice!.due : deps.today();
          const label = { script: 'call script', message: 'message', notice: 'incomplete-application notice' }[kind];
          const out = task({ owner: { userId: ctx.user.id, name: ctx.user.name }, title: `${what} ${d.name} about #${d.applicationId}`, notes: words, due }, `${what} ${d.name} about #${d.applicationId}`, [{ label: `Task for ${ctx.user.name}`, before: 'None', after: `${what} ${d.name} · due ${shortDay(due)} · text below` }], `I’ve prepared a task with the ${label} shown below.${kind === 'notice' ? ` It must go by ${shortDay(due)}, day 30, after compliance review; it gives ${first(d.name)} 14 days to reply.` : ''} DI sends nothing.`, `Saved the ${label} as your task, due ${shortDay(due)}.`);
          const preview: Block = { id: newBlockId('stk'), type: 'text', version: '1.0.0', title: `Draft ${label}`, provenance: { agent: STUCK_AGENT, runId: ctx.runId, operations: ['stuck.draft'], sources: [] }, freshness: { kind: 'none' }, data: { markdown: words } };
          return { change: { ...out.change, blocks: [preview] } };
        },
        apply: applyTask,
      },
      {
        name: 'stk_book',
        description: 'Prepare a closing appointment today at 3 pm for the applicant, on the officer’s calendar. Returns approval_required.',
        input: z.object({ application_id: idArg }).strict(),
        run: async (a: { application_id: number }, ctx) => {
          const d = await need(a.application_id, ctx);
          const day = deps.today();
          const name = `Closing: ${d.name}, #${d.applicationId}`;
          return { change: { summary: `Book a closing appointment with ${d.name}`, changes: [{ label: name, before: 'Not booked', after: `${shortDay(day)}, 3:00 to 3:30 pm` }], text: `I’ve prepared a closing appointment on your calendar for **${shortDay(day)} at 3 pm**. Confirm the time with ${first(d.name)} when you speak.`, done: `Booked ${shortDay(day)} at 3 pm with ${d.name}.`, risk: 'low', apply: { owner: { userId: ctx.user.id, name: ctx.user.name }, title: name, startsAt: `${day}T15:00`, endsAt: `${day}T15:30`, withWhom: d.name, withUserId: null, source: `Application #${d.applicationId}`, link: `/m/lap?id=${d.applicationId}`, partyId: d.partyId } } };
        },
        apply: async (p: Parameters<CalendarStore['create']>[0], meta) => deps.calendar.create(p, { approvalId: meta.approvalId, on: deps.today() }),
      },
      {
        name: 'stk_outcome',
        description: 'Prepare recording what happened on an application (documents received, counteroffer accepted, member not reached, financed elsewhere, withdrawn), with the follow-up it needs. Recorded in DI only. Returns approval_required.',
        input: z.object({ application_id: idArg, outcome: z.enum(OUTCOMES), lender_type: z.enum(['Dealer', 'Another lender']).optional() }).strict(),
        run: async (a: { application_id: number; outcome: StuckOutcome; lender_type?: string }, ctx) => {
          const d = await need(a.application_id, ctx);
          const next = followUp(a.outcome, d, { userId: ctx.user.id, name: ctx.user.name }, deps.today());
          const word = `${OUTCOME_WORDS[a.outcome]}${a.lender_type ? ` (${a.lender_type.toLowerCase()})` : ''}`;
          const ends = a.outcome === 'financed_elsewhere' || a.outcome === 'withdrawn';
          return { change: { summary: `Record #${d.applicationId}: ${word.toLowerCase()}`, changes: [{ label: `#${d.applicationId}, ${d.name}`, before: 'No outcome', after: word }, { label: 'Follow-up', before: 'None', after: `${next.title}, ${shortDay(next.due)}` }], text: `I’ve prepared the outcome and its follow-up. It’s recorded in DI; update the loan system as usual.${ends ? ' The application leaves your stuck list.' : ''}`, done: `Recorded “${word.toLowerCase()}” on #${d.applicationId} and set the follow-up for ${shortDay(next.due)}.`, risk: 'low', apply: { record: { applicationId: d.applicationId, outcome: a.outcome, lenderType: a.lender_type ?? null, note: null }, next } } };
        },
        apply: async (p: { record: { applicationId: number; outcome: StuckOutcome; lenderType: string | null; note: string | null }; next: { owner: { userId: string; name: string }; title: string; notes: string; due: string } }, meta, ctx) => {
          await deps.stuck.record(p.record, { approvalId: meta.approvalId, actor: ctx.user.name });
          await applyTask(p.next, meta, ctx);
        },
      },
      {
        name: 'stk_results',
        description: 'Of the loans approved in the last 120 days, how many were funded and how many took more than ten days or never did, by category; and why others were lost.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          if (!(await deps.stuck.loaded())) return { text: 'Outcomes aren’t loaded for this institution yet.' };
          const who = whoOf(ctx);
          const r = await deps.stuck.pullThrough({ branches: who.branches });
          if (!r.categories.length) return { text: 'No approved applications in the last 120 days.' };
          // A column of nothing but zeros says no more than the sentence above it.
          const late = r.categories.some((c) => c.late > 0);
          const table = moduleTable(spec, `Approved applications, last ${r.days} days`, ctx.runId, 'stuck.pull_through', [{ field: 'category', headerName: 'Loan type', type: 'text' }, { field: 'funded', headerName: 'Funded of approved', type: 'text' }, ...(late ? [{ field: 'late', headerName: 'Funded late', type: 'count' as const }] : []), { field: 'open', headerName: 'Not funded', type: 'count' }], r.categories.map((c) => ({ category: c.category.replace(' Card', ' card'), funded: `${c.funded} of ${c.approved}`, ...(late ? { late: c.late } : {}), open: c.approved - c.funded })), r.asOf);
          const waiting = r.unfunded.length ? moduleTable(spec, 'Approved, not funded yet', ctx.runId, 'stuck.unfunded', [{ field: 'name', headerName: 'Applicant', type: 'text' }, { field: 'loan', headerName: 'Loan', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'where', headerName: 'Where it stands', type: 'text' }], r.unfunded.map((u) => ({ name: u.name, loan: `${u.product} · #${u.applicationId}`, amount: u.amount, where: u.scheduled ? `Closing ${shortDay(u.scheduled)}` : `Approved ${shortDay(u.decided)}, no closing date` })), r.asOf) : null;
          return {
            text: pullThroughSentence(r, who.branches ? `at ${who.branches.join(' and ')}` : 'across all branches'),
            blocks: [...(waiting ? [bare(withRowActions(waiting, r.unfunded.map((u) => ({ link: askLink(`Show the evidence for application #${u.applicationId}`), actions: [{ label: 'See what happened', link: askLink(`Show the evidence for application #${u.applicationId}`) }] }))))] : []), bare(table)],
            suggestions: ['Which applications are stuck, and why?'],
          };
        },
      },
    ],
  };
  return spec;
}
