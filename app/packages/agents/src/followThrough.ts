// Did it work? (persona review F4, E3): after loans go to the collections team or retention calls are
// made, DI says what happened next, from the builds since. Before a build has run since the action,
// it says so rather than reporting a result.
import { z } from 'zod';
import { CoreError, CURED_UNDER_DAYS, type FollowThroughService } from '@dinext/di-core';
import { aboutPeople, moduleTable, type ModuleContext, type ModuleSpec, type ModuleWork } from './moduleAgent.ts';

export const COLLECTIONS_RESULT = /\b(?:did|has|have) (?:the )?collections? (?:work|worked|help|helped)\b|\bhow (?:are|is) (?:the )?loans? (?:we|I) sent to collections\b|\bloans? (?:we|I) sent to collections\b|\bcollections? results?\b|\bdid (?:it|that|they) cure\b/i;
// Asking how retention calls turned out, however it is put. Asking to create or list them isn't this.
const CALLS = '(?:(?:the|our|those|these|my) )?retention calls?';
export const RENEWAL_RESULT = new RegExp(
  [
    `\\b(?:did|do|does|have|has) ${CALLS} (?:(?:actually|really) )?(?:work(?:ed|ing)?|help(?:ed)?|pa(?:y|id) off|ma(?:ke|de) (?:a|any) difference|succeed(?:ed)?)\\b`,
    `\\b(?:are|were|is|was) ${CALLS} (?:(?:actually|really) )?(?:effective|successful|a success|working|helping|paying off|worth(?: it| doing| the effort)?)\\b`,
    `\\bhow (?:effective|successful) (?:are|were|is|was|have been) ${CALLS}\\b`,
    `\\bhow (?:did|have|are|were) ${CALLS} (?:go(?:ne|ing)?|do(?:ne|ing)?|perform(?:ed|ing)?|turn(?:ed)? out|work(?:ed|ing)?)\\b`,
    `\\bdid (?:the|our|those) (?:retention )?calls? keep (?:the money|the deposits|them|members|customers)\\b`,
    '\\bhow many (?:certificates|CDs) renewed\\b',
    '\\brenewals? (?:after|from) (?:the )?(?:retention )?calls?\\b',
    `\\b(?:results?|outcomes?|effectiveness|success) of ${CALLS}\\b`,
    '\\bretention (?:call )?(?:results?|outcomes?)\\b',
  ].join('|'),
  'i',
);
const NO_ACCESS = 'Follow-through on collections and retention calls is for leaders who send them.';
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const on = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function followThroughModule(svc: FollowThroughService): ModuleSpec {
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('followthrough')) throw new CoreError('NO_ACCESS', NO_ACCESS);
  };
  const spec: ModuleSpec = {
    id: 'followthrough',
    prefix: 'ft',
    agent: 'Follow-through',
    request: new RegExp(`${COLLECTIONS_RESULT.source}|${RENEWAL_RESULT.source}`, 'i'),
    noAccess: NO_ACCESS,
    sources: [{ kind: 'table', label: 'Collections queue and loans', ref: 'table:col_outreach' }],
    prompt: ({ tenant, user, title }) => `You are the Follow-through agent inside Kinective Data Intelligence (DI) for ${tenant}. ${user} (${title}) wants to know whether an action worked.

- ft_collections: the loans sent to the collections team and where each stands now: cured, paid off, charged off or still past due.
- ft_renewals: certificates whose holders got a retention call: renewed, left, or not matured yet.`,
    plan: (t) => (RENEWAL_RESULT.test(t) ? { tool: 'ft_renewals', args: {} } : { tool: 'ft_collections', args: {} }),
    // Once a build has run since loans went to collections, the result is on the sender's day.
    today: async (ctx): Promise<ModuleWork | null> => {
      if (!ctx.modules.includes('followthrough')) return null;
      const c = await svc.collections(ctx.user.name);
      if (!c?.buildSince) return null;
      return { id: 'ft_collections', title: `${c.cured} of ${c.count} loans you sent to collections cured`, why: `Since ${on(c.sent)}: ${c.paidOff} paid off, ${c.chargedOff} charged off, ${c.still} still past due.`, badge: 'Result', ask: 'How are the loans we sent to collections doing?', weight: 65 };
    },
    tools: [
      {
        name: 'ft_collections',
        description: 'The loans sent to the collections team and where each stands at the latest build: cured, paid off, charged off or still past due.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const c = await svc.collections();
          if (!c) return { text: 'No loans have been sent to the collections team from DI yet. From the Delinquency page, “Assign the worst segment’s loans” sends them, and DI reports here what happened after each build.' };
          const table = aboutPeople(moduleTable(spec, 'Loans sent to collections, now', ctx.runId, 'ft.collections', [{ field: 'name', headerName: 'Borrower', type: 'text' }, { field: 'balance', headerName: 'Balance', type: 'currency' }, { field: 'days', headerName: 'Days past due now', type: 'number' }, { field: 'state', headerName: 'Now', type: 'text' }], c.items.slice(0, 50).map((i) => ({ name: i.name, balance: i.balance, days: i.days, state: i.state })), c.asOf), c.items.slice(0, 50).map((i) => i.partyId));
          if (!c.buildSince) return { text: `**${c.count} loans** went to the collections team${c.sent ? ` on ${on(c.sent)}` : ''}. No build has finished since, so there’s nothing to measure yet: the figures are as of ${on(c.asOf)}, the same data they were sent on. DI reports how many cured (under ${CURED_UNDER_DAYS} days past due), paid off or were charged off after the next build.`, blocks: [table] };
          return { text: `Of the **${c.count} loans** sent to collections on ${on(c.sent)}, **${c.cured} cured** (now under ${CURED_UNDER_DAYS} days past due), ${c.paidOff} paid off, ${c.chargedOff} were charged off and ${c.still} are still past due, as of ${on(c.asOf)}.`, blocks: [table], suggestions: c.still ? ['Show the largest delinquent loans to work'] : [] };
        },
      },
      {
        name: 'ft_renewals',
        description: 'Certificates whose holders got a retention call about them: how many have matured since and renewed or left, and when the next ones mature. Retention calls about anything else aren’t counted.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const r = await svc.renewals();
          if (!r) return { text: 'No retention calls about a certificate have been made from DI yet. “Create retention calls for the at-risk certificates” prepares them, and DI reports here how many renewed as each matures.' };
          const matured = r.renewed + r.left;
          const table = aboutPeople(moduleTable(spec, 'Retention calls and renewals', ctx.runId, 'ft.renewals', [{ field: 'name', headerName: 'Member', type: 'text' }, { field: 'state', headerName: 'Now', type: 'text' }, { field: 'amount', headerName: 'Amount', type: 'currency' }, { field: 'matures', headerName: 'Certificate matures', type: 'date' }, { field: 'called', headerName: 'Called', type: 'date' }], r.items.slice(0, 50).map((i) => ({ name: i.name, state: i.state, amount: i.amount, matures: i.matures, called: i.called })), r.asOf), r.items.slice(0, 50).map((i) => i.partyId));
          return {
            text: matured
              ? `Of the ${r.calls} members called about a certificate, **${matured}** have seen it mature since: **${r.renewed} renewed** (${usd(r.renewedDollars)}) and **${r.left} left**${r.left ? ` (${usd(r.leftDollars)})` : ''}.${r.pending ? ` ${r.pending} more mature later${r.nextMaturity ? `, the next on ${on(r.nextMaturity)}` : ''}.` : ''}`
              : `${r.calls} members got a retention call about a certificate, and none of those certificates has matured yet as of ${on(r.asOf)}${r.nextMaturity ? `; the first matures on ${on(r.nextMaturity)}` : ''}. DI reports renewed or left as each one matures.`,
            blocks: [table],
            sources: [{ kind: 'table', label: 'Retention calls', ref: 'table:esp_com_items' }, { kind: 'table', label: 'Certificates', ref: 'table:cdm_deposit_account' }],
          };
        },
      },
    ],
  };
  return spec;
}

