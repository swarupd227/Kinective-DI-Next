// The local economy where our branches are, or in any county asked about: home prices, household income and
// poverty, from the FHFA and the Census Bureau. Code writes every answer: no model decides a figure.
import { z } from 'zod';
import type { Block } from '@dinext/block-schemas';
import { CoreError } from '@dinext/di-core';
import { LocalEconomyService, MarketShareService, type CountyEconomy, type Pool } from '@dinext/tenant-db';
import { askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import { newBlockId } from './answer.ts';
import { readCounty } from './marketShare.ts';

// Asks about a place, not a scenario or our loans: "what if home prices fall" belongs to stress testing.
export const ECONOMY_REQUEST = /^(?!.*\b(?:what if|stress|scenarios?|shock|loans?)\b)(?=.*\b(?:econom(?:y|ic)|(?:home|house) prices?|(?:household|median) income|poverty)\b)(?=.*\b(?:county|counties|parish|local(?:ly)?|our (?:markets?|areas?))\b)/i;

const dollars = (v: number | null) => (v === null ? '—' : `$${Math.round(v).toLocaleString('en-US')}`);
const moved = (v: number | null) => (v === null ? '—' : Math.abs(v) < 0.05 ? 'No change' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`);
const rate = (v: number | null) => (v === null ? '—' : `${v.toFixed(1)}%`);
const rose = (v: number) => (Math.abs(v) < 0.05 ? 'did not change' : `${v > 0 ? 'rose' : 'fell'} ${Math.abs(v).toFixed(1)}%`);
const against = (ours: number, theirs: number) => (Math.abs(ours / theirs - 1) < 0.005 ? 'level with' : `${Math.round(Math.abs(ours / theirs - 1) * 100)}% ${ours > theirs ? 'above' : 'below'}`);
const lastChange = (c: CountyEconomy) => c.prices.find(([year]) => year === c.priceYear)?.[1] ?? null;
const ask = (c: { county: string; state: string }) => `How is the local economy in ${c.county} County, ${c.state}?`;
const text = (field: string, headerName: string, width?: number) => ({ field, headerName, type: 'text' as const, ...(width ? { width } : {}) });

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
    data: { markdown: `Home prices: the FHFA county index, which FHFA calls developmental, from mortgages Fannie Mae and Freddie Mac bought or guaranteed, through ${c.priceYear}. Income and poverty: Census Bureau estimates for ${c.incomeYear}.` },
  });

  const oursAnswer = async (spec: ModuleSpec, ctx: ModuleContext) => {
    const years = await market.years();
    const ours = years ? (await market.ours()).filter((o) => o.year === years.latest).sort((a, b) => b.deposits - a.deposits) : [];
    if (!ours.length) return { text: 'DI does not have the counties our branches sit in. You can ask about any county, such as “How is the local economy in King County, WA?”.' };
    const found: CountyEconomy[] = [];
    for (const o of ours) {
      const rows = await economy.named(o.county);
      if (!rows) return NOT_LOADED;
      const row = rows.find((r) => r.state === o.state);
      if (row) found.push(row);
    }
    if (!found.length) return { text: 'There are no price or income figures for the counties our branches sit in.' };
    const states = new Map<string, CountyEconomy | null>();
    for (const c of found) if (!states.has(c.state)) states.set(c.state, await economy.state(c.state));
    const year = found[0]!.priceYear;
    const priced = found.flatMap((c) => { const v = lastChange(c); return v === null ? [] : [{ c, v }]; }).sort((a, b) => a.v - b.v);
    const low = priced[0];
    const high = priced.at(-1);
    const fell = priced.filter((p) => p.v <= -0.05);
    const prices = !low || !high
      ? ''
      : fell.length
        ? `Home prices fell in ${fell.length} of our ${priced.length} counties in ${year}, most in **${low.c.county} County** (${moved(low.v)}).`
        : priced.length > 1
          ? `Home prices did not fall in any of our ${priced.length} counties in ${year}: from **${moved(low.v)}** in ${low.c.county} County to **${moved(high.v)}** in ${high.c.county} County.`
          : `Home prices in ${low.c.county} County ${rose(low.v)} in ${year}.`;
    const paid = found.filter((c) => c.income !== null).sort((a, b) => a.income! - b.income!);
    const state = states.size === 1 ? [...states.values()][0] : null;
    const income = paid.length > 1
      ? `Median household income runs from **${dollars(paid[0]!.income)}** in ${paid[0]!.county} County to **${dollars(paid.at(-1)!.income)}** in ${paid.at(-1)!.county} County${state?.income ? `; the state’s is ${dollars(state.income)}` : ''}.`
      : '';
    const stateHead = states.size === 1 ? `Income vs ${found[0]!.state}` : 'Income vs state';
    const table = moduleTable(spec, 'Local economy where our branches are', ctx.runId, 'economy.ours', [text('county', 'County', 121), text('income', 'Household income', 100), text('versus', stateHead, 88), text('one', `Home prices, ${year}`, 92), text('five', 'Home prices, 5 years', 92), text('poverty', 'Poverty rate', 80)],
      found.map((c) => {
        const s = states.get(c.state)?.income;
        return { county: `${c.county}, ${c.state}`, income: dollars(c.income), versus: c.income !== null && s ? moved((c.income / s - 1) * 100) : '—', one: moved(lastChange(c)), five: moved(c.fiveYear), poverty: rate(c.poverty) };
      }), `${year}-12-31`);
    return {
      text: [prices, income].filter(Boolean).join(' '),
      blocks: [withRowActions(table, found.map((c) => ({ link: askLink(ask(c)) }))), below(spec, ctx.runId, found[0]!)],
      suggestions: [...found.slice(0, 2).map(ask), 'What is our deposit market share?'],
    };
  };

  const countyAnswer = async (spec: ModuleSpec, ctx: ModuleContext, a: { county: string; state?: string }) => {
    const rows = await economy.named(a.county);
    if (!rows) return NOT_LOADED;
    if (!rows.length) return { text: `There are no price or income figures for a county called “${a.county}”.` };
    let pick = a.state ? rows.filter((r) => r.state === a.state) : rows;
    if (!a.state && pick.length > 1) {
      const home = new Set((await market.ours()).map((o) => o.state));
      const near = pick.filter((r) => home.has(r.state));
      if (near.length !== 1) return { text: `There are ${rows.length} counties called ${rows[0]!.county}. Which state?`, suggestions: rows.slice(0, 3).map(ask) };
      pick = near;
    }
    const c = pick[0];
    if (!c) return { text: `There are no price or income figures for ${a.county} County, ${a.state}.` };
    const state = await economy.state(c.state);
    const one = lastChange(c);
    const prices = one === null ? '' : `Home prices ${rose(one)} in ${c.priceYear}${c.fiveYear === null ? '' : `, and ${rose(c.fiveYear)} over five years`}.`;
    const income = c.income === null ? '' : `Median household income is **${dollars(c.income)}**${state?.income ? `, ${against(c.income, state.income)} the state’s ${dollars(state.income)}` : ''}.`;
    const poverty = c.poverty === null ? '' : `The poverty rate is ${rate(c.poverty)}${state?.poverty ? ` (state ${rate(state.poverty)})` : ''}.`;
    const table = moduleTable(spec, `Home prices in ${c.county} County, ${c.state}`, ctx.runId, 'economy.county', [text('year', 'Year'), text('change', 'Change in home prices')], [...c.prices].reverse().map(([year, change]) => ({ year: String(year), change: moved(change) })), `${c.priceYear}-12-31`);
    return {
      text: [`**${c.county} County, ${c.state}.**`, prices, income, poverty].filter(Boolean).join(' '),
      blocks: [...(c.prices.length ? [table] : []), below(spec, ctx.runId, c)],
      suggestions: ['How is the local economy in our counties?', 'What is our deposit market share?'],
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
