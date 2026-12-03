// Stuck applications (Scenario 2, Ana at Westport): why each is stuck from the records, the offers
// that fit policy, and every action ending in a staff task. DI decides no credit and contacts nobody.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blockSchema } from '@dinext/block-schemas';
import { ApprovalStore, CalendarStore, counterOptions, monthlyPayment, OperationsService, payrollOf, PipelineService, ReferralDeskService, ReferralService, StuckService, TaskService } from '@dinext/di-core';
import { createPool, tenantPool, warehouseAvailable, type Pool } from '@dinext/tenant-db';
import { draft, followUp, nextActions, STUCK_REQUEST, stuckModule, type StuckDeps } from '../src/index.ts';
import { stuckFollowUp, ToolGateway, type LapTaskPayload } from '../src/gateway.ts';
import { runInboxOffline } from '../src/inbox.ts';
import { ModuleGateway } from '../src/moduleAgent.ts';
import { tasksModule } from '../src/tasks.ts';
import { offerCall, payrollLine, pullThroughSentence, steps } from '../src/stuck.ts';

const spec = stuckModule({ today: () => '2026-10-26' } as StuckDeps);
const POLICY = { maxDti: 45, rate: 10.9, term: 36, consolidationTerm: 60, payrollProvesIncome: 'unconfirmed' };

describe('asking about stuck applications', () => {
  it('picks a tool for each request', () => {
    const cases: [string, string][] = [
      ['Which applications are stuck, and why?', 'stk_queue'],
      ['Why is application #2693 stuck?', 'stk_application'],
      ['Show the evidence for application #1769', 'stk_application'],
      ['Show the options for application #2693', 'stk_counteroffer'],
      ['Send option B for application #2693 to underwriting', 'stk_send_counter'],
      ['Draft the call script for application #1769', 'stk_draft'],
      ['Draft the notice for application #2531', 'stk_draft'],
      ['Book a closing appointment for application #1769', 'stk_book'],
      ['Record that application #78 financed elsewhere with a dealer', 'stk_outcome'],
      ['Record that we couldn’t reach Jamie (application #1769)', 'stk_outcome'],
      ['Show our pull-through and why loans were lost', 'stk_results'],
      ['Send the payroll proof for application #1769 to underwriting', 'stk_send_payroll'],
      ['Draft the offer call for option B for application #2693', 'stk_draft'],
      ['Record application #1769: documents received', 'stk_outcome'],
    ];
    for (const [text, tool] of cases) {
      expect(STUCK_REQUEST.test(text), text).toBe(true);
      expect((spec.plan(text, {} as never) as { tool: string }).tool, text).toBe(tool);
    }
    expect(spec.plan('Record that application #78 financed elsewhere with a dealer', {} as never)).toMatchObject({ args: { application_id: 78, outcome: 'financed_elsewhere', lender_type: 'Dealer' } });
  });

  it('leaves the other pipeline questions to the pipeline agent', () => {
    for (const text of ['Show my stalled applications', 'Create follow-up tasks for my stalled applications', 'Which of my apps have sat in underwriting more than five days?', 'What is our approval rate?']) expect(STUCK_REQUEST.test(text), text).toBe(false);
  });
});

describe('offers that fit policy', () => {
  it('works payments and debt-to-income from the rate and term', () => {
    expect(monthlyPayment(8000, 10.9, 36)).toBeCloseTo(261.9, 0);
    const [asked, smaller, consolidate] = counterOptions({ amount: 8000, income: 2200, debt: 772, policy: POLICY, cards: [{ creditor: 'Discover Card', balance: 6500, apr: 24, payment: 195 }] });
    expect(asked).toMatchObject({ dti: 47, fits: false, payment: 262 });
    // The largest amount in $500 steps that fits.
    expect(smaller).toMatchObject({ amount: 6500, fits: true });
    expect(smaller!.dti).toBeLessThanOrEqual(45);
    // Paying off the card raises the monthly payment by about $120, not lowers it, and fits.
    expect(consolidate).toMatchObject({ amount: 14_500, months: 60, fits: true });
    expect(consolidate!.monthlyChange).toBeGreaterThan(110);
    expect(consolidate!.monthlyChange).toBeLessThan(130);
    expect(consolidate!.saves).toBeGreaterThan(800);
  });
});

