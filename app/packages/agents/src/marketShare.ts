// Deposit market share: our share of bank deposits in the counties our branches sit in, and who leads any
// county in the country, from the FDIC's Summary of Deposits. Code writes every answer: no model decides
// a figure. The FDIC counts banks and savings institutions only, so credit unions are not in the totals.
import { z } from 'zod';
import type { Block } from '@dinext/block-schemas';
import { CoreError } from '@dinext/di-core';
import { MarketShareService, STATES, type BankInCounty, type OursInCounty, type Pool } from '@dinext/tenant-db';
import { askLink, moduleTable, withRowActions, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import { newBlockId } from './answer.ts';

export const MARKET_REQUEST = /^(?!.*\b(?:loans?|mortgages?|lending)\b).*?(?:\bdeposit (?:market )?share\b|\bmarket share\b|\bshare of (?:the )?(?:local |county )?(?:bank )?deposits\b|\bwho (?:leads|holds|has)(?: the)?(?: most)? (?:in )?deposits\b|\bdeposit leaders\b|\bwho leads\b.*\b(?:county|parish)\b)/i;

/** The county and state a request names, if it names one: "in King County, WA", "in Cook County Illinois". */
export function readCounty(said: string): { county: string; state?: string } | null {
  const m = /\b(?:in|for|of)\s+((?:[A-Z][A-Za-z.'-]*\s*){1,4}?)\s*\b(?:[Cc]ounty|[Pp]arish)\b,?\s*([^?.!]*)/.exec(said);
  if (!m) return null;
  const rest = m[2]!.trim();
  const code = /^([A-Z]{2})\b/.exec(rest)?.[1];
  // The longest name first, so West Virginia is not read as Virginia.
  const named = Object.entries(STATES)
    .sort((a, b) => b[1].length - a[1].length)
    .find(([, name]) => rest.toLowerCase().startsWith(name.toLowerCase()))?.[0];
  const state = named ?? (code && STATES[code] ? code : undefined);
  return { county: m[1]!.trim(), ...(state ? { state } : {}) };
}

export interface Ranked {
  cert: string;
  name: string;
  branches: number;
  deposits: number;
  share: number;
}

/** The banks in a county at one June 30, largest first, with their share. `extra` is money not in the FDIC's count (ours). */
export function rank(rows: BankInCounty[], year: number, extra = 0): { banks: Ranked[]; total: number } {
  const then = rows.filter((r) => r.year === year);
  const total = then.reduce((n, r) => n + r.deposits, 0) + extra;
  const banks = then.map((r) => ({ cert: r.cert, name: r.name, branches: r.branches, deposits: r.deposits, share: total ? (r.deposits / total) * 100 : 0 })).sort((a, b) => b.deposits - a.deposits);
  return { banks, total };
}

export const shortName = (name: string) => name.replace(/,? National Association$/i, '');
export const money = (v: number) => (v >= 1e9 ? `$${(v / 1e9).toFixed(v >= 1e11 ? 0 : 1)}B` : `$${(v / 1e6).toFixed(0)}M`);
// One decimal throughout, and a share too small to show says so rather than reading as nothing.
export const percent = (v: number) => (v > 0 && v < 0.05 ? '<0.1%' : `${v.toFixed(1)}%`);
export const points = (v: number | null) => (v === null ? '—' : Math.abs(v) < 0.05 ? 'No change' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} pts`);
const text = (field: string, headerName: string, width?: number) => ({ field, headerName, type: 'text' as const, ...(width ? { width } : {}) });
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const list = (parts: string[]) => (parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
const ask = (county: string, state: string) => `Who leads deposits in ${county} County, ${state}?`;

export function marketShareModule(deps: { pool: Pool; institutionType?: 'credit_union' | 'bank' }): ModuleSpec {
  const service = new MarketShareService(deps.pool);
  // The FDIC counts banks only, so a credit union's share is of banks and itself, never of the whole market.
  const bank = deps.institutionType === 'bank';
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('market')) throw new CoreError('NO_ACCESS', 'Deposit market share is not part of your access.');
  };
  const NOT_LOADED = { text: 'The FDIC’s deposit data is not loaded for this institution yet.' };
  const note = (year: number) => `Deposits at June 30, ${year}. Bank figures are the FDIC’s Summary of Deposits, which leaves out credit unions.`;
  const below = (spec: ModuleSpec, runId: string, markdown: string): Block => ({ id: newBlockId('mkt'), type: 'text', version: '1.0.0', provenance: { agent: spec.agent, runId, operations: ['market.note'], sources: spec.sources }, freshness: { kind: 'none' }, data: { markdown } });
  /** The first June 30 we hold a balance for in any of these counties, which every change is measured from. */
  const baseYearOf = (ours: OursInCounty[], years: { latest: number; first: number }) => ours.reduce((y, o) => (o.year >= years.first && o.year < y ? o.year : y), years.latest);

  const oursAnswer = async (spec: ModuleSpec, ctx: ModuleContext) => {
    const years = await service.years();
    if (!years) return NOT_LOADED;
    const ours = await service.ours();
    const now = ours.filter((o) => o.year === years.latest).sort((a, b) => b.deposits - a.deposits);
    if (!now.length) return { text: `DI does not have our branches’ counties and balances at June 30, ${years.latest}. You can ask about any county, such as “Who leads deposits in King County, WA?”.` };
    const baseYear = baseYearOf(ours, years);
    const found: (OursInCounty & { share: number; change: number | null; total: number; old: { ours: number; total: number } | null; leader: Ranked | undefined; place: number; banks: number })[] = [];
    for (const o of now) {
      const rows = await service.county(o.county, o.state);
      const today = rank(rows, years.latest, o.deposits);
      const before = ours.find((b) => b.year === baseYear && b.county === o.county && b.state === o.state);
      const share = (o.deposits / today.total) * 100;
      const old = baseYear < years.latest && before ? { ours: before.deposits, total: rank(rows, baseYear, before.deposits).total } : null;
      found.push({ ...o, share, total: today.total, old, change: old ? share - (old.ours / old.total) * 100 : null, leader: today.banks[0], place: today.banks.filter((b) => b.deposits > o.deposits).length + 1, banks: today.banks.length + 1 });
    }
    const mine = sum(found.map((f) => f.deposits));
    const market = sum(found.map((f) => f.total));
    const share = (mine / market) * 100;
    const where = found.length === 1 ? `in ${found[0]!.county} County, ${found[0]!.state}` : `across our ${found.length} counties`;
    const lead = bank
      ? `We hold **${percent(share)}** of bank deposits ${where}: ${money(mine)} of ${money(market)}.`
      : `Among banks and us (credit unions aren’t in the FDIC’s figures), we hold **${percent(share)}** of deposits ${where}: ${money(mine)} of ${money(market)}.`;
    const byShare = [...found].sort((a, b) => b.share - a.share);
    const spread = found.length > 1 ? `Our share is highest in **${byShare[0]!.county} County** (${percent(byShare[0]!.share)}) and lowest in **${byShare.at(-1)!.county} County** (${percent(byShare.at(-1)!.share)}).` : '';
    const measured = found.filter((f) => f.change !== null);
    const fell = measured.filter((f) => f.change! <= -0.05).sort((a, b) => a.change! - b.change!);
    const moved = !measured.length
      ? ''
      : !fell.length
        ? `Our share has not fallen ${found.length === 1 ? '' : 'in any of them '}since ${baseYear}.`
        : fell.length === 1 && found.length > 1
          ? `**${fell[0]!.county} County** is the only one where our share fell since ${baseYear} (${points(fell[0]!.change)}).`
          : `Our share fell since ${baseYear} in ${list(fell.map((f) => `${f.county} County (${points(f.change)})`))}.`;
    const changeHead = baseYear < years.latest ? `Change since ${baseYear}` : 'Change';
    const table = moduleTable(spec, 'Our deposit share by county', ctx.runId, 'market.ours', [text('county', 'County', 121), text('deposits', 'Our deposits', 80), text('share', 'Our share', 70), text('change', changeHead, 88), text('place', bank ? 'Our rank' : 'Rank vs banks', 72), text('leader', 'Leader (share)', 232)],
      found.map((f) => ({ county: `${f.county}, ${f.state}`, deposits: money(f.deposits), share: percent(f.share), change: points(f.change), place: `${f.place} of ${f.banks}`, leader: f.leader ? `${shortName(f.leader.name)} (${percent(f.leader.share)})` : '—' })), `${years.latest}-06-30`);
    return {
      text: [lead, spread, moved].filter(Boolean).join(' '),
      blocks: [
        withRowActions(table, found.map((f) => ({ link: askLink(ask(f.county, f.state)) }))),
        below(spec, ctx.runId, `${note(years.latest)} Our balances are demo data, and the counties our branches sit in are assumed for the demo.`),
      ],
      suggestions: found.slice(0, 3).map((f) => ask(f.county, f.state)),
    };
  };

  const countyAnswer = async (spec: ModuleSpec, ctx: ModuleContext, a: { county: string; state?: string }) => {
    const years = await service.years();
    if (!years) return NOT_LOADED;
    const ours = await service.ours();
    const found = await service.statesWith(a.county);
    if (!found.length) return { text: `The FDIC lists no bank branch in a county called “${a.county}”.` };
    let state = a.state;
    if (!state) {
      const home = found.filter((f) => ours.some((o) => o.state === f.state));
      const pick = found.length === 1 ? found : home;
      if (pick.length !== 1) return { text: `There are ${found.length} counties called ${found[0]!.county}. Which state?`, suggestions: found.slice(0, 3).map((f) => ask(f.county, f.state)) };
      state = pick[0]!.state;
    }
    const county = found.find((f) => f.state === state)?.county;
    if (!county) return { text: `The FDIC lists no bank branch in ${a.county} County, ${state}.` };
    const rows = await service.county(county, state);
    const here = ours.filter((o) => o.county === county && o.state === state);
    const mine = here.find((o) => o.year === years.latest);
    // Where we have branches, banks' change is measured over the same years as ours.
    const from = mine ? baseYearOf(here, years) : years.first;
    const mineThen = here.find((o) => o.year === from)?.deposits;
    const today = rank(rows, years.latest, mine?.deposits ?? 0);
    const was = from < years.latest ? rank(rows, from, mineThen ?? 0) : null;
    const since = (cert: string, share: number) => {
      const old = was?.banks.find((b) => b.cert === cert);
      return old ? share - old.share : null;
    };
    const leader = today.banks[0];
    if (!leader) return { text: `The FDIC lists no deposits in ${county} County, ${state} at June 30, ${years.latest}.` };
    const mover = today.banks.flatMap((b) => { const d = since(b.cert, b.share); return d === null ? [] : [{ b, d }]; }).sort((x, y) => y.d - x.d)[0];
    const listed = today.banks.slice(0, 10).map((b, i) => ({ place: String(i + 1), bank: shortName(b.name), branches: String(b.branches), deposits: money(b.deposits), share: percent(b.share), change: points(since(b.cert, b.share)) }));
    if (mine) {
      const at = today.banks.filter((b) => b.deposits > mine.deposits).length;
      const usShare = (mine.deposits / today.total) * 100;
      const oldShare = was?.total && mineThen !== undefined ? (mineThen / was.total) * 100 : null;
      const row = { place: String(at + 1), bank: 'Us', branches: String(mine.branches), deposits: money(mine.deposits), share: percent(usShare), change: points(oldShare === null ? null : usShare - oldShare) };
      if (at >= 10) listed.push(row);
      else {
        listed.splice(at, 0, row);
        listed.forEach((r, i) => (r.place = String(i + 1)));
      }
    }
    const table = moduleTable(spec, `Deposits in ${county} County, ${state}`, ctx.runId, 'market.county', [text('place', 'Rank'), text('bank', 'Bank'), text('branches', 'Branches'), text('deposits', 'Deposits'), text('share', 'Share'), text('change', was ? `Change since ${from}` : 'Change')], listed, `${years.latest}-06-30`);
    const held = mine ? `in deposits held by ${today.banks.length} banks and us` : `in bank deposits across ${today.banks.length} banks`;
    return {
      text: [
        `**${shortName(leader.name)}** leads ${county} County, ${state} with **${percent(leader.share)}** of ${money(today.total)} ${held}.`,
        mover && mover.d >= 0.05 ? `${shortName(mover.b.name)} gained the most share since ${from}, ${points(mover.d)}.` : '',
        mine ? `We are at **${percent((mine.deposits / today.total) * 100)}**.` : 'We have no branch there.',
      ].filter(Boolean).join(' '),
      blocks: [table, below(spec, ctx.runId, `${note(years.latest)} Deposits count where a bank books them, so head-office branches can make a bank look larger in its home county.`)],
      suggestions: ['What is our deposit market share?'],
    };
  };

  const spec: ModuleSpec = {
    id: 'market',
    prefix: 'market',
    agent: 'Market Share',
    request: MARKET_REQUEST,
    exact: MARKET_REQUEST,
    complete: true,
    noAccess: 'Deposit market share is for leadership, branch managers and analysts.',
    sources: [{ kind: 'table', label: 'FDIC Summary of Deposits', ref: 'table:sod_county' }],
    prompt: () => 'Market share answers are read from the request by code.',
    plan: (said) => {
      const at = readCounty(said);
      return at ? { tool: 'market_county', args: at } : { tool: 'market_ours', args: {} };
    },
    tools: [
      {
        name: 'market_ours',
        description: 'Our share of bank deposits in each county our branches sit in.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          return oursAnswer(spec, ctx);
        },
      },
      {
        name: 'market_county',
        description: 'The banks holding the most deposits in a county.',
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
