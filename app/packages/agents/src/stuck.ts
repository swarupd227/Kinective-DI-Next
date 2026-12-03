// Stuck applications (Scenario 2): the loan officer's queue of applications that need them, why each
// is stuck with the evidence, the counteroffers that fit policy, and what to do about it. Underwriters
// make credit decisions: DI only works out what fits and hands it to them. DI never contacts a member:
// scripts, messages and notices are drafted into staff tasks for a person to send. Nothing is written
// to the loan system.
import { z } from 'zod';
import type { Block, ListBlock } from '@dinext/block-schemas';
import { COUNTER_NOTICE_DAYS, CoreError, DRAFT_NOTICE_FROM, OUTCOMES, monthlyPayment, shortDay, type CounterOption, type Payroll, type PullThrough, type StuckApp, type StuckDetail, type StuckOutcome, type StuckReason, type StuckService, type StuckWho, type TaskService, type CalendarStore } from '@dinext/di-core';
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
const PAYROLL = new RegExp(String.raw`\bsend (?:the |their )?payroll (?:proof|deposits) for ${APP}[^.?!]{0,20}underwrit`, 'i');
const OFFER_CALL = new RegExp(String.raw`\bdraft (?:the )?offer call (?:script )?for option ([ab]) for ${APP}`, 'i');
const NOT_REACHED = /\brecord that we couldn['’]t reach [^(]{0,60}\(application #(\d{1,7})\)/i;
const RECORD = new RegExp(String.raw`\brecord (?:that )?${APP}[^.?!]{0,10}(documents? received|condition cleared|counter ?offer (?:accepted|made)|member not reached|not reached|financed elsewhere|withdrawn|closed as incomplete|incomplete)(?: (?:with|at|by) (a dealer|the dealer|another lender|a bank))?`, 'i');
const RESULTS = /\bpull.?through\b|\bwhy (?:are|were|do) (?:we |our )?(?:approved )?loans? (?:being )?(?:lost|lose)\b|\bwhy (?:are|did) we los(?:e|ing) (?:approved )?loans\b/i;
export const STUCK_REQUEST = new RegExp([QUEUE, DETAIL, OPTIONS, SEND, PAYROLL, OFFER_CALL, DRAFT, BOOK, NOT_REACHED, RECORD, RESULTS].map((r) => r.source).join('|'), 'i');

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
  offered: { label: 'Offer out', tone: 'neutral' },
  moving: { label: 'Moving', tone: 'neutral' },
};
/** What the queue card says about each kind, in the order they're worked. */
const KINDS: [StuckReason, string, string][] = [
  ['shopping', 'may go to a dealer today', 'may go to a dealer today'],
  ['structure', 'needs a different offer', 'need a different offer'],
  ['identity', 'has an identity check to fix', 'have an identity check to fix'],
  ['unfunded', 'was approved but never funded', 'were approved but never funded'],
  ['offered', 'is waiting on an answer to a counteroffer', 'are waiting on an answer to a counteroffer'],
  ['moving', 'is on the way to closing', 'are on the way to closing'],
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
  const follow = { label: 'Create a follow-up', ask: `Create a follow-up task for application #${id}` };
  if (a.reason === 'offered') return [{ label: 'Record accepted', ask: `Record application #${id}: counteroffer accepted` }, script];
  if (a.reason === 'moving') return [{ label: 'Book closing', ask: `Book a closing appointment for application #${id}` }, follow];
  return [follow, ...(a.notice && a.notice.day >= DRAFT_NOTICE_FROM ? [legal] : [])];
}

const letter = (o: Pick<CounterOption, 'key'>) => (o.key === 'smaller' ? 'A' : 'B');
const lower = (s: string) => s.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
/** "6 deposits from Coastal Energy Co, Aug 1 to Oct 15, $2,897 each time, about twice a month". */
export function payrollLine(p: Payroll) {
  const often = p.every === null ? '' : p.every <= 10 ? 'about weekly' : p.every <= 17 ? 'about twice a month' : p.every >= 25 && p.every <= 35 ? 'about monthly' : `about every ${p.every} days`;
  const amounts = Math.round(p.low) === Math.round(p.high) ? `${usd(p.each)} each time` : `${usd(p.low)} to ${usd(p.high)}`;
  return [`${one(p.count, 'deposit', 'deposits')} from ${p.from}`, p.count > 1 ? `${shortDay(p.first)} to ${shortDay(p.last)}` : shortDay(p.last), amounts, often].filter(Boolean).join(', ');
}
/** Payroll can go to underwriting while proof of income is what's missing and policy hasn't ruled it out. */
const payrollCanHelp = (a: StuckDetail) => Boolean(!a.closed && a.payroll && a.openCondition && /pay ?stubs?|income/i.test(a.openCondition) && a.policy?.payrollProvesIncome !== 'no' && a.reason !== 'moving');
const noticeDue = (a: Pick<StuckApp, 'notice'>) => (a.notice && a.notice.day >= DRAFT_NOTICE_FROM ? a.notice : null);