describe('wording and follow-ups', () => {
  const app = { applicationId: 1769, name: 'Jamie Russell', branch: 'Westport', product: 'Auto loan', amount: 18_800, applied: '2026-10-18', reason: 'shopping', rate: 7.49, term: 60, hold: { label: 'Proof of income hasn’t come in', nextStep: '' }, notice: { day: 7, due: '2026-11-17' } } as never;

  it('never tells the member what DI inferred', () => {
    for (const kind of ['script', 'message', 'notice'] as const) {
      const words = draft(kind, app, 'Ana Ruiz', 'Harborview Federal Credit Union');
      expect(words, kind).not.toMatch(/dealer|inquiry|Valley Motors|payment to/i);
    }
    // A letter with its own lines, ending on the sender, asking for a reply counted from its date.
    expect(draft('notice', app, 'Ana Ruiz', 'Harborview')).toMatch(/draft for compliance review, not sent[\s\S]*\n\nDear Jamie Russell,[\s\S]*within 14 days of the date of this notice[\s\S]*\n\nHarborview$/);
  });

  it('leaves a follow-up behind every outcome', () => {
    const me = { userId: 'user:6101', name: 'Ana Ruiz' };
    expect(followUp('financed_elsewhere', app, me, '2026-10-26').due).toBe('2026-12-25');
    expect(followUp('not_reached', app, me, '2026-10-26').due).toBe('2026-10-28');
    expect(followUp('incomplete', app, me, '2026-10-26')).toMatchObject({ due: '2026-10-31' });
    expect(followUp('incomplete', app, me, '2026-11-15')).toMatchObject({ due: '2026-11-17' });
    expect(followUp('withdrawn', app, me, '2026-10-26').title).toMatch(/withdrawal letter/);
    expect(followUp('counter_accepted', app, me, '2026-10-26').owner.userId).toBe('team:underwriting');
  });

  it('offers at most two actions, the notice only near its deadline', () => {
    expect(nextActions({ applicationId: 1, reason: 'identity', notice: { day: 9, due: '2026-11-03' } }).map((a) => a.label)).toEqual(['Draft address message']);
    expect(nextActions({ applicationId: 1, reason: 'identity', notice: { day: 22, due: '2026-11-03' } }).map((a) => a.label)).toEqual(['Draft address message', 'Draft Reg B notice']);
  });
});

