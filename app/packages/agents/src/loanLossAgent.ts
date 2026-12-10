// The loan-loss model's agent: how likely each open loan is to be charged off in the next twelve months,
// learned from DI's own loan history, and what that adds up to in dollars beside the allowance the
// institution booked and DI's rule-based estimate. How good the model is on months it never saw, a new
// version on request, and a version put to work only when someone other than the requester approves.
// Setting the reserve and running the official CECL model stay with the institution.
import { z } from 'zod';
import { CoreError, LOAN_LOSS_MIN_AUC, modelMonthLabel, type DelinquencyService, type LoanLossModelService } from '@dinext/di-core';
import { noticeBlock } from './answer.ts';
import { moduleTable, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import { trainOnDemand } from './modelTraining.ts';

/** How fast loans pay down, against the remaining life DI assumes. Rate-risk prepayment assumptions stay with their own agent. */
export const LOAN_PAYOFF =
  /\bhow (?:fast|quickly) (?:do|are|have|did) (?:our |the )?(?:[a-z&]+ ){0,2}loans? (?:pay|paying|paid|run|running) (?:off|down)\b|\b(?:loan )?(?:pay[- ]?off|pay[- ]?down|run[- ]?off) speeds?\b|\b(?:measured|actual) (?:loan )?(?:remaining li(?:fe|ves)|pay[- ]?downs?|pay[- ]?offs? speeds?)\b|\b(?:assumed )?remaining (?:loan )?li(?:fe|ves)\b[^.?!]*\b(?:right|realistic|measured|actual|compare|check|hold)\w*|\b(?:check|compare|test)\b[^.?!]*\bremaining li(?:fe|ves)\b/i;

const MODEL_QUESTIONS =
  /\b(?:loan|credit)[- ]loss(?:es)? (?:model|models|predictions?|forecast)\b|\bloss (?:prediction|forecasting) model\b|\bprobability[- ]of[- ]default\b|\b(?:default|charge-?off) (?:risk |probability )?model\b|\bexpected (?:credit |loan )?losses? (?:model|from the model|by the model)\b|\bwhat does (?:the|our|di['’]s) (?:loan[- ]loss|credit[- ]loss|default) model (?:say|says|think|thinks|predict|predicts)\b|\bretrain\b[^.?!]*\bloan[- ]loss\b|\b(?:promote|activate|approve|put)\b[^.?!]*\bloan[- ]loss model\b|\bmodel(?:ed|led)? (?:lifetime |expected )?(?:credit |loan )?losses\b/i;

export const LOAN_LOSS_REQUEST = new RegExp(`${MODEL_QUESTIONS.source}|${LOAN_PAYOFF.source}`, 'i');

const pct = (v: number, d = 0) => `${(v * 100).toFixed(d)}%`;
const n = (v: number) => Math.round(v).toLocaleString('en-US');
const m = (v: number) => (Math.abs(v) >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${Math.round(v / 1e3).toLocaleString('en-US')}K`);
const text = (field: string, headerName: string) => ({ field, headerName, type: 'text' as const });
/** Always in millions, so small and large amounts in one table read alike. */
const millions = (v: number) => `$${(v / 1e6).toFixed(2)}M`;
const typeName = (c: string) => (c === 'Credit Card' ? 'Credit card' : c);
const inWords = (c: string) => c.toLowerCase().replace('heloc', 'HELOC');
/** A list in words, first letter capital: "Business and HELOC". */
const list = (xs: string[]) => {
  const s = xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : (xs[0] ?? '');
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const planner = (ctx: ModuleContext) => ctx.modules.includes('budget') || ctx.modules.includes('camels');

export function loanLossModule(svc: LoanLossModelService, dq: DelinquencyService | null): ModuleSpec {
  const noAccess = 'Predictive Analytics isn’t part of your DI access.';
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('predictive')) throw new CoreError('NO_ACCESS', noAccess);
  };
  const ensure = trainOnDemand(() => svc.bootstrap(), 'Loan-loss model');
  const current = async () => {
    const c = await svc.current();
    if (!c) throw new CoreError('NOT_FOUND', ensure() ? 'There is no loan-loss model yet, so DI is training one now. Ask again in a minute or two.' : 'There is no loan-loss model yet. DI trains the first one when it starts; ask again in a few minutes.');
    return c;
  };
  const standing = (approved: boolean, v: number) => (approved ? `v${v}` : `v${v}, a candidate no one has approved yet`);

  const spec: ModuleSpec = {
    id: 'predictive',
    prefix: 'll',
    agent: 'Loan-Loss Model',
    request: LOAN_LOSS_REQUEST,
    exact: LOAN_LOSS_REQUEST,
    noAccess,
    sources: [
      { kind: 'table', label: 'Model registry', ref: 'table:ml_model' },
      { kind: 'table', label: 'Loan month-ends', ref: 'table:hist_loan_account_month' },
      { kind: 'table', label: 'Charge-offs and recoveries', ref: 'table:cdm_loan_chargeoff' },
    ],
    prompt: ({ tenant, user, title }) => `You are the Loan-Loss Model agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) works with the model DI trains on its own loan history to judge how likely each loan is to be charged off in the next twelve months.

- "How good is the loan-loss model?": ll_status. "What does the loan-loss model say about our allowance?": ll_allowance.
- "How fast do our loans pay down?", "are the assumed remaining lives right?": ll_payoff.
- "Retrain the loan-loss model": ll_retrain. "Put loan-loss model version 2 to work": ll_promote; someone other than the requester approves it.
- Say what the numbers are: chances from a model trained on DI's own history and checked on months it never saw; dollars use DI's own recoveries and assume each loan's chance repeats yearly on what is still owed. It is a second view beside the booked allowance, not the institution's CECL model.`,
    plan: (t) => {
      const v = /\b(?:v|version )(\d+)\b/i.exec(t)?.[1];
      if (LOAN_PAYOFF.test(t)) return { tool: 'll_payoff', args: {} };
      if (/\bretrain\b|\btrain (?:a )?new\b/i.test(t)) return { tool: 'll_retrain', args: {} };
      if (/\b(?:promote|activate|approve|put)\b[^.?!]*\b(?:model|version)\b/i.test(t)) return { tool: 'll_promote', args: v ? { version: Number(v) } : {} };
      if (/\ballowance\b|\breserves?\b|\bbooked\b|\bcecl\b|\blifetime\b/i.test(t)) return { tool: 'll_allowance', args: {} };
      return { tool: 'll_status', args: {} };
    },
    tools: [
      {
        name: 'll_status',
        description: 'The loan-loss model: what it learned from, how it did on months it never saw (AUC, share of charge-offs in its top 10% of loans, predicted against actual charge-off rate), what it reads most, and any candidate version waiting.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const { model: x, approved } = await current();
          const cand = approved ? await svc.candidate() : null;
          return {
            text: `The loan-loss model (**${standing(approved, x.version)}**) learned from ${n(x.examples)} loan-months from ${modelMonthLabel(x.trainFrom)} to ${modelMonthLabel(x.trainTo)}, ${n(x.positives)} of them followed by a charge-off within a year, and was checked on ${modelMonthLabel(x.validFrom)} to ${modelMonthLabel(x.validTo)}, months it never saw. On those it ranks charged-off loans well above the rest (AUC **${x.metrics.auc.toFixed(2)}**, against 0.50 for a coin toss): the tenth of loans it rates riskiest held **${pct(x.metrics.captured10)}** of the charge-offs. It predicted ${pct(x.metrics.predictedRate, 1)} of loan-months would be charged off within a year and ${pct(x.metrics.baseRate, 1)} were. It reads ${x.importance.slice(0, 4).map((i) => i.label.toLowerCase()).join(', ')} most. Only about two years of loan history sit behind it, so treat it as a second view beside your CECL model, not a replacement.${approved ? '' : ' No one has approved it yet, so its figures are marked a candidate.'}${cand ? ` Version ${cand.version} is a candidate, waiting for approval.` : ''}`,
            blocks: [moduleTable(spec, 'What the loan-loss model reads most', ctx.runId, 'll.importance', [text('feature', 'Signal'), text('share', 'Share of what it reads')], x.importance.slice(0, 8).map((i) => ({ feature: i.label, share: pct(i.share, 1) })))],
            suggestions: planner(ctx) ? ['What does the loan-loss model say about our allowance?', 'Retrain the loan-loss model'] : ['Retrain the loan-loss model'],
          };
        },
      },
      {
        name: 'll_allowance',
        description: 'What the loan-loss model adds up to in dollars, by loan type, beside the allowance booked and DI’s rule-based estimate: the chance of charge-off in twelve months, expected loss over twelve months and over the loans’ remaining life. Finance and executive only.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          if (!planner(ctx)) return { text: 'DI’s loss estimates are only for finance and the executive team. DI can show how good the loan-loss model is.', sources: [], suggestions: ['How good is the loan-loss model?'] };
          if (ctx.purviewBranches) return { text: 'The loan-loss model’s dollar figures are for the whole institution, so they aren’t shown for a branch.', sources: [], suggestions: ['How good is the loan-loss model?'] };
          const { approved } = await current();
          const a = await svc.assess();
          if (!a) throw new CoreError('NOT_FOUND', 'There is no loan-loss model yet.');
          const booked = await svc.bookedAllowance(a.asOf);
          const rule = dq ? await dq.allowanceEstimate().catch(() => null) : null;
          const ruleBy = new Map((rule?.pools ?? []).map((p) => [p.category, p.estimate]));
          const vs = booked ? a.lifetime / booked.allowance : null;
          const side = vs === null ? '' : vs > 1.05 ? `, **${pct(vs - 1)} more** than the ${m(booked!.allowance)} booked` : vs < 0.95 ? `, **${pct(1 - vs)} less** than the ${m(booked!.allowance)} booked` : `, **close to** the ${m(booked!.allowance)} booked`;
          return {
            text: `At the ${modelMonthLabel(a.asOf)} month-end the loan-loss model (${standing(approved, a.model.version)}) puts the **next twelve months’ losses at ${m(a.twelveMonth)}** on ${m(a.balance)} of loans (${n(a.loans)} open loans, an average ${pct(a.chance, 2)} chance of charge-off in a year, applied to each loan’s balance and the share of a charged-off balance DI has not recovered). Over the loans’ remaining life it adds up to **${m(a.lifetime)}**${side}${rule ? `, and ${m(rule.total)} on DI’s rule-based estimate` : ''}. ${a.pools.some((p) => p.lossGivenFromAll) ? `${list(a.pools.filter((p) => p.lossGivenFromAll).map((p) => inWords(p.category)))} ${a.pools.filter((p) => p.lossGivenFromAll).length > 1 ? 'have' : 'has'} too few older charge-offs for DI to measure recoveries, so they use the overall share not recovered, which likely overstates a secured loan’s loss. ` : ''}${rule ? 'The loan types where the model and the rule-based estimate differ most are the ones to look at first. ' : ''}Lifetime losses assume each loan’s chance repeats every year on the balance still owed, which is rough; the allowance your books follow is your own CECL model’s.${approved ? '' : ' The model is a candidate no one has approved yet.'}`,
            blocks: [
              moduleTable(spec, 'Loan-loss model by loan type', ctx.runId, 'll.pools', [text('type', 'Loan type'), { field: 'balance', headerName: 'Balance', type: 'currency' }, text('chance', 'Chance of charge-off, 12 months'), { field: 'twelve', headerName: 'Expected loss, 12 months', type: 'currency' }, { field: 'life', headerName: 'Expected loss, remaining life', type: 'currency' }, { field: 'rule', headerName: 'DI’s rule-based estimate', type: 'currency' }], [
                ...a.pools.map((p) => ({ type: typeName(p.category), balance: p.balance, chance: pct(p.chance, 2), twelve: p.twelveMonth, life: p.lifetime, rule: ruleBy.get(p.category) ?? 0 })),
                { type: 'All loans', balance: a.balance, chance: pct(a.chance, 2), twelve: a.twelveMonth, life: a.lifetime, rule: rule?.total ?? 0 },
              ]),
            ],
            ...(booked ? { sources: [...spec.sources, { kind: 'table' as const, label: 'Call Report values', ref: 'table:cr_value' }] } : {}),
            suggestions: ['Is our allowance enough?', 'How good is the loan-loss model?'],
          };
        },
      },
      {
        name: 'll_payoff',
        description: 'How much of each loan type’s balance was paid down over the latest year and the first year held, beside what DI’s assumed remaining life implies for a year. A calculation, not a model; it changes no figure. Where loans pay down more slowly, also sizes what longer remaining lives could add to the loan-loss model’s lifetime estimate. Finance and executive only.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          if (!planner(ctx)) return { text: 'The remaining-life assumptions behind DI’s loss estimates are only for finance and the executive team.', sources: [], suggestions: ['How good is the loan-loss model?'] };
          if (ctx.purviewBranches) return { text: 'Payoff speeds are for the whole institution, so they aren’t shown for a branch.', sources: [], suggestions: ['How good is the loan-loss model?'] };
          const s = await svc.payoffSpeed();
          if (!s) throw new CoreError('NOT_FOUND', 'DI needs at least a year of loan month-ends to measure how fast loans pay down.');
          // Within a fifth of the assumption either way reads as holding.
          const read = (t: (typeof s.types)[number]) => (t.paidDown < t.assumed * 0.8 ? 'Slower than assumed' : t.paidDown > t.assumed * 1.2 ? 'Faster than assumed' : 'About as assumed');
          const slow = s.types.filter((t) => read(t) === 'Slower than assumed');
          const fast = s.types.filter((t) => read(t) === 'Faster than assumed');
          const furthest = [...s.types].sort((a, b) => b.balance * Math.abs(b.paidDown - b.assumed) - a.balance * Math.abs(a.paidDown - a.assumed))[0]!;
          const names = (xs: typeof s.types) => list(xs.map((t) => inWords(t.category)));
          const head = slow.length === s.types.length ? '**Every loan type paid down more slowly than DI assumes.**' : slow.length ? `**${names(slow)} paid down more slowly than DI assumes.**${fast.length ? ` ${names(fast)} paid down faster.` : ''}` : fast.length ? `**${names(fast)} paid down faster than DI assumes**; nothing was slower.` : '**Every loan type paid down about as DI assumes.**';
          const revolving = s.types.filter((t) => /card|heloc/i.test(t.category));
          const from = modelMonthLabel(s.latest.from);
          const to = modelMonthLabel(s.latest.to);
          // Points between the figures as shown, so a row always adds up on screen.
          const gap = (t: (typeof s.types)[number]) => {
            const d = Math.round(t.paidDown * 100) - Math.round(t.assumed * 100);
            return `${d > 0 ? '+' : d < 0 ? '−' : ''}${Math.abs(d)} pts`;
          };
          const overlap = s.first && s.first.to > s.latest.from ? ` The two periods in the first table overlap because loan records start in ${modelMonthLabel(s.first.from)}.` : '';
          // What holding those loans longer could add to the loan-loss model's lifetime figure, when there is a model to size it with.
          const w = slow.length ? await svc.payoffWhatIf().catch(() => null) : null;
          const addHalf = w ? w.half - w.lifetime : 0;
          const addFull = w ? w.full - w.lifetime : 0;
          const sized = Boolean(w) && addFull > 0;
          const stay = sized
            ? ` Loans that stay longer have more time to go bad: if the slower types hold their loans longer, lifetime losses could be **${millions(addHalf)} to ${millions(addFull)} higher**, ${pct(addHalf / w!.lifetime)} to ${pct(addFull / w!.lifetime)} more than the loan-loss model’s ${millions(w!.lifetime)} estimate.`
            : slow.length
              ? ' Loans that stay longer have more time to go bad, so our lifetime loss estimates may be too low for those types.'
              : '';
          // How it was worked out sits under the tables, so the finding is what gets read first.
          const method = `${sized ? 'Low case: each slower type’s remaining life is lengthened halfway to its latest year’s pace. High case: all the way, capped at double what DI assumes. Both are what-ifs for the loan-loss model alone. ' : ''}Treat this as a check, not a correction: it is two years of history, following the loans held at the start of each year and leaving out charge-offs${revolving.length ? `; ${list(revolving.map((t) => inWords(t.category))).toLowerCase().replace('heloc', 'HELOC')} balances are net of new borrowing` : ''}.${overlap}`;
          // The second table lists loan types in the same order as the first.
          const order = s.types.map((t) => t.category);
          const longer = (w?.types ?? []).filter((t) => t.full > t.lifetime).sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
          const years = (v: number) => Number(v.toFixed(1));
          return {
            text: `${head} The biggest gap in dollars is ${inWords(furthest.category)}: of the balances held in ${from}, ${pct(furthest.paidDown)} had been repaid by ${to}, while a ${furthest.life}-year remaining life means about ${pct(furthest.assumed)} a year.${stay}

No allowance figure has changed.`,
            blocks: [
              moduleTable({ ...spec, sources: [{ kind: 'table', label: 'Loan month-ends', ref: 'table:hist_loan_account_month' }] }, 'Share of balance paid down in a year', ctx.runId, 'll.payoff', [text('type', 'Loan type'), { field: 'balance', headerName: `Balance, ${from}`, type: 'currency' }, ...(s.first ? [text('earlier', `${modelMonthLabel(s.first.from)}–${modelMonthLabel(s.first.to)}`)] : []), text('now', `${from}–${to}`), text('assumed', 'DI assumes'), text('gap', 'Gap')], s.types.map((t) => ({ type: typeName(t.category), balance: t.balance, earlier: t.earlier === null ? '—' : pct(t.earlier), now: pct(t.paidDown), assumed: `${pct(t.assumed)} (${t.life} yrs)`, gap: gap(t) }))),
              ...(sized
                ? [
                    moduleTable(
                      { ...spec, sources: [{ kind: 'table', label: 'Loan month-ends', ref: 'table:hist_loan_account_month' }] },
                      'What slower payoff could add to lifetime losses',
                      ctx.runId,
                      'll.payoff_whatif',
                      [text('type', 'Loan type'), text('life', 'Life in years'), text('half', 'Adds, low case'), text('full', 'Adds, high case')],
                      [
                        ...longer.map((t) => ({ type: typeName(t.category), life: `${years(t.lifeAssumed)} → ${years(t.lifeFull)}${t.lifeFull >= 2 * t.lifeAssumed - 1e-6 ? ', capped' : ''}`, half: millions(t.half - t.lifetime), full: millions(t.full - t.lifetime) })),
                        { type: 'All loans', life: '—', half: millions(addHalf), full: millions(addFull) },
                      ],
                    ),
                  ]
                : []),
              noticeBlock('info', method, spec.agent, ctx.runId),
            ],
            sources: [{ kind: 'table' as const, label: 'Loan month-ends', ref: 'table:hist_loan_account_month' }],
            suggestions: ['What does the loan-loss model say about our allowance?', 'Is our allowance enough?'],
          };
        },
      },
      {
        name: 'll_retrain',
        description: 'Prepare training a new version of the loan-loss model on the latest history as a candidate, checked on the last three months with a year of outcomes. It isn’t used until approved. Returns approval_required.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const all = await svc.models();
          const next = Math.max(0, ...all.map((x) => x.version)) + 1;
          const cur = all.find((x) => x.status === 'Active');
          return {
            change: {
              summary: `Train loan-loss model v${next} as a candidate`,
              changes: [
                { label: 'Model in use', before: cur ? `v${cur.version}` : 'None approved yet', after: cur ? `Still v${cur.version} until v${next} is approved` : `v${next} once approved` },
              ],
              text: `I’ll train loan-loss model **v${next}** on the latest loan history and check it on the three most recent months with a year of outcomes. It becomes a candidate: nothing changes until someone other than you approves putting it to work. Training takes about a minute.`,
              done: `Trained loan-loss model v${next} as a candidate.`,
              risk: 'low',
              apply: { by: ctx.user.name },
            },
          };
        },
        apply: async (p: { by: string }) => {
          const t = await svc.train(p.by);
          return { text: `Loan-loss model **v${t.version}** is trained: AUC ${t.auc.toFixed(2)} on months it never saw, its riskiest tenth of loans held ${pct(t.captured10)} of the charge-offs.${t.usable ? ` It’s a candidate: ask to put v${t.version} to work, and someone other than you approves it.` : ` That is below DI’s ${LOAN_LOSS_MIN_AUC.toFixed(2)} bar, so it won’t be used.`}`, suggestions: t.usable ? [`Put loan-loss model version ${t.version} to work`] : [] };
        },
      },
      {
        name: 'll_promote',
        description: 'Prepare putting a candidate version of the loan-loss model to work. Needs someone other than the requester to approve. Returns approval_required.',
        input: z.object({ version: z.number().int().positive().optional() }).strict(),
        run: async (a: { version?: number }, ctx) => {
          need(ctx);
          const all = await svc.models();
          const target = a.version ? all.find((x) => x.version === a.version) : all.find((x) => x.status === 'Candidate');
          if (!target || target.status === 'Not used') throw new CoreError('NOT_FOUND', a.version ? `There’s no usable loan-loss model v${a.version}.` : 'There’s no candidate version waiting. Ask me to retrain the loan-loss model first.');
          if (target.status === 'Active') throw new CoreError('INVALID', `v${target.version} is already the model in use.`);
          const cur = all.find((x) => x.status === 'Active');
          return {
            change: {
              summary: `Put loan-loss model v${target.version} to work${cur ? ` in place of v${cur.version}` : ''}`,
              changes: [
                { label: 'Model in use', before: cur ? `v${cur.version}` : 'None approved yet', after: `v${target.version}` },
                { label: 'AUC on months it never saw', before: cur ? cur.metrics.auc.toFixed(2) : '—', after: target.metrics.auc.toFixed(2) },
                { label: 'Charge-offs in its riskiest 10%', before: cur ? pct(cur.metrics.captured10) : '—', after: pct(target.metrics.captured10) },
                { label: 'Trained by', before: '—', after: target.trainedBy },
              ],
              text: `I’ll put loan-loss model **v${target.version}** to work${cur ? ` in place of v${cur.version}` : ''}. Model risk policy: someone other than the person asking approves a model before it’s used.`,
              done: `Loan-loss model v${target.version} is in use.`,
              risk: 'medium',
              secondApprover: { role: 'Someone other than the requester, such as the chief risk officer or the CEO', policy: 'Model risk management' },
              apply: { version: target.version },
            },
          };
        },
        apply: async (p: { version: number }, meta, ctx) => {
          await svc.activate(p.version, ctx.user.name, meta.approvalId);
          return { text: `Loan-loss model **v${p.version}** is in use, approved by ${ctx.user.name}.`, suggestions: ['How good is the loan-loss model?'] };
        },
      },
    ],
  };
  return spec;
}