type Step = { title: string; subtitle: string; actions: Action[] };
/** Everything to do about one application, as buttons: reach them, hand underwriting what it needs, and record what happened. */
export function steps(a: StuckDetail): Step[] {
  if (a.closed) return [];
  const id = a.applicationId;
  const script = { label: 'Draft the call script', ask: `Draft the call script for application #${id}` };
  const book = { label: 'Book closing', ask: `Book a closing appointment for application #${id}` };
  const message = { label: a.reason === 'identity' ? 'Draft address message' : 'Draft upload message', ask: `Draft the message for application #${id}` };
  const follow = { label: 'Create a follow-up', ask: `Create a follow-up task for application #${id}` };
  const record = (label: string, said: string) => ({ label, ask: `Record application #${id}: ${said}` });
  const unreached = { label: 'Not reached', ask: `Record that we couldn’t reach ${first(a.name)} (application #${id})` };
  const reach: Record<StuckReason, Action[]> = { shopping: [script, message, book], structure: [script], identity: [message, script], unfunded: [script], offered: [script], moving: [book], waiting: [script, a.openCondition ? message : follow] };
  const out: Step[] = [{ title: a.reason === 'moving' ? 'Get it to closing' : 'Reach them', subtitle: a.reason === 'moving' ? 'The appointment waits for your approval.' : 'DI writes the words; you say or send them.', actions: reach[a.reason] }];
  if (payrollCanHelp(a)) out.push({ title: 'Pay as proof of income', subtitle: `${payrollLine(a.payroll!)}. Underwriting decides whether it counts.`, actions: [{ label: 'Send to underwriting', ask: `Send the payroll proof for application #${id} to underwriting` }] });
  const fits = a.options?.filter((o) => o.key !== 'asked' && o.fits) ?? [];
  if (fits.length) out.push({ title: 'Once underwriting approves', subtitle: 'A call script with the new payment, and any saving, in plain numbers.', actions: fits.map((o) => ({ label: `Offer call: option ${letter(o)}`, ask: `Draft the offer call for option ${letter(o)} for application #${id}` })) });
  const due = noticeDue(a);
  if (due) out.push({ title: `Notice of what’s missing: day ${due.day} of 30`, subtitle: `Due ${shortDay(due.due)}. The draft is below; saving it makes it your task for compliance review.`, actions: [{ label: 'Save for compliance review', ask: `Draft the notice for application #${id}` }] });
  const open: Record<StuckReason, Action[]> = {
    shopping: [record('Documents received', 'documents received'), unreached],
    structure: [record('Counteroffer made', 'counteroffer made'), record('Counter accepted', 'counteroffer accepted'), unreached],
    identity: [record('Condition cleared', 'condition cleared'), unreached],
    unfunded: [unreached],
    offered: [record('Counter accepted', 'counteroffer accepted'), unreached],
    moving: [],
    waiting: [record('Documents received', 'documents received'), unreached],
  };
  if (open[a.reason].length) out.push({ title: 'Record: still open', subtitle: 'Approve the card and DI sets the follow-up. Update the loan system as usual.', actions: open[a.reason] });
  const elsewhere = [...(a.category === 'Auto' ? [record('Financed at a dealer', 'financed elsewhere with a dealer')] : []), record('Another lender', 'financed elsewhere with another lender')];
  out.push({ title: 'Record: financed elsewhere', subtitle: 'It leaves your stuck list once you approve.', actions: elsewhere });
  // A withdrawal and an application closed as incomplete take different letters.
  const ended = [record('Withdrawn', 'withdrawn'), ...(a.notice ? [record('Closed as incomplete', 'closed as incomplete')] : [])];
  out.push({ title: a.notice ? 'Record: withdrawn or incomplete' : 'Record: withdrawn', subtitle: 'DI drafts the letter for compliance review. It leaves your stuck list once you approve.', actions: ended });
  return out;
}

function stepList(a: StuckDetail, runId: string, lead: boolean): ListBlock | null {
  const found: Step[] = lead ? (a.closed ? [] : [{ title: `With ${a.owner}`, subtitle: 'Ask for an update; the follow-up waits for your approval.', actions: leadActions(a).slice(0, 1) }]) : steps(a);
  if (!found.length) return null;
  return {
    id: newBlockId('stk'),
    type: 'list',
    version: '1.0.0',
    title: 'What to do',
    provenance: { agent: STUCK_AGENT, runId, operations: ['stuck.steps'], sources: [] },
    freshness: { kind: 'none' },
    data: { layout: 'list', items: found.map((s, i) => ({ id: `step${a.applicationId}_${i}`, title: s.title, subtitle: s.subtitle.slice(0, 240), actions: s.actions.map((x) => ({ label: x.label, link: askLink(x.ask) })) })) },
  };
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
  const pay = payrollCanHelp(a) ? (a.policy?.payrollProvesIncome === 'yes' ? ' Payroll deposits here can stand in for the stubs: send them to underwriting.' : ' Payroll deposits here could stand in for the stubs; underwriting decides (credit policy hasn’t confirmed that).') : '';
  const terms = a.rate && a.term ? ` The approved terms, to compare with any other offer: ${a.rate}% for ${a.term} months, about ${usd(monthlyPayment(a.amount, a.rate, a.term))} a month.` : '';
  if (a.reason === 'shopping') return `Call before noon.${terms}${pay}`;
  if (a.reason === 'offered') return `Ask what they decided, and record it.${a.counter ? ` The 90-day notice date is ${shortDay(a.counter.due)}.` : ''}`;
  if (a.reason === 'moving') return 'See it through to funding: book the closing, and update the loan system as usual.';
  if (a.reason === 'structure') return `Look at the options and send one to underwriting before it is declined. The underwriter decides.${a.policy ? ` The options are worked at a ${a.policy.rate}% rate.` : ''}`;
  if (a.reason === 'identity') return `Ask them to confirm the new address in the app, or to bring photo ID and proof of address. It isn’t a decline.${a.notice ? ` Day ${a.notice.day} of 30${a.notice.day >= DRAFT_NOTICE_FROM ? '' : `: the notice of what’s missing is due ${shortDay(a.notice.due)}`}.` : ''}`;
  if (a.reason === 'unfunded') return 'Make a short, no-pressure call to ask what happened, and record the reason. If a dealer financed it, review the rate in 60 days.';
  return a.hold ? a.hold.nextStep : 'Ask its owner where it stands.';
}