describe('the buttons on one application', () => {
  const detail = { applicationId: 1769, name: 'Jamie Russell', category: 'Auto', reason: 'shopping', closed: null, openCondition: 'Two recent pay stubs', payroll: payrollOf([{ counterparty: 'COASTAL ENERGY CO', amount: 2897.19, post_date: '2026-10-15' }, { counterparty: 'COASTAL ENERGY CO', amount: 2897.19, post_date: '2026-10-01' }, { counterparty: 'COASTAL ENERGY CO', amount: 2897.19, post_date: '2026-09-15' }]), policy: POLICY, options: null, notice: null } as never;

  it('describes the payroll DI holds, and no more', () => {
    expect(payrollLine((detail as { payroll: never }).payroll)).toBe('3 deposits from Coastal Energy Co, Sep 15 to Oct 15, $2,897 each time, about twice a month');
  });

  it('offers every way to move it on and to record what happened, each one DI understands', () => {
    const all = steps(detail).flatMap((s) => s.actions);
    expect(all.map((a) => a.label)).toEqual(['Draft the call script', 'Draft upload message', 'Book closing', 'Send to underwriting', 'Documents received', 'Not reached', 'Financed at a dealer', 'Another lender', 'Withdrawn']);
    expect(steps({ ...(detail as object), notice: { day: 9, due: '2026-11-03' } } as never).at(-1)!.actions.map((a) => a.label)).toEqual(['Withdrawn', 'Closed as incomplete']);
    expect(spec.plan('Record application #2531: closed as incomplete', {} as never)).toMatchObject({ args: { outcome: 'incomplete' } });
    for (const reason of ['shopping', 'structure', 'identity', 'unfunded', 'offered', 'moving', 'waiting'] as const) {
      for (const s of steps({ ...(detail as object), reason } as never)) {
        expect(s.actions.length, `${reason}: ${s.title}`).toBeLessThanOrEqual(3);
        for (const a of s.actions) {
          expect(a.label.length, a.label).toBeLessThanOrEqual(30);
          if (a.label === 'Create a follow-up') continue;
          expect(STUCK_REQUEST.test(a.ask), a.ask).toBe(true);
          const tool = (spec.plan(a.ask, {} as never) as { tool: string }).tool;
          expect(tool, a.ask).toBe(/^Record/.test(a.ask) ? 'stk_outcome' : /^Send the payroll/.test(a.ask) ? 'stk_send_payroll' : /^Book/.test(a.ask) ? 'stk_book' : 'stk_draft');
        }
      }
    }
    expect(spec.plan('Record application #2693: counteroffer made', {} as never)).toMatchObject({ args: { outcome: 'counter_offered' } });
    expect(spec.plan('Record application #2693: counteroffer accepted', {} as never)).toMatchObject({ args: { outcome: 'counter_accepted' } });
    expect(spec.plan('Record application #78: financed elsewhere with another lender', {} as never)).toMatchObject({ args: { outcome: 'financed_elsewhere', lender_type: 'Another lender' } });
    expect(steps({ ...(detail as object), closed: 'withdrawn' } as never)).toEqual([]);
  });

  it('puts the new payment and the saving into the offer call, and nothing DI inferred', () => {
    const [, smaller, consolidate] = counterOptions({ amount: 8000, income: 2200, debt: 772, policy: POLICY, cards: [{ creditor: 'Discover Card', balance: 6500, apr: 24, payment: 195 }] });
    const app = { name: 'Patricia Lindqvist', branch: 'Westport', amount: 8000, policy: POLICY };
    expect(offerCall(app, consolidate!, 'Ana Ruiz')).toMatch(/\$14,500 over 60 months at an interest rate of 10\.9%, about \$31\d a month\. That’s the \$8,000 you asked for, plus \$6,500 to pay off your Discover Card balance, now at 24%\. Altogether you’d pay about \$1[12]\d more each month than today and about \$850 less interest on that balance in the first year\./);
    expect(offerCall(app, smaller!, 'Ana Ruiz')).toMatch(/We can lend \$6,500 instead of \$8,000/);
    expect(offerCall(app, consolidate!, 'Ana Ruiz')).not.toMatch(/dealer|inquiry/i);
  });

  it('writes an upload message and a script with the payment', () => {
    const app = { applicationId: 1769, name: 'Jamie Russell', branch: 'Westport', product: 'Auto loan', amount: 18_800, applied: '2026-10-18', reason: 'shopping', rate: 7.49, term: 60, openCondition: 'Two recent pay stubs', notice: null } as never;
    expect(draft('message', app, 'Ana Ruiz', 'Harborview')).toMatch(/needs one more thing: two recent pay stubs\. Upload them with this secure link: \[add the link before sending\]/);
    expect(draft('script', app, 'Ana Ruiz', 'Harborview')).toMatch(/approved rate is 7\.49% for 60 months, about \$377 a month/);
    const letter = draft('withdrawal', app, 'Ana Ruiz', 'Harborview Federal Credit Union');
    expect(letter).toMatch(/draft for compliance review, not sent/);
    expect(letter.length).toBeLessThanOrEqual(500);
  });
});

