// The local economy where our branches are, or in any county asked about: home prices, household income and
// poverty, from the FHFA and the Census Bureau. Code writes every answer: no model decides a figure.
import { z } from 'zod';
import type { Block } from '@dinext/block-schemas';
import { CoreError } from '@dinext/di-core';
import { LocalEconomyService, MarketShareService, type CountyEconomy, type Pool } from '@dinext/tenant-db';
import { askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import { newBlockId } from './answer.ts';
import { money, readCounty } from './marketShare.ts';

// Asks about a place, not a scenario or our loans: "what if home prices fall" belongs to stress testing.
export const ECONOMY_REQUEST = /^(?!.*\b(?:what if|stress|scenarios?|shock|loans?)\b)(?=.*\b(?:econom(?:y|ic)|(?:home|house) prices?|(?:household|median) income|poverty)\b)(?=.*\b(?:county|counties|parish|local(?:ly)?|our (?:markets?|areas?))\b)/i;

const dollars = (v: number | null) => (v === null ? '—' : `$${Math.round(v).toLocaleString('en-US')}`);
const moved = (v: number | null, places = 1) => (v === null ? '—' : Math.abs(v) < 0.05 ? 'No change' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(places)}%`);
const rate = (v: number | null) => (v === null ? '—' : `${v.toFixed(1)}%`);
const rose = (v: number, places = 1) => (Math.abs(v) < 0.05 ? 'did not change' : `${v > 0 ? 'rose' : 'fell'} ${Math.abs(v).toFixed(places)}%`);
// One wording and one precision everywhere, so the table and the sentence never disagree.
const gap = (ours: number, theirs: number) => (ours / theirs - 1) * 100;
const against = (v: number) => (Math.abs(v) < 0.05 ? 'level with' : `${Math.abs(v).toFixed(1)}% ${v > 0 ? 'above' : 'below'}`);
const lastChange = (c: CountyEconomy) => c.prices.find(([year]) => year === c.priceYear)?.[1] ?? null;
const ask = (c: { county: string; state: string }) => `How is the local economy in ${c.county} County, ${c.state}?`;
const leaders = (c: { county: string; state: string }) => `Who leads deposits in ${c.county} County, ${c.state}?`;
const text = (field: string, headerName: string, width?: number) => ({ field, headerName, type: 'text' as const, ...(width ? { width } : {}) });
const list = (parts: string[]) => (parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** What makes a county weak beside its state: income a tenth or more below, or poverty three points or more above. */
function weakness(c: CountyEconomy, state: CountyEconomy | null | undefined) {
  const income = c.income !== null && state?.income ? gap(c.income, state.income) : null;
  const poorer = c.poverty !== null && state?.poverty !== null && state?.poverty !== undefined ? c.poverty - state.poverty : null;
  const says = [...(income !== null && income <= -10 ? [`household income is ${against(income)} the state’s`] : []), ...(poorer !== null && poorer >= 3 ? [`poverty is ${rate(c.poverty)} against the state’s ${rate(state!.poverty)}`] : [])];
  return { says, score: Math.max(-(income ?? 0), (poorer ?? 0) * 3) };
}

export function localEconomyModule(deps: { pool: Pool }): ModuleSpec {
  const economy = new LocalEconomyService(deps.pool);
  const market = new MarketShareService(deps.pool);
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('economy')) throw new CoreError('NO_ACCESS', 'Local economy figures are not part of your access.');
  };
  const NOT_LOADED = { text: 'The county price and income data is not loaded for this institution yet.' };
  const below = (spec: ModuleSpec, runId: string, c: CountyEconomy): Block => ({
    id: newBlockId('eco'),
    type: 'text',
    version: '1.0.0',
    provenance: { agent: spec.agent, runId, operations: ['economy.note'], sources: spec.sources },
    freshness: { kind: 'none' },
    data: { markdown: `Home prices: FHFA county index (an early-stage series, from conforming mortgages), through ${c.priceYear}. Income and poverty: Census, ${c.incomeYear}. Jobs and unemployment are not included yet.` },
  });
  /** Our counties at the latest June 30, largest balance first. */
  const ourCounties = async () => {
    const years = await market.years();
    return years ? (await market.ours()).filter((o) => o.year === years.latest).sort((a, b) => b.deposits - a.deposits) : [];
  };

  const oursAnswer = async (spec: ModuleSpec, ctx: ModuleContext) => {
    const ours = await ourCounties();
    if (!ours.length) return { text: 'DI does not have the counties our branches sit in. You can ask about any county, such as “How is the local economy in King County, WA?”.' };
    const found: (CountyEconomy & { deposits: number })[] = [];
    for (const o of ours) {
      const rows = await economy.named(o.county);
      if (!rows) return NOT_LOADED;
      const row = rows.find((r) => r.state === o.state);
      if (row) found.push({ ...row, deposits: o.deposits });
    }
    if (!found.length) return { text: 'There are no price or income figures for the counties our branches sit in.' };
    const states = new Map<string, CountyEconomy | null>();
    for (const c of found) if (!states.has(c.state)) states.set(c.state, await economy.state(c.state));
    const year = found[0]!.priceYear;
    const all = found.length === 1 ? 'our county' : `all ${found.length} of our counties`;

    // The weak spot comes first; only when there is none does the answer say the counties are doing well.
    const weak = found.map((c) => ({ c, ...weakness(c, states.get(c.state)) })).filter((w) => w.says.length).sort((a, b) => b.score - a.score);
    const ahead = found.every((c) => {
      const s = states.get(c.state);
      return c.income !== null && c.poverty !== null && !!s?.income && s.poverty !== null && c.income >= s.income && c.poverty <= s.poverty;
    });
    const verdict = weak.length
      ? `**${weak[0]!.c.county} County** is our weak spot: ${list(weak[0]!.says)}. We hold ${money(weak[0]!.c.deposits)} of deposits there.${weak.length > 1 ? ` ${list(weak.slice(1).map((w) => `${w.c.county} County`))} ${weak.length > 2 ? 'are' : 'is'} also behind the state.` : ''}`
      : ahead
        ? `${found.length === 1 ? 'Our county is' : `All ${found.length} of our counties are`} at or above the state on income and at or below it on poverty.`
        : 'None of our counties is far behind the state on income or poverty.';
    const priced = found.flatMap((c) => { const v = lastChange(c); return v === null ? [] : [{ c, v }]; }).sort((a, b) => a.v - b.v);
    const low = priced[0];
    const high = priced.at(-1);
    const fell = priced.filter((p) => p.v <= -0.05);
    const prices = !low || !high
      ? ''
      : fell.length
        ? `Home prices fell in ${fell.length} of our ${priced.length} counties in ${year}, most in **${low.c.county} County** (${moved(low.v)}).`
        : priced.length === 1
          ? `Home prices in ${low.c.county} County ${rose(low.v)} in ${year}.`
          // "Did not fall in all 3" would read as "fell in some", so say "rose" or "any".
          : low.v >= 0.05
            ? `Home prices rose in ${priced.length === found.length ? all : `the ${priced.length} with figures`} in ${year}: ${moved(low.v)} to ${moved(high.v)}.`
            : `Home prices did not fall in any of ${priced.length === found.length ? `our ${found.length} counties` : `the ${priced.length} with figures`} in ${year}: ${moved(low.v)} to ${moved(high.v)}.`;

    const one = states.size === 1 ? [...states.values()][0] : null;
    const rows = found.map((c) => {
      const s = states.get(c.state)?.income;
      return { county: `${c.county}, ${c.state}`, deposits: money(c.deposits), income: dollars(c.income), versus: c.income !== null && s ? moved(gap(c.income, s)) : '—', one: moved(lastChange(c)), five: moved(c.fiveYear, 0), poverty: rate(c.poverty) };
    });
    // The state's own row, so each county's poverty has something beside it.
    if (one) rows.push({ county: `${found[0]!.state} (state)`, deposits: '—', income: dollars(one.income), versus: '—', one: '—', five: '—', poverty: rate(one.poverty) });
    const stateHead = states.size === 1 ? `Income vs ${found[0]!.state}` : 'Income vs state';
    const table = moduleTable(spec, 'Local economy where our branches are', ctx.runId, 'economy.ours', [text('county', 'County', 121), text('deposits', 'Our deposits', 80), text('income', 'Household income', 96), text('versus', stateHead, 80), text('one', `Home prices, ${year}`, 82), text('five', 'Home prices, 5 years', 82), text('poverty', 'Poverty rate', 72)], rows, `${year}-12-31`);
    return {
      text: [verdict, prices].filter(Boolean).join(' '),
      blocks: [withRowActions(table, found.map((c) => ({ link: askLink(ask(c)) }))), below(spec, ctx.runId, found[0]!)],
      suggestions: [...(weak.length ? [ask(weak[0]!.c), leaders(weak[0]!.c)] : found.slice(0, 2).map(ask)), 'What is our deposit market share?'],
    };
  };

  const countyAnswer = async (spec: ModuleSpec, ctx: ModuleContext, a: { county: string; state?: string }) => {
    const rows = await economy.named(a.county);
    if (!rows) return NOT_LOADED;
    if (!rows.length) return { text: `There are no price or income figures for a county called “${a.county}”.` };
    const ours = await ourCounties();
    let pick = a.state ? rows.filter((r) => r.state === a.state) : rows;
    if (!a.state && pick.length > 1) {
      const home = new Set(ours.map((o) => o.state));
      const near = pick.filter((r) => home.has(r.state));
      if (near.length !== 1) return { text: `There are ${rows.length} counties called ${rows[0]!.county}. Which state?`, suggestions: rows.slice(0, 3).map(ask) };
      pick = near;
    }
    const c = pick[0];
    if (!c) return { text: `There are no price or income figures for ${a.county} County, ${a.state}.` };
    const state = await economy.state(c.state);
    const mine = ours.find((o) => o.county === c.county && o.state === c.state);
    const income = c.income === null ? '' : `Median household income is **${dollars(c.income)}**${state?.income ? `, ${against(gap(c.income, state.income))} the state’s ${dollars(state.income)}` : ''}.`;
    const poverty = c.poverty === null ? '' : `The poverty rate is ${rate(c.poverty)}${state?.poverty ? ` (state ${rate(state.poverty)})` : ''}.`;
    const one = lastChange(c);
    const prices = one === null ? '' : `Home prices ${rose(one)} in ${c.priceYear}${c.fiveYear === null ? '' : ` and ${Math.abs(c.fiveYear) < 0.05 ? 'did not change' : rose(c.fiveYear, 0)} over five years`}.`;
    // The same five years the total covers.
    const years = c.prices.filter(([year]) => year > c.priceYear - 5);
    const byYear = years.length > 1 ? `By year: ${years.map(([year, change]) => `${year} ${moved(change)}`).join(', ')}.` : '';
    return {
      text: [`**${c.county} County, ${c.state}.**`, income, poverty, prices, byYear, mine ? `We hold ${money(mine.deposits)} of deposits there.` : 'We have no branch there.'].filter(Boolean).join(' '),
      blocks: [below(spec, ctx.runId, c)],
      suggestions: [leaders(c), 'How is the local economy in our counties?'],
    };
  };

  const spec: ModuleSpec = {
    id: 'economy',
    prefix: 'economy',
    agent: 'Local Economy',
    request: ECONOMY_REQUEST,
    exact: ECONOMY_REQUEST,
    complete: true,
    noAccess: 'Local economy figures are for leadership, branch managers and analysts.',
    sources: [
      { kind: 'table', label: 'FHFA county house price index', ref: 'table:cty_economy' },
      { kind: 'table', label: 'Census income and poverty estimates', ref: 'table:cty_economy' },
    ],
    prompt: () => 'Local economy answers are read from the request by code.',
    plan: (said) => {
      const at = readCounty(said);
      return at ? { tool: 'economy_county', args: at } : { tool: 'economy_ours', args: {} };
    },
    tools: [
      {
        name: 'economy_ours',
        description: 'Home prices and household income in the counties our branches sit in.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          return oursAnswer(spec, ctx);
        },
      },
      {
        name: 'economy_county',
        description: 'Home prices and household income in one county.',
        input: z.object({ county: z.string(), state: z.string().length(2).optional() }).strict(),
        run: async (a: { county: string; state?: string }, ctx) => {
          need(ctx);
          return countyAnswer(spec, ctx, a);
        },
      },
    ],
  };
  return spec;
}