/** Wording a staff member can use. It never mentions what DI inferred (a dealer, an inquiry, a payment). */
export function draft(kind: 'script' | 'message' | 'notice' | 'withdrawal' | 'closing', a: StuckDetail, officer: string, institution: string) {
  const who = first(a.name);
  const loan = product(a.product);
  const payment = a.rate && a.term ? ` The approved rate is ${a.rate}% for ${a.term} months, about ${usd(monthlyPayment(a.amount, a.rate, a.term))} a month.` : '';
  if (kind === 'withdrawal') return `Withdrawal of application (draft for compliance review, not sent)\n\nDate: [add when sent]\n\nDear ${a.name},\n\nOur records show your application of ${shortDay(a.applied)} for a ${usd(a.amount)} ${loan} as withdrawn. If that isn’t right, or you’d like to apply again, please contact us.\n\n${institution}`;
  const needed = a.hold ? a.hold.label.replace(/ (?:hasn’t|isn’t) .*$| is outstanding$/, '').toLowerCase() : 'the information listed in our earlier request';
  // A closing letter says what never arrived; it asks for nothing on a file that is closed.
  if (kind === 'closing') return `Closing of incomplete application (draft for compliance review, not sent)\n\nDate: [add when sent]\n\nDear ${a.name},\n\nWe’ve closed your application of ${shortDay(a.applied)} for a ${usd(a.amount)} ${loan} because we didn’t receive ${a.reason === 'identity' ? 'confirmation of your current address' : needed}. You’re welcome to apply again.\n\n${institution}`;
  if (kind === 'notice') {
    const them = / and |s$/.test(needed) ? 'them' : 'it';
    const ask = a.reason === 'identity'
      ? 'To continue we need to confirm your current address.\n\nPlease confirm it in our app, or send proof of it with a photo ID, within 14 days of the date of this notice. If we don’t hear from you, we can’t consider your application further.'
      : `To continue we need ${needed}.\n\nPlease send ${them} within 14 days of the date of this notice. If we don’t receive ${them}, we can’t consider your application further.`;
    return `Notice of incomplete application (draft for compliance review, not sent)\n\nDate: [add when sent]\n\nDear ${a.name},\n\nWe received your application for a ${usd(a.amount)} ${loan} on ${shortDay(a.applied)}. ${ask}\n\n${institution}`;
  }
  if (kind === 'message') {
    const sign = `${officer}, ${a.branch}`;
    if (a.reason === 'identity') return `Hi ${who}, to finish your ${loan} application we need to confirm your address. Please confirm it in the app, or bring a photo ID and a recent bill showing it. This isn’t a decision on your application. ${sign}`;
    if (!a.openCondition) return `Hi ${who}, there’s one step left on your ${loan} application. Can you finish it in the app, or tell me a good time to come in? ${sign}`;
    const them = / and |s$/.test(a.openCondition) ? 'them' : 'it';
    return `Hi ${who}, your ${loan} application needs one more thing: ${lower(a.openCondition)}. Upload ${them} with this secure link: [add the link before sending]. Or bring ${them} to ${a.branch}. This isn’t a decision on your application. ${sign}`;
  }
  if (a.reason === 'shopping') return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}. Your ${loan} is conditionally approved and I’d like to get it finished today. Can you come in, or send your pay stubs in the app?${payment ? payment : ''} If another way of confirming your income would help, I’ll check what we can accept.”`;
  if (a.reason === 'structure') return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}. I’m looking at your ${loan} application and may have an option that suits you better. Is now a good time to talk through your other payments?”`;
  if (a.reason === 'unfunded') return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}, following up on your ${loan} approval. Did you get everything sorted? If anything held you up, or you financed elsewhere, I’d like to hear it, with no pressure.”`;
  return `“Hi ${who}, it’s ${first(officer)} at ${a.branch}. I’m calling about your ${loan} application: is there anything holding it up that I can help with?”`;
}

/** What to say once underwriting has approved another way to lend: the payment and any saving, in plain numbers. */
export function offerCall(a: Pick<StuckDetail, 'name' | 'branch' | 'amount' | 'policy'>, o: CounterOption, officer: string) {
  const terms = `${usd(o.amount)} over ${o.months} months at an interest rate of ${a.policy!.rate}%, about ${usd(o.payment)} a month`;
  const open = `“Hi ${first(a.name)}, it’s ${first(officer)} at ${a.branch}.`;
  if (!o.paysOff) return `${open} We can lend ${usd(o.amount)} instead of ${usd(a.amount)}: ${terms}. Your other payments stay as they are. Would you like to go ahead?”`;
  const change = `${usd(Math.abs(o.monthlyChange))} ${o.monthlyChange >= 0 ? 'more' : 'less'}`;
  const saving = o.saves && o.saves > 0 ? ` and about ${usd(Math.round(o.saves / 10) * 10)} less interest on that balance in the first year` : '';
  return `${open} We can do your loan another way: ${terms}. That’s the ${usd(a.amount)} you asked for, plus ${usd(o.paysOff.balance)} to pay off your ${o.paysOff.creditor} balance, now at ${o.paysOff.apr}%. Altogether you’d pay about ${change} each month than today${saving}. Would you like to go ahead?”`;
}

const OUTCOME_WORDS: Record<StuckOutcome, string> = { documents_received: 'Documents received', counter_offered: 'Counteroffer made', counter_accepted: 'Counteroffer accepted', not_reached: 'Member not reached', financed_elsewhere: 'Financed elsewhere', withdrawn: 'Withdrawn', incomplete: 'Closed as incomplete' };

const listed = (all: string[]) => (all.length < 2 ? (all[0] ?? '') : `${all.slice(0, -1).join(', ')}${all.length > 2 ? ',' : ''} and ${all.at(-1)}`);
const NAMED = 3;
const rate = (funded: number, approved: number) => `${approved ? ((funded / approved) * 100).toFixed(1).replace(/\.0$/, '') : 0}%`;
const KIND: [RegExp, RegExp][] = [[/\bmortgages?\b/i, /mortgage/i], [/\bauto\b|\bcar loans?\b|\bvehicle\b/i, /auto/i], [/\bheloc\b|\bhome equity\b/i, /heloc|home equity/i], [/\bcredit cards?\b/i, /card/i], [/\bpersonal\b/i, /personal/i]];

/** How approvals became loans: what is still due to close kept apart from what was lost. */
export function pullThroughSentence(all: PullThrough, where: string, category?: string) {
  // Asked about one kind of loan, the answer is that kind's rate; and the tables show that kind only.
  const mine = (x: { category: string }) => !category || x.category === category;
  const r = { ...all, categories: all.categories.filter(mine), unfunded: all.unfunded.filter(mine), lost: all.lost.filter(mine) };
  const total = r.categories.reduce((s, c) => ({ approved: s.approved + c.approved, funded: s.funded + c.funded, late: s.late + c.late }), { approved: 0, funded: 0, late: 0 });
  const open = r.unfunded.slice(0, NAMED).map((u) => `${u.name} (${usd(u.amount)} ${product(u.product)}, ${u.scheduled ? `closing ${shortDay(u.scheduled)}` : `no closing date since approval on ${shortDay(u.decided)}`})`);
  if (r.unfunded.length > NAMED) open.push(`${r.unfunded.length - NAMED} more`);
  const how = (l: PullThrough['lost'][number]) => (l.outcome === 'financed_elsewhere' ? `financed elsewhere${l.lenderType ? ` (${l.lenderType === 'Dealer' ? 'a dealer' : 'another lender'})` : ''}` : l.outcome === 'not_reached' ? 'not reached' : l.outcome === 'incomplete' ? 'closed as incomplete' : 'withdrew, reason not given');
  // Several lost the same way are said once, then named.
  const elsewhere = r.lost.length > 1 && r.lost.length <= NAMED && r.lost.every((l) => l.outcome === 'financed_elsewhere' && l.lenderType !== 'Dealer');
  const lost = elsewhere
    ? [listed(r.lost.map((l) => l.name))]
    : r.lost.length <= NAMED
    ? r.lost.map((l) => (l.outcome === 'not_reached' ? `we couldn’t reach ${l.name}` : `${l.name} ${how(l)}`))
    : [...new Set(r.lost.map(how))].map((h) => `${r.lost.filter((l) => how(l) === h).length} ${h}`);
  return [
    `**${category ? `${category.replace(' Card', ' card')} pull-through` : 'Pull-through'} is ${rate(total.funded, total.approved)}** ${where}: ${total.funded.toLocaleString('en-US')} of ${total.approved.toLocaleString('en-US')} approved applications funded in the last ${r.days} days, ${total.late ? `${total.late} of them more than 10 days after approval` : 'all within 10 days of approval'}.`,
    // These were all approved over 10 days ago, so they are late too, only not funded.
    r.unfunded.length ? `**${r.unfunded.length} approved more than 10 days ago ${r.unfunded.length === 1 ? 'is' : 'are'} still not funded**: ${listed(open)}.` : '',
    elsewhere ? `${r.lost.length} were lost, ${r.lost.length === 2 ? 'both' : 'all'} to other lenders: ${lost[0]}.` : r.lost.length ? `${one(r.lost.length, 'application was', 'applications were')} lost in the same period: ${lost.join('; ')}.` : '',
  ].filter(Boolean).join(' ');
}

/** The follow-up each outcome leaves behind, so nothing is lost through silence. */
export function followUp(outcome: StuckOutcome, a: Pick<StuckDetail, 'applicationId' | 'name' | 'notice'>, me: { userId: string; name: string }, today: string) {
  const id = a.applicationId;
  if (outcome === 'documents_received') return { owner: me, due: today, title: `Move #${id} (${a.name}) to closing and book funding`, notes: 'Documents received. Clear the condition in the loan system and book the funding appointment.' };
  if (outcome === 'counter_offered') return { owner: me, due: addDays(today, 7), title: `Hear back on the counteroffer, #${id} (${a.name})`, notes: `Counteroffer made ${shortDay(today)}. If it isn’t accepted by ${shortDay(addDays(today, COUNTER_NOTICE_DAYS))} (90 days), confirm with compliance whether a notice of action taken is due.` };
  if (outcome === 'counter_accepted') return { owner: UNDERWRITING, due: today, title: `Update #${id} (${a.name}) to the accepted counteroffer`, notes: `${a.name} accepted the counteroffer. Update the application in the loan system.` };
  if (outcome === 'not_reached') return { owner: me, due: addDays(today, 2), title: `Try ${a.name} again about #${id}`, notes: 'Not reached. Call once more and send a secure message.' };
  if (outcome === 'financed_elsewhere') return { owner: me, due: addDays(today, 60), title: `Review ${a.name}’s rate for a refinance`, notes: `#${id} was financed elsewhere. Dealer rates are often higher than ours: check theirs and offer a refinance if it saves them money.` };
  // Never later than the notice date, in case the notice of what's missing hasn't gone.
  if (outcome === 'incomplete') return { owner: me, due: a.notice && a.notice.due < addDays(today, 5) ? a.notice.due : addDays(today, 5), title: `Review the closing letter for #${id} (${a.name})`, notes: 'Closed as incomplete. Compliance confirms the notice of what’s missing went first.' };
  return { owner: me, due: addDays(today, 5), title: `Review the withdrawal letter for #${id} (${a.name})`, notes: 'Withdrawn. Compliance confirms whether any notice is needed.' };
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
    const table = moduleTable(spec, `Options for ${a.name}, #${a.applicationId}`, runId, 'stuck.counteroffer', [{ field: 'option', headerName: 'Option', type: 'text' }, { field: 'payment', headerName: 'A month (vs today)', type: 'text' }, { field: 'dti', headerName: `DTI (max ${a.policy!.maxDti}%)`, type: 'text' }, { field: 'interest', headerName: 'Interest over term', type: 'text' }], a.options!.map((o) => ({ option: `${o.paysOff ? `${o.label.replace(/, paying off the .*$/, '')}, replaces the ${usd(o.paysOff.payment)} card payment` : o.label}, over ${o.months} months`, payment: `${usd(o.payment)} (${change(o.monthlyChange)})`, dti: `${o.dti}%, ${o.fits ? 'fits' : 'over'}`, interest: o.saves && o.saves > 0 ? `${usd(o.interest)}; avoids about ${usd(Math.round(o.saves / 10) * 10)} of card interest in year 1` : usd(o.interest) })), a.asOf);
    return bare(withRowActions(table, a.options!.map((o) => (o.key !== 'asked' && o.fits ? { actions: [{ label: 'Send to underwriting', link: askLink(`Send option ${o.key === 'smaller' ? 'A' : 'B'} for application #${a.applicationId} to underwriting`) }] } : undefined))));
  };
  /** One option in a sentence, for the suggestion handed to underwriting. */
  const told = (o: CounterOption) => `**${o.label}**: ${usd(o.payment)} a month (${change(o.monthlyChange)}) over ${o.months} months, debt-to-income ${o.dti}%, about ${usd(o.interest)} in interest over the term.`;
  /** What fits, leading with the option that leaves the most room, with what it costs over its term. */
  const said = (all: CounterOption[]) => {
    const fits = all.filter((o) => o.key !== 'asked' && o.fits).sort((a, b) => a.dti - b.dti);
    const [best, next] = fits;
    if (!best) return 'Neither a smaller loan nor paying off a card brings it within policy.';
    const line = (o: CounterOption) => `${usd(o.payment)} a month (${change(o.monthlyChange)}) over ${o.months} months, ${o.dti}%, about ${usd(o.interest)} in interest over the term`;
    return `**Option ${letter(best)} leaves the most room under the limit**: ${line(best)}${best.saves ? `, and about ${usd(best.saves)} a year less card interest at first` : ''}.${next ? ` Option ${letter(next)} also fits: ${line(next)}${next.saves ? '' : ', leaving the card as it is'}.` : ''}`;
  };
  const task = (p: { owner: { userId: string; name: string }; title: string; notes: string; due: string | null }, summary: string, changes: { label: string; before: string; after: string }[], text: string, done: string, risk: 'low' | 'medium' = 'low') => ({ change: { summary, changes, text, done, risk, apply: p } });
  const applyTask = async (p: { owner: { userId: string; name: string }; title: string; notes: string; due: string | null }, meta: { approvalId: string }, ctx: ModuleContext) => deps.tasks.create({ ...p, notes: p.notes.slice(0, 500) }, { approvalId: meta.approvalId, actor: ctx.user.name, on: deps.today() });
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
- stk_send_payroll (application_id): hand underwriting the payroll deposits as possible proof of income. Returns approval_required.
- stk_draft (application_id, kind call_script, message, notice, or offer_call with option A or B): wording for staff to use, saved as a task. Returns approval_required.
- stk_book (application_id): book a closing appointment. Returns approval_required.
- stk_outcome (application_id, outcome, lender_type): record what happened. Returns approval_required.
- stk_results: how many approved loans were funded, and why others were lost.
Reasons are likely, not certain: never tell the user to quote them to a member.`,
    plan: (t) => {
      let m = SEND.exec(t);
      if (m) return { tool: 'stk_send_counter', args: { application_id: Number(m[2]), option: m[1]!.toUpperCase() } };
      m = PAYROLL.exec(t);
      if (m) return { tool: 'stk_send_payroll', args: { application_id: Number(m[1]) } };
      m = OFFER_CALL.exec(t);
      if (m) return { tool: 'stk_draft', args: { application_id: Number(m[2]), kind: 'offer_call', option: m[1]!.toUpperCase() } };
      m = DRAFT.exec(t);
      if (m) return { tool: 'stk_draft', args: { application_id: Number(m[2]), kind: /script/i.test(m[1]!) ? 'call_script' : m[1]!.toLowerCase() } };
      m = BOOK.exec(t);
      if (m) return { tool: 'stk_book', args: { application_id: Number(m[1]) } };
      m = NOT_REACHED.exec(t);
      if (m) return { tool: 'stk_outcome', args: { application_id: Number(m[1]), outcome: 'not_reached' } };
      m = RECORD.exec(t);
      if (m) {
        const said_ = m[2]!.toLowerCase();
        const outcome = /document|condition/.test(said_) ? 'documents_received' : /counter.*made/.test(said_) ? 'counter_offered' : /counter/.test(said_) ? 'counter_accepted' : /reach/.test(said_) ? 'not_reached' : /elsewhere/.test(said_) ? 'financed_elsewhere' : /incomplete/.test(said_) ? 'incomplete' : 'withdrawn';
        return { tool: 'stk_outcome', args: { application_id: Number(m[1]), outcome, ...(m[3] ? { lender_type: /dealer/i.test(m[3]) ? 'Dealer' : 'Another lender' } : {}) } };
      }
      m = OPTIONS.exec(t);
      if (m) return { tool: 'stk_counteroffer', args: { application_id: Number(m[1]) } };
      m = DETAIL.exec(t);
      if (m) return { tool: 'stk_application', args: { application_id: Number(m[1] ?? m[2]) } };
      if (RESULTS.test(t)) {
        const kind = KIND.find(([said_]) => said_.test(t));
        return { tool: 'stk_results', args: kind ? { loan_type: kind[1].source } : {} };
      }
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
          const lead = others(d, ctx);
          const todo = stepList(d, ctx.runId, lead);
          // From day 21 the notice is drafted without being asked; saving or sending it stays with people.
          const notice: Block | null = noticeDue(d) && !lead && !d.closed ? { id: newBlockId('stk'), type: 'text', version: '1.0.0', title: 'Draft notice of what’s missing', provenance: { agent: STUCK_AGENT, runId: ctx.runId, operations: ['stuck.draft'], sources: [] }, freshness: { kind: 'none' }, data: { markdown: draft('notice', d, ctx.user.name, deps.institution) } } : null;
          return {
            text: `**${title(d)}** (${d.status.toLowerCase()}). ${d.why}\n\n**Risk:** ${d.risk}\n\n**Next${lead ? ` for ${first(d.owner)}` : ''}:** ${d.closed ? 'It’s closed in DI; its follow-up is in your tasks.' : advice(d)}${last ? ` Last recorded: ${OUTCOME_WORDS[last.outcome].toLowerCase()} by ${last.by} on ${shortDay(last.on)}.` : ''}\n\nThese reasons are likely, not certain: don’t quote them to the member.`,
            blocks: [...(d.options ? [optionsTable(d, ctx.runId)] : []), ...(todo ? [todo] : []), ...(notice ? [notice] : []), bare(evidence)],
            suggestions: ['Which applications are stuck, and why?', 'Show our pull-through and why loans were lost'],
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
          return task({ owner: UNDERWRITING, title: `Counteroffer to review: #${d.applicationId} ${d.name}, option ${a.option}`, notes, due: deps.today() }, `Send option ${a.option} for #${d.applicationId} to underwriting`, [{ label: `#${d.applicationId}, ${d.name}`, before: `As asked: ${usd(asked.amount)}, ${asked.dti}%`, after: `Suggested: ${usd(o.amount)}, ${o.dti}%` }], `I’ve prepared the suggestion for the **underwriting team**: ${told(o)} Nothing changes on the application unless an underwriter decides to.`, `Sent option ${a.option} for #${d.applicationId} to underwriting. It’s in the tasks you’ve given others. Once they approve it, the offer call is on the application.`, 'medium');
        },
        apply: applyTask,
      },
      {
        name: 'stk_send_payroll',
        description: 'Prepare handing underwriting the payroll deposits on file as possible proof of income, instead of the pay stubs still missing. Underwriting decides whether they count. Returns approval_required.',
        input: z.object({ application_id: idArg }).strict(),
        run: async (a: { application_id: number }, ctx) => {
          const d = await need(a.application_id, ctx);
          if (d.policy?.payrollProvesIncome === 'no') throw new CoreError('INVALID', 'Credit policy doesn’t accept payroll deposits as proof of income.');
          if (!payrollCanHelp(d)) throw new CoreError('INVALID', d.payroll ? `Application #${d.applicationId} isn’t waiting on proof of income.` : `There are no payroll deposits on file for application #${d.applicationId}.`);
          const p = d.payroll!;
          const line = payrollLine(p);
          const unconfirmed = d.policy?.payrollProvesIncome === 'yes' ? '' : ' Credit policy hasn’t confirmed payroll can prove income.';
          const notes = `From ${ctx.user.name}. ${d.name}, #${d.applicationId}, ${usd(d.amount)} ${product(d.product)}. Still missing: ${lower(d.openCondition!)}. Direct deposit: ${line}. Take-home pay, not gross.${unconfirmed} Underwriting decides whether it clears the condition.`;
          const out = task({ owner: UNDERWRITING, title: `Payroll as proof of income: #${d.applicationId} ${d.name}`, notes, due: deps.today() }, `Send payroll for #${d.applicationId} to underwriting`, [{ label: 'Task for the underwriting team', before: 'None', after: `Payroll as proof of income: #${d.applicationId} ${d.name} · due ${shortDay(deps.today())} · history below` }], `I’ve prepared the payroll history shown below for the **underwriting team**: ${line}. It’s take-home pay, not gross, and DI holds deposits from ${shortDay(p.first)} only.${unconfirmed} They decide whether it clears the condition.`, `Sent the payroll history for #${d.applicationId} to underwriting. It’s in the tasks you’ve given others.`, 'medium');
          const history = moduleTable(spec, `Payroll deposits from ${p.from}`, ctx.runId, 'stuck.payroll', [{ field: 'date', headerName: 'Date', type: 'text' }, { field: 'amount', headerName: 'Take-home amount', type: 'currency' }], p.deposits.map((x) => ({ date: shortDay(x.date), amount: x.amount })), d.asOf);
          return { change: { ...out.change, blocks: [bare(history)] } };
        },
        apply: applyTask,
      },
      {
        name: 'stk_draft',
        description: 'Prepare wording for staff to use about an application: a call script, a secure message, a Regulation B notice of incompleteness for compliance review, or the call that offers option A or B once underwriting approves it. Saved as a task; DI sends nothing. Returns approval_required.',
        input: z.object({ application_id: idArg, kind: z.enum(['call_script', 'message', 'notice', 'offer_call']), option: z.enum(['A', 'B']).optional() }).strict(),
        run: async (a: { application_id: number; kind: 'call_script' | 'message' | 'notice' | 'offer_call'; option?: 'A' | 'B' }, ctx) => {
          const d = await need(a.application_id, ctx);
          if (a.kind === 'notice' && !d.notice) throw new CoreError('INVALID', `Application #${d.applicationId} isn’t incomplete, so there’s no notice of incompleteness to draft.`);
          const textBlock = (title: string, markdown: string): Block => ({ id: newBlockId('stk'), type: 'text', version: '1.0.0', title, provenance: { agent: STUCK_AGENT, runId: ctx.runId, operations: ['stuck.draft'], sources: [] }, freshness: { kind: 'none' }, data: { markdown } });
          if (a.kind === 'offer_call') {
            const o = d.options?.find((x) => letter(x) === a.option && x.key !== 'asked');
            if (!o) throw new CoreError('INVALID', `Which option should the call offer? Application #${d.applicationId} has no option ${a.option ?? 'chosen'}.`);
            if (!o.fits) throw new CoreError('INVALID', `Option ${a.option} doesn’t fit policy: debt-to-income would be ${o.dti}%.`);
            const words = offerCall(d, o, ctx.user.name);
            const name = `Call ${d.name} with option ${a.option} for #${d.applicationId}, once approved`;
            const out = task({ owner: { userId: ctx.user.id, name: ctx.user.name }, title: name, notes: words, due: null }, `Task for you: offer call for #${d.applicationId}, option ${a.option}`, [{ label: `Task for ${ctx.user.name}`, before: 'None', after: `${name} · no due date until they approve · text below` }], `I’ve prepared a task with the offer call shown below. Use it **only once underwriting approves option ${a.option}**: DI doesn’t know their decision, and sends nothing.`, 'Saved the offer call as your task. Use it once underwriting approves.');
            return { change: { ...out.change, blocks: [textBlock('Draft offer call', words)] } };
          }
          const kind = a.kind === 'call_script' ? 'script' : a.kind;
          const words = draft(kind, d, ctx.user.name, deps.institution);
          const what = { script: 'Call', message: 'Send a secure message to', notice: 'Review the notice for' }[kind];
          const due = kind === 'notice' ? d.notice!.due : deps.today();
          const label = { script: 'call script', message: 'message', notice: 'incomplete-application notice' }[kind];
          const out = task({ owner: { userId: ctx.user.id, name: ctx.user.name }, title: `${what} ${d.name} about #${d.applicationId}`, notes: words, due }, `Task for you: ${lower(what)} ${d.name} about #${d.applicationId}`, [{ label: `Task for ${ctx.user.name}`, before: 'None', after: `${what} ${d.name} · due ${shortDay(due)} · text below` }], `I’ve prepared a task with the ${label} shown below.${kind === 'notice' ? ` It must go by ${shortDay(due)}, day 30, after compliance review; it gives ${first(d.name)} 14 days to reply.` : ''}${words.includes('[add the link') ? ' Add the secure upload link from digital banking before you send it.' : ''} DI sends nothing.`, `Saved the ${label} as your task, due ${shortDay(due)}.`);
          return { change: { ...out.change, blocks: [textBlock(`Draft ${label}`, words)] } };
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
        description: 'Prepare recording what happened on an application (documents received, counteroffer made or accepted, member not reached, financed elsewhere, withdrawn, closed as incomplete), with the follow-up it needs. Recorded in DI only. Returns approval_required.',
        input: z.object({ application_id: idArg, outcome: z.enum(OUTCOMES), lender_type: z.enum(['Dealer', 'Another lender']).optional() }).strict(),
        run: async (a: { application_id: number; outcome: StuckOutcome; lender_type?: string }, ctx) => {
          const d = await need(a.application_id, ctx);
          const next = followUp(a.outcome, d, { userId: ctx.user.id, name: ctx.user.name }, deps.today());
          const word = `${OUTCOME_WORDS[a.outcome]}${a.lender_type ? ` (${a.lender_type.toLowerCase()})` : ''}`;
          const ends = a.outcome === 'financed_elsewhere' || a.outcome === 'withdrawn' || a.outcome === 'incomplete';
          if (a.outcome === 'incomplete' && !d.notice) throw new CoreError('INVALID', `Application #${d.applicationId} isn’t incomplete, so it can’t be closed that way.`);
          // The letter each ending needs is drafted with the outcome, for compliance to review.
          const letterWords = a.outcome === 'withdrawn' ? draft('withdrawal', d, ctx.user.name, deps.institution) : a.outcome === 'incomplete' ? draft('closing', d, ctx.user.name, deps.institution) : null;
          if (letterWords) next.notes = letterWords;
          const extra = a.outcome === 'withdrawn' ? ' The draft letter is below and goes in your task: compliance confirms whether any notice is also needed.' : a.outcome === 'incomplete' ? ' The draft closing letter is below and goes in your task. Before it’s sent, compliance confirms the notice of what’s missing went first; if it didn’t, Regulation B may need a different notice.' : a.outcome === 'counter_offered' ? ` The 90-day clock starts today: if it isn’t accepted by ${shortDay(addDays(deps.today(), COUNTER_NOTICE_DAYS))}, compliance confirms whether a notice is due.` : '';
          const before = d.outcomes[0] ? OUTCOME_WORDS[d.outcomes[0].outcome] : 'No outcome';
          const change = { summary: `Record #${d.applicationId}: ${word.toLowerCase()}`, changes: [{ label: `#${d.applicationId}, ${d.name}`, before, after: word }, { label: 'Follow-up', before: 'None', after: `${next.title}, ${shortDay(next.due)}${letterWords ? ' · draft below' : ''}` }], text: `I’ve prepared the outcome and its follow-up. Once you approve, DI records it; update the loan system as usual.${extra}${ends ? ' It then leaves your stuck list.' : ''}`, done: `Recorded “${word.toLowerCase()}” on #${d.applicationId} and set the follow-up for ${shortDay(next.due)}.`, risk: 'low' as const, apply: { record: { applicationId: d.applicationId, outcome: a.outcome, lenderType: a.lender_type ?? null, note: null }, next } };
          const preview: Block[] = letterWords ? [{ id: newBlockId('stk'), type: 'text', version: '1.0.0', title: a.outcome === 'incomplete' ? 'Draft closing letter' : 'Draft withdrawal letter', provenance: { agent: STUCK_AGENT, runId: ctx.runId, operations: ['stuck.draft'], sources: [] }, freshness: { kind: 'none' }, data: { markdown: letterWords } }] : [];
          return { change: { ...change, blocks: preview } };
        },
        apply: async (p: { record: { applicationId: number; outcome: StuckOutcome; lenderType: string | null; note: string | null }; next: { owner: { userId: string; name: string }; title: string; notes: string; due: string } }, meta, ctx) => {
          await deps.stuck.record(p.record, { approvalId: meta.approvalId, actor: ctx.user.name });
          await applyTask(p.next, meta, ctx);
        },
      },
      {
        name: 'stk_results',
        description: 'Of the loans approved in the last 120 days, how many were funded and how many took more than ten days or never did, by category; and why others were lost.',
        input: z.object({ loan_type: z.string().max(40).optional().describe('Set when asked about one kind of loan, such as mortgage or auto.') }).strict(),
        run: async (a: { loan_type?: string }, ctx) => {
          if (!(await deps.stuck.loaded())) return { text: 'Outcomes aren’t loaded for this institution yet.' };
          const who = whoOf(ctx);
          const r = await deps.stuck.pullThrough({ branches: who.branches });
          if (!r.categories.length) return { text: 'No approved applications in the last 120 days.' };
          const wanted = a.loan_type ? new RegExp(KIND.find(([, k]) => k.source === a.loan_type || k.test(a.loan_type!))?.[1] ?? /(?!)/, 'i') : null;
          const kind = wanted ? r.categories.find((c) => wanted.test(c.category))?.category : undefined;
          // A column of nothing but zeros says no more than the sentence above it.
          const shown = r.categories.filter((c) => !kind || c.category === kind);
          const late = shown.some((c) => c.late > 0);
          const table = moduleTable(spec, `Approved applications, last ${r.days} days`, ctx.runId, 'stuck.pull_through', [{ field: 'category', headerName: 'Loan type', type: 'text' }, { field: 'funded', headerName: 'Funded of approved', type: 'text' }, ...(late ? [{ field: 'late', headerName: 'Funded late', type: 'count' as const }] : []), { field: 'open', headerName: 'Not funded', type: 'count' }], shown.map((c) => ({ category: c.category.replace(' Card', ' card'), funded: `${c.funded} of ${c.approved}`, ...(late ? { late: c.late } : {}), open: c.approved - c.funded })), r.asOf);
          // The list is of the loans the sentence is about.
          const left = r.unfunded.filter((u) => !kind || u.category === kind);
          const waiting = left.length ? moduleTable(spec, 'Approved, not funded yet', ctx.runId, 'stuck.unfunded', [{ field: 'name', headerName: 'Applicant', type: 'text' }, { field: 'loan', headerName: 'Loan', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'where', headerName: 'Where it stands', type: 'text' }], left.map((u) => ({ name: u.name, loan: product(u.product).replace(/^[a-z]/, (c) => c.toUpperCase()), amount: u.amount, where: u.scheduled ? `Closing ${shortDay(u.scheduled)}` : `Approved ${shortDay(u.decided)}, no closing date` })), r.asOf) : null;
          return {
            text: pullThroughSentence(r, who.branches ? `at ${who.branches.join(' and ')}` : 'across all branches', kind),
            blocks: [...(waiting ? [bare(withRowActions(waiting, left.map((u) => ({ link: askLink(`Show the evidence for application #${u.applicationId}`), actions: [{ label: 'See details', link: askLink(`Show the evidence for application #${u.applicationId}`) }] }))))] : []), bare(table)],
            suggestions: ['Which applications are stuck, and why?'],
          };
        },
      },
    ],
  };
  return spec;
}