describe('a follow-up on a stuck application', () => {
  it('keeps the reason, the deadline and the caution within the note', () => {
    const said = stuckFollowUp({ applicationId: 1769, product: 'Auto loan', reason: 'shopping', why: 'A long reason. '.repeat(60), risk: 'They may finance it at a dealer today.', due: 'Today by noon' });
    expect(said.notes.length).toBe(500);
    expect(said.notes).toMatch(/^Application #1769, Auto loan\. Follow up today by noon\. /);
    expect(said.notes).toMatch(/ Next: call before noon\. As of the last loan system load\. Likely, not certain: don’t quote it to the member\.$/);
    expect(said.reason).toMatch(/^Today by noon: /);
  });
});

describe('pull-through', () => {
  const base = { asOf: '2026-10-25', days: 120, categories: [{ category: 'Auto', approved: 29, funded: 28, late: 0 }, { category: 'HELOC', approved: 18, funded: 17, late: 0 }] };
  const waiting = [
    { applicationId: 1301, name: 'Grace Green', amount: 138_500, product: 'HELOC', decided: '2026-10-12', scheduled: '2026-11-04', category: 'HELOC' },
    { applicationId: 78, name: 'Gary Powell', amount: 28_600, product: 'Auto loan', decided: '2026-10-09', scheduled: null, category: 'Auto' },
  ];

  it('keeps what is still due to close apart from what was lost, and names both', () => {
    const said = pullThroughSentence({ ...base, unfunded: waiting, lost: [{ applicationId: 5, name: 'Lee Park', outcome: 'withdrawn', lenderType: null, category: 'Auto' }, { applicationId: 6, name: 'Sam Cole', outcome: 'not_reached', lenderType: null, category: 'Auto' }] }, 'at Westport');
    expect(said).toContain('**Pull-through is 95.7%** at Westport: 45 of 47 approved applications funded in the last 120 days, all within 10 days of approval.');
    expect(said).toContain('**2 approved more than 10 days ago are still not funded**: Grace Green ($138,500 HELOC, closing Nov 4) and Gary Powell ($28,600 auto loan, no closing date since approval on Oct 9).');
    expect(said).toContain('2 applications were lost in the same period: Lee Park withdrew, reason not given; we couldn’t reach Sam Cole.');
  });

  it('counts the losses by reason when there are too many to name', () => {
    const lost = [1, 2, 3, 4].map((n) => ({ applicationId: n, name: `Member ${n}`, outcome: 'financed_elsewhere' as const, lenderType: n < 4 ? 'Dealer' : 'Another lender', category: 'Auto' }));
    const said = pullThroughSentence({ ...base, unfunded: [], lost }, 'across all branches');
    expect(said).toContain('4 applications were lost in the same period: 3 financed elsewhere (a dealer); 1 financed elsewhere (another lender).');
    expect(said).not.toContain('still not funded');
  });

  it('says the count once when every loss went to another lender', () => {
    const lost = ['Sara Simmons', 'Joshua Silva'].map((name, n) => ({ applicationId: n + 1, name, outcome: 'financed_elsewhere' as const, lenderType: 'Another lender', category: 'Auto' }));
    const said = pullThroughSentence({ ...base, unfunded: [], lost }, 'across all branches');
    expect(said).toContain('2 were lost, both to other lenders: Sara Simmons and Joshua Silva.');
  });

  it('answers about one kind of loan with its own rate', () => {
    const said = pullThroughSentence({ ...base, unfunded: waiting, lost: [] }, 'across all branches', 'Auto');
    expect(said).toContain('**Auto pull-through is 96.6%** across all branches: 28 of 29');
    expect(said).toContain('**1 approved more than 10 days ago is still not funded**: Gary Powell');
  });
});

const SCHEMA = 'dinext_t_test_cu';
const up = await warehouseAvailable(SCHEMA).then((ok) => ok && tenantPool(SCHEMA).query('SELECT 1 FROM lap_credit_policy LIMIT 1').then(() => true, () => false));

describe.skipIf(!up)('Ana’s stuck applications', () => {
  let pool: Pool;
  let deps: StuckDeps;
  const ctx = { user: { id: 'user:6101', name: 'Ana Ruiz' }, purviewBranches: ['Westport'], employeeId: 1, modules: ['stuck'], runId: 'R-stk', threadId: 't-stk' };
  const tool = (name: string) => stuckModule(deps).tools.find((t) => t.name === name)!;
  beforeAll(() => {
    pool = tenantPool(SCHEMA);
    deps = { stuck: new StuckService(pool), tasks: new TaskService(pool), calendar: new CalendarStore(pool), today: () => '2026-10-26', institution: 'Harborview Federal Credit Union' };
  });
  afterAll(async () => pool.end());

  it('puts the four with a clear reason first, in the order to work them', async () => {
    const { items } = await deps.stuck.queue({ employeeId: 1, branches: ['Westport'] });
    expect(items.slice(0, 4).map((a) => [a.name, a.reason])).toEqual([['Jamie Russell', 'shopping'], ['Patricia Lindqvist', 'structure'], ['Julian Mendoza', 'identity'], ['Gary Powell', 'unfunded']]);
    expect(items.every((a) => a.ownerId === 1)).toBe(true);
    const shown = (await tool('stk_queue').run({} as never, ctx)) as { text: string; blocks: unknown[] };
    expect(shown.text).toContain('1 may go to a dealer today');
    for (const b of shown.blocks) expect(blockSchema.safeParse(b).success).toBe(true);
  });

  it('shows the evidence and the offers behind a reason', async () => {
    const jamie = await deps.stuck.application(1769, { employeeId: 1, branches: ['Westport'] });
    expect(jamie!.payroll?.from).toBe('Coastal Energy Co');
    expect(jamie!.evidence.some((e) => /Valley Motors/.test(e.what))).toBe(true);
    const patricia = await deps.stuck.application(2693, { employeeId: 1, branches: ['Westport'] });
    expect(patricia!.options!.map((o) => [o.key, o.fits])).toEqual([['asked', false], ['smaller', true], ['consolidate', true]]);
    for (const [name, args] of [['stk_application', { application_id: 2531 }], ['stk_counteroffer', { application_id: 2693 }], ['stk_results', {}]] as const) {
      const shown = (await tool(name).run(args as never, ctx)) as { text: string; blocks?: unknown[] };
      expect(shown.text.length, name).toBeGreaterThan(40);
      for (const b of shown.blocks ?? []) expect(blockSchema.safeParse(b).success, name).toBe(true);
    }
  });

  it('never counts one application as both still to close and lost', async () => {
    const r = await deps.stuck.pullThrough({ branches: ['Westport'] });
    const open = new Set(r.unfunded.map((u) => u.applicationId));
    expect(r.lost.some((l) => open.has(l.applicationId))).toBe(false);
    expect(new Set(r.lost.map((l) => l.applicationId)).size).toBe(r.lost.length);
    expect(r.unfunded.map((u) => u.name)).toEqual(expect.arrayContaining(['Grace Green', 'Gary Powell']));
  });

  it('gives a manager the officer to follow up with, not the officer’s work', async () => {
    const lead = { ...ctx, user: { id: 'user:5120', name: 'Marcus Reed' }, employeeId: 6, leads: true };
    const shown = (await tool('stk_queue').run({} as never, lead)) as { blocks: { data: { items: { subtitle: string; actions: { label: string }[] }[] } }[] };
    const first = shown.blocks[0]!.data.items[0]!;
    expect(first.subtitle).toMatch(/^With Ana Ruiz\. /);
    expect(first.actions.map((a) => a.label)).toEqual(['Follow up with Ana']);
    const one = (await tool('stk_application').run({ application_id: 1769 } as never, lead)) as unknown as { text: string; blocks: { title?: string; data: { items?: { actions: { label: string }[] }[] } }[] };
    expect(one.text).toContain('**Next for Ana:**');
    expect(one.blocks.find((b) => b.title === 'What to do')!.data.items!.flatMap((i) => i.actions.map((a) => a.label))).toEqual(['Follow up with Ana']);
    // On Home the doing is the button and the reasons the link; one card stands for every stuck application.
    const theirs = (await stuckModule(deps).today!(lead))!;
    expect(theirs.actions!.map((a) => a.label)).toEqual(['Follow up with Ana', 'See why']);
    const mine = (await stuckModule(deps).today!(ctx))!;
    expect(mine.actions!.map((a) => a.label)).toEqual(['Draft call script for Jamie', 'See why']);
    expect(mine).toMatchObject({ covers: 'applications', title: 'Stuck applications', badge: 'Dealer risk by noon' });
    expect(mine.why).toContain('(#1769)');
  });

  it('puts the stuck reason on a follow-up, for the owner or whoever leads them', async () => {
    const gateway = (stuck?: StuckService) => new ToolGateway({ referrals: new ReferralService(pool, 'credit_union'), pipeline: new PipelineService(pool), approvals: new ApprovalStore(pool), ...(stuck ? { stuck } : {}) });
    const ask = async (g: ToolGateway, ids: number[]) => {
      const r = await g.call('lap_follow_ups_create', { application_ids: ids }, { user: { id: 'user:5120', name: 'Marcus Reed' }, apps: ['lap', 'referrals'], purviewBranches: ['Westport'], employeeId: 6, lap: { details: true, leads: true }, runId: 'R-lap-stk', threadId: 'thr_lapstk', members: new Map() }, 'pipeline');
      expect(r.ok, JSON.stringify(r.content)).toBe(true);
      return (r as unknown as { tasks: { payload: LapTaskPayload } }).tasks.payload.items;
    };
    const [jamie, doyle] = await ask(gateway(deps.stuck), [1769, 2501]);
    expect(jamie!.notes).toContain('Valley Motors');
    expect(jamie!.reason).toMatch(/^Today by noon: Asked Oct 21 for two recent pay stubs; they opened the request twice but haven’t sent them\. .*They may finance it at a dealer today\. Next: call before noon\.$/);
    expect(jamie!.priority).toBe('High');
    expect(jamie!.notes!.length).toBeLessThanOrEqual(500);
    // One that is only past its time limit says what the loan system says, as before.
    expect(doyle!.notes).not.toContain('Likely, not certain');
    expect(doyle!.reason).toMatch(/\(limit \d+\)\.$/);
    // The soonest due comes first, however the applications were asked for.
    expect((await ask(gateway(deps.stuck), [2501, 2531, 2693, 1769])).map((i) => i.applicationId)).toEqual([1769, 2693, 2531, 2501]);
    // Without the detail loaded, the loan system's reason stands.
    const [plain] = await ask(gateway(), [1769]);
    expect(plain!.notes).not.toContain('Valley Motors');
    expect(plain!.reason).toContain('(limit 7).');
    const admin = createPool(`${process.env.DI_DB_ADMIN_URL ?? 'mysql://root:dinext_local_root@127.0.0.1:3307'}/${SCHEMA}`);
    await admin.query("DELETE FROM ai_approvals WHERE thread_id = 'thr_lapstk'");
    await admin.end();
  });

  it('lets only lending staff, its sender and its holder read and work a loan follow-up', async () => {
    const referrals = new ReferralService(pool, 'credit_union');
    const westport = { purviewBranches: ['Westport'] };
    const [julian] = await deps.stuck.queue({ branches: ['Westport'] }).then((q) => q.items.filter((a) => a.applicationId === 2531));
    const made = await referrals.create({ typeId: 'loan_follow_up', partyId: julian!.partyId, fields: { application_id: '2531' }, notes: 'Identity check failed: the address didn’t match.', toQueueId: (await referrals.route('loan_follow_up', julian!.partyId)).queueId, assigneeEmployeeId: 1 }, { approvalId: 'apr_stk_note', runId: 'R-stk-note', userId: 'user:5120', userName: 'Marcus Reed', employeeId: 6 }, westport);
    try {
      const seen = async (who: { userId: string; employeeId?: number }, lap?: { details: boolean }) => {
        const ctx = { ...westport, ...(lap ? { lap } : {}) };
        const listed = (await referrals.inbox('team', who, ctx, 500)).find((i) => i.comId === made.comId)!;
        return [listed.notes, (await referrals.item(made.comId, who, ctx)).notes];
      };
      const note = 'Identity check failed: the address didn’t match.';
      // Member services sees that there is a follow-up, not what it says.
      expect(await seen({ userId: 'user:6004', employeeId: 4 })).toEqual([null, 'The note is for staff with lending access.']);
      expect(await seen({ userId: 'user:4410' }, { details: false })).toEqual([null, 'The note is for staff with lending access.']);
      expect(await seen({ userId: 'user:9229' }, { details: true })).toEqual([note, note]);
      expect(await seen({ userId: 'user:5120' })).toEqual([note, note]);
      expect(await seen({ userId: 'user:6101', employeeId: 1 })).toEqual([note, note]);
      // Ana notes what she heard; member services sees neither that nor the words given on a stage change.
      const ana = { userId: 'user:6101', userName: 'Ana Ruiz', employeeId: 1 };
      await referrals.addNote(made.comId, 'Left voicemail about the address.', ana, westport);
      await referrals.transition(made.comId, 'Active', 'Chasing the photo ID.', ana, westport);
      const sofia = { userId: 'user:6004', userName: 'Sofia Ruiz', employeeId: 4 };
      const theirs = await referrals.item(made.comId, sofia, westport);
      expect(theirs.readOnly).toBe(true);
      expect(theirs.history.map((h) => h.text).join(' ')).not.toMatch(/voicemail|photo ID/);
      expect(theirs.history.map((h) => h.text)).toContain('Ana Ruiz moved this from New Referral to Active.');
      for (const change of [() => referrals.addNote(made.comId, 'x', sofia, westport), () => referrals.transition(made.comId, 'Done', undefined, sofia, westport), () => referrals.reassign(made.comId, 4, sofia, westport), () => referrals.reprioritize(made.comId, 'Low', sofia, westport)]) await expect(change()).rejects.toMatchObject({ code: 'NO_ACCESS' });
      const gateway = new ToolGateway({ referrals, approvals: new ApprovalStore(pool) });
      const asked = await gateway.call('referral_note_add', { referral_id: made.comId, note: 'Called them.' }, { user: { id: sofia.userId, name: sofia.userName }, apps: ['referrals'], purviewBranches: ['Westport'], employeeId: 4, runId: 'R-stk-ro', threadId: 'thr_stkro', members: new Map() }, 'inbox');
      expect(asked).toMatchObject({ ok: false, code: 'NO_ACCESS', readOnly: { comId: made.comId, owner: 'Ana Ruiz', kind: 'note', note: 'Called them.' } });
      // In a conversation DI says so in its own words, keeps theirs, and offers to pass them on.
      const said: string[] = [];
      const offered: string[] = [];
      const sink = { signal: new AbortController().signal, routing: () => {}, plan: () => 'blk_plan00000000', step: () => {}, text: async (m: string) => void said.push(m), block: async () => {}, suggestion: (s: string) => void offered.push(s) };
      await runInboxOffline({ runId: 'R-stk-ro2', threadId: 'thr_stkro', text: `Add a note to referral #${made.comId}: called them`, user: { id: sofia.userId, name: sofia.userName, title: 'Member Services' }, tenant: { name: 'Harborview', institutionType: 'credit_union' }, apps: ['referrals'], purviewBranches: ['Westport'], employeeId: 4 }, { gateway }, sink);
      expect(said).toEqual(['Only lending staff can add notes to application follow-ups. I can pass this to **Ana Ruiz**: “called them”']);
      expect(offered).toEqual([`Ask Ana Ruiz about referral #${made.comId}: called them`]);
      // The offer becomes a task for Ana in Sofia's words, with the number, whatever else the words mention.
      const spec = tasksModule(new TaskService(pool), new OperationsService(pool), () => '2026-12-01', referrals, () => '2026-10-26');
      const words = `Ask Ana Ruiz about referral #${made.comId}: called about my tasks and delinquency`;
      expect(new ModuleGateway(new ApprovalStore(pool), [spec]).match(words)?.id).toBe('tasks');
      const plan = spec.plan(words, {} as never) as { tool: string; args: never };
      expect(plan.tool).toBe('tsk_ask');
      const out = (await spec.tools.find((t) => t.name === 'tsk_ask')!.run(plan.args, { ...ctx, user: { id: sofia.userId, name: sofia.userName }, employeeId: 4, modules: ['tasks'] })) as { change: { changes: { label: string; after: string }[]; apply: { title: string; owner: { name: string }; due: string } } };
      // The card says the words once; the task Ana sees carries them. It is due by the app's clock.
      expect(out.change.changes.map((c) => c.after)).toEqual([expect.stringMatching(new RegExp(`^Update Sofia on [^:]+ \\(#${made.comId}\\)$`)), 'Ana Ruiz', 'called about my tasks and delinquency', 'Oct 26']);
      expect(out.change.apply.title).toMatch(/\): called about my tasks and delinquency$/);
      expect(out.change.apply).toMatchObject({ owner: { name: 'Ana Ruiz' }, due: '2026-10-26' });
      // With nothing to say, DI asks, and the answer completes the same request.
      const bare = `Ask Ana Ruiz about referral #${made.comId}.`;
      const empty = spec.plan(bare, {} as never) as { tool: string; args: never };
      await expect(spec.tools.find((t) => t.name === empty.tool)!.run(empty.args, { ...ctx, user: { id: sofia.userId, name: sofia.userName }, employeeId: 4, modules: ['tasks'] })).rejects.toThrow(/What should Ana Ruiz know/);
      expect(spec.plan(`${bare}: they want a call`, {} as never)).toMatchObject({ tool: 'tsk_ask', args: { referral_id: made.comId, message: 'they want a call' } });
      const desk = new ReferralDeskService(pool, referrals);
      expect((await desk.referral(made.comId, westport, sofia)).readOnly).toBe(true);
      expect((await desk.referral(made.comId, { ...westport, lap: { details: true } }, { userId: 'user:9229' })).readOnly).toBe(false);
    } finally {
      const admin = createPool(`${process.env.DI_DB_ADMIN_URL ?? 'mysql://root:dinext_local_root@127.0.0.1:3307'}/${SCHEMA}`);
      await admin.query('DELETE FROM esp_com_lines WHERE com_id = ?', [made.comId]);
      await admin.query('DELETE FROM esp_com_items WHERE com_id = ?', [made.comId]);
      await admin.end();
    }
  });

  it('follows a counteroffer from the day it is made, and a withdrawal drafts its letter', async () => {
    type Change = { change: { changes: { after: string }[]; apply: { record: never; next: { due: string; notes: string; title: string } }; blocks?: unknown[]; text: string } };
    const run = async (name: string, args: object) => (await tool(name).run(args as never, ctx)) as Change;
    const mine = { employeeId: 1, branches: ['Westport'] };
    const pay = await run('stk_send_payroll', { application_id: 1769 });
    expect(pay.change.text).toContain('take-home pay, not gross');
    expect((pay.change.apply as unknown as { notes: string }).notes.length).toBeLessThanOrEqual(500);
    for (const b of pay.change.blocks ?? []) expect(blockSchema.safeParse(b).success).toBe(true);
    // Nothing to send for an applicant whose pay doesn't come here.
    await expect(run('stk_send_payroll', { application_id: 2693 })).rejects.toThrow(/no payroll deposits on file/);
    expect((await run('stk_draft', { application_id: 2693, kind: 'offer_call', option: 'B' })).change.text).toContain('only once underwriting approves');
    // Julian's application is incomplete and past day 21: the view carries the drafted notice.
    const julian = (await tool('stk_application').run({ application_id: 2531 } as never, ctx)) as unknown as { blocks: { type: string; title?: string }[] };
    expect(julian.blocks.map((b) => b.title)).toContain('Draft notice of what’s missing');
    for (const b of julian.blocks) expect(blockSchema.safeParse(b).success).toBe(true);
    const withdrawn = await run('stk_outcome', { application_id: 2531, outcome: 'withdrawn' });
    expect(withdrawn.change.apply.next.notes).toMatch(/^Withdrawal of application \(draft for compliance review/);
    expect(withdrawn.change.text).toContain('Once you approve, DI records it');
    const lapsed = await run('stk_outcome', { application_id: 2531, outcome: 'incomplete' });
    expect(lapsed.change.apply.next.notes).toMatch(/^Closing of incomplete application \(draft for compliance review[\s\S]*We’ve closed your application[\s\S]*didn’t receive confirmation of your current address[\s\S]*Harborview Federal Credit Union$/);
    expect(lapsed.change.apply.next.notes).not.toMatch(/within 14 days|please/i);
    // The notice of what's missing still asks, and offers the app.
    const notice = await run('stk_draft', { application_id: 2531, kind: 'notice' });
    expect((notice.change.apply as unknown as { notes: string }).notes).toMatch(/Date: \[add when sent\][\s\S]*confirm it in our app[\s\S]*within 14 days/);
    for (const out of [withdrawn, lapsed]) {
      expect(out.change.apply.next.notes.length).toBeLessThanOrEqual(500);
      expect(out.change.blocks).toHaveLength(1);
    }
    await expect(run('stk_outcome', { application_id: 78, outcome: 'incomplete' })).rejects.toThrow(/isn’t incomplete/);
    const offered = await run('stk_outcome', { application_id: 2693, outcome: 'counter_offered' });
    expect(offered.change.text).toContain('The 90-day clock starts today');
    expect(offered.change.apply.next.title).toMatch(/^Hear back on the counteroffer/);
    const admin = createPool(`${process.env.DI_DB_ADMIN_URL ?? 'mysql://root:dinext_local_root@127.0.0.1:3307'}/${SCHEMA}`);
    try {
      await deps.stuck.record({ applicationId: 2693, outcome: 'counter_offered', lenderType: null, note: null }, { approvalId: 'apr_test_offer', actor: 'Ana Ruiz' });
      const waiting = (await deps.stuck.queue(mine)).items.find((a) => a.applicationId === 2693)!;
      expect(waiting.reason).toBe('offered');
      expect((Date.parse(waiting.counter!.due) - Date.parse(waiting.counter!.on)) / 86_400_000).toBe(90);
      // A call that didn't get through leaves the clock running.
      await deps.stuck.record({ applicationId: 2693, outcome: 'not_reached', lenderType: null, note: null }, { approvalId: 'apr_test_unreached', actor: 'Ana Ruiz' });
      const detail = (await deps.stuck.application(2693, mine))!;
      expect(detail.reason).toBe('offered');
      expect(steps(detail).flatMap((s) => s.actions.map((a) => a.label))).toContain('Offer call: option B');
      await deps.stuck.record({ applicationId: 2693, outcome: 'counter_accepted', lenderType: null, note: null }, { approvalId: 'apr_test_accepted', actor: 'Ana Ruiz' });
      const moving = (await deps.stuck.application(2693, mine))!;
      expect([moving.reason, moving.counter]).toEqual(['moving', null]);
    } finally {
      await admin.query("DELETE FROM lap_outcome WHERE approval_id LIKE 'apr_test_%'");
      await admin.end();
    }
  });

  it('prepares every action for approval and refuses another officer’s applications', async () => {
    for (const [name, args] of [['stk_send_counter', { application_id: 2693, option: 'B' }], ['stk_draft', { application_id: 2531, kind: 'notice' }], ['stk_book', { application_id: 1769 }], ['stk_outcome', { application_id: 78, outcome: 'financed_elsewhere', lender_type: 'Dealer' }]] as const) {
      const out = (await tool(name).run(args as never, ctx)) as { change?: { summary: string } };
      expect(out.change?.summary, name).toBeTruthy();
    }
    await expect(tool('stk_application').run({ application_id: 1769 } as never, { ...ctx, employeeId: 2 })).rejects.toThrow(/isn’t one you can see/);
  });
});
