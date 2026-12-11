// Choosing your peers: the institution beside others picked by size, state or name — a credit union
// from NCUA's 5300 files, a bank from FDIC Call Report data — and saving a size or state group as its
// peers by approval. Code writes every answer and reads the request word for word: no model decides
// who is compared.
import { z } from 'zod';
import type { ChartBlock } from '@dinext/block-schemas';
import { CoreError } from '@dinext/di-core';
import { cuPeers, isDefaultPeers, PEER_GROUP_FLOOR, peerQuarter, STATES, type MarginParts, type NcuaMember, type PeerDefinition, type PeerSet, type Pool } from '@dinext/tenant-db';
import { newBlockId } from './answer.ts';
import { moduleTable, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import { besidePeers, peerHair, type ScorecardRow } from './scorecard.ts';

const NAMED_LIMIT = 5;
/** The last day of the peers' quarter: a table says what date its figures are for. */
const peersAsOf = () => {
  const [q, year] = peerQuarter().split(' ');
  return `${year}-${['03-31', '06-30', '09-30', '12-31'][Number(q!.slice(1)) - 1]}`;
};

const pct = (v: number | null, places: number) => (v === null ? '—' : `${v.toFixed(places)}%`.replace('-', '\u2212'));
const size = (v: number) => `$${(v / 1e9).toFixed(2)}B`;
const text = (field: string, headerName: string) => ({ field, headerName, type: 'text' as const });
const named = (m: NcuaMember) => `${m[1]} (${m[2]}, ${m[3]})`;
const inWords = (label: string) => label.toLowerCase().replace(/, 12 months$/, '');
const some = (items: string[]) => (items.length > 2 ? `${items.slice(0, 2).join(', ')} and ${items.length - 2} more` : items.join(' and '));

/** How many scorecard measures are in line with or better than the medians given, of those that can be judged. */
const standing = (rows: ScorecardRow[], median: (r: ScorecardRow) => number | null) => {
  const judged = rows.flatMap((r) => {
    const mid = median(r);
    return r.good === 'target' || r.actual === null || mid === null ? [] : [besidePeers(r.actual, mid, r.good, r.places)];
  });
  return { better: judged.filter((v) => v >= 0).length, judged: judged.length };
};

const SAVE = /\b(?:make|save|set|use)\b.*\b(?:our|my|the) peer group\b|\bas (?:our|my) peer group\b|\breset (?:our|the) peer group\b/i;
const SHOW = /\b(?:what|which|who)(?:'s| is| are)? (?:in )?(?:our|my) peer group\b|\bwho are our peers\b|\bshow (?:our|my|the) peer group\b/i;
const CLOSEST = /\b(?:closest|nearest|similar) (?:to us )?(?:to |in )?(?:our )?size\b|\bcredit unions (?:our|of our) size\b/i;
const NAMES = /\bcompare (?:us|ourselves|harborview|coastal) (?:with|to|against)\s+(.+?)[?.!]*$/i;
const FILTER = /\b(?:compare|look|stack up|benchmark|how do we|peer group)\b.*\bcredit unions\b|\bcredit unions (?:from|between|over|above|under|below)\b/i;
// Over time. Net worth is left to its own agent, which already follows peers on it.
const TREND = /^(?!.*\bnet worth\b)(?=.*\bpeers?\b).*\b(?:gaining|losing|gained|lost) (?:any )?ground\b|^(?!.*\bnet worth\b).*\bpeer trends?\b|^(?!.*\bnet worth\b).*\b(?:moved|changed|trended|trending|moving) (?:against|compared (?:with|to)|relative to|versus|vs\.?) (?:our )?peers\b|^(?!.*\bnet worth\b).*\b(?:against|with|to) (?:our )?peers over (?:time|the (?:last|past) (?:year|few quarters))\b/i;
// Why the margin differs from peers'.
const WHY_MARGIN = /\b(?:why|what(?:'s| is)?(?: driving| behind| explains))\b.*\b(?:margin|NIM)\b.*\bpeers?\b|\bwhy (?:have we|did we|are we) (?:lost|lose|losing) ground on (?:our )?(?:net interest )?(?:margin|NIM)\b/i;
// A bank asks about banks. Its filter needs a comparing word or a size, since banks come up in other questions.
const CLOSEST_BANKS = /\b(?:closest|nearest|similar) (?:to us )?(?:to |in )?(?:our )?size\b|\bbanks (?:our|of our) size\b/i;
const BANK_FILTER = /\b(?:compare|stack up|benchmark|peer group)\b.*\bbanks\b|\bbanks (?:between|over|above|under|below)\b|\bbanks from \$/i;

type Kind = 'credit_union' | 'bank';
const wording = (kind: Kind) => (kind === 'bank' ? { closest: CLOSEST_BANKS, filter: BANK_FILTER } : { closest: CLOSEST, filter: FILTER });

/** What the peer answers respond to, for a credit union or a bank. */
export const peersRequest = (kind: Kind) => new RegExp([SAVE, SHOW, wording(kind).closest, NAMES, wording(kind).filter, TREND, WHY_MARGIN].map((r) => r.source).join('|'), 'i');
export const PEERS_REQUEST = peersRequest('credit_union');

const MEASURE_WORDS: [RegExp, string][] = [
  [/\b(?:net interest )?margin\b|\bNIM\b/i, 'net_interest_margin'],
  [/\breturn on assets\b|\bROA\b|\bearnings\b/i, 'return_on_assets'],
  [/\befficiency\b/i, 'efficiency_ratio'],
  [/\bcharge[- ]?offs?\b/i, 'net_charge_off_ratio'],
  [/\bdelinquen/i, 'delinquency_ratio_60_plus'],
  [/\bloan[- ]to[- ](?:share|deposit)/i, 'loan_to_share_ratio'],
  [/\bloan growth\b/i, 'loan_growth'],
  [/\b(?:share|deposit) growth\b/i, 'deposit_growth'],
  [/\bmember(?:ship)? growth\b/i, 'member_growth'],
];
/** The one measure a trend question is about; none when it asks about all of them. */
export const readMeasure = (said: string) => MEASURE_WORDS.find(([r]) => r.test(said))?.[1];

const quarterOf = (end: string) => `Q${Math.ceil(Number(end.slice(5, 7)) / 3)} ${end.slice(0, 4)}`;

/** The quarter our latest figures are for, which is later than the peers' latest filings. */
const oursQuarter = (rows: ScorecardRow[]) => {
  const end = rows.find((r) => r.ends?.length)?.ends?.at(-1);
  return end ? quarterOf(end) : 'latest';
};

/** Says so when every one of a group is smaller, or larger, than we are. */
const sizeNote = (members: NcuaMember[], assets: number | null) => {
  if (!assets || !members.length) return '';
  const which = members.every((m) => m[4] < assets) ? 'smaller' : members.every((m) => m[4] > assets) ? 'larger' : '';
  return which ? ` All ${members.length} are ${which} than us (${size(assets)}).` : '';
};

const amount = (n: string, unit: string | undefined) => Number(n) * (/^m/i.test(unit ?? '') ? 1e6 : 1e9);

/** The size and state a sentence asks for. */
export function readFilter(said: string, kind: Kind = 'credit_union'): PeerDefinition {
  const d: PeerDefinition = {};
  const money = String.raw`\$?(\d+(?:\.\d+)?)\s*(billion|million|bn|b|m)?\b`;
  const range = new RegExp(String.raw`\b(?:from|between)\s+${money}\s*(?:to|and|-|–)\s*${money}`, 'i').exec(said);
  if (range) {
    d.min = amount(range[1]!, range[2] ?? range[4]);
    d.max = amount(range[3]!, range[4]);
  } else {
    const over = new RegExp(String.raw`\b(?:over|above|more than)\s+${money}`, 'i').exec(said);
    const under = new RegExp(String.raw`\b(?:under|below|less than|up to)\s+${money}`, 'i').exec(said);
    // For a credit union "over $1B" is the default group, so it needs no floor of its own.
    if (over && !(kind === 'credit_union' && amount(over[1]!, over[2]) === 1e9)) d.min = amount(over[1]!, over[2]);
    if (under) d.max = amount(under[1]!, under[2]);
  }
  // Names, not codes: "in", "or" and "me" are words. The longest first, so West Virginia is not Virginia.
  const state = Object.entries(STATES).sort((a, b) => b[1].length - a[1].length).find(([, n]) => new RegExp(String.raw`\b${n}\b`, 'i').test(said));
  if (state) d.state = state[0];
  return d;
}

/** The names a "compare us with …" sentence lists; none when it is describing a group instead. */
export function readNames(said: string): string[] {
  const rest = NAMES.exec(said.trim())?.[1];
  if (!rest || /\bcredit unions\b|\bbanks\b|\bpeers?\b|\bplan\b|\bbudget\b|\blast (year|quarter|month)\b/i.test(rest)) return [];
  return rest.split(/\s*(?:,|;|\band\b)\s*/i).map((n) => n.trim()).filter(Boolean);
}

export interface PeerDeps {
  pool: Pool;
  /** Whose peers: credit unions unless told otherwise. */
  set?: PeerSet;
  scorecard: () => Promise<ScorecardRow[]>;
  /** The institution's total assets on its latest filing, where there is one. */
  assets: () => Promise<number | null>;
}

export function peersModule(deps: PeerDeps): ModuleSpec {
  const set = deps.set ?? cuPeers;
  const bank = set.kind === 'bank';
  const { load: loadPeers, members: peerMembers, label: peerLabel, value: peerValue, stats: peerStats, margin: peerMargin, beaten: groupBeaten, trendQuarters: peerTrendQuarters, at: peerAt, sourceLine: groupSource, find: findByName, closest: closestInSize, saved: savedPeers, save: savePeerGroup } = set;
  const phrase = (d: PeerDefinition) => peerLabel(d).replace(/ in assets$/, '');
  const One = bank ? 'Bank' : 'Credit union';
  const request = peersRequest(set.kind);
  const DEMO = `Our figures are demo data; the others are ${set.filings} filings.`;
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('peers')) throw new CoreError('NO_ACCESS', 'Peer comparisons are not part of your access.');
  };

  const group = async (spec: ModuleSpec, ctx: ModuleContext, d: PeerDefinition) => {
    const members = peerMembers(d);
    const label = peerLabel(d);
    if (!members.length) return { text: `No federally insured ${set.one} matches “${label}” in ${peerQuarter()}.`, suggestions: ['What is our peer group?'] };
    if (members.length < PEER_GROUP_FLOOR) return side(spec, ctx, members, `There are only **${members.length}** ${label}, too few for a median or rank, so here they are side by side${members.length > NAMED_LIMIT ? ` (the ${NAMED_LIMIT} largest)` : ''}.`);
    const rows = await deps.scorecard();
    const ahead: string[] = [];
    const behind: string[] = [];
    const assets = await deps.assets();
    const ourQ = oursQuarter(rows);
    // A bank's Call Report has no 60-day delinquency or customer count: no row is better than a row of dashes.
    const compared = rows.filter((r) => !bank || peerStats(members, r.key));
    const found = compared.map((r) => {
      const s = peerStats(members, r.key);
      const ours = r.actual === null ? null : Number(r.actual.toFixed(r.places));
      const beats = ours === null || r.good === 'target' ? null : groupBeaten(members, r.key, ours, r.good);
      let verdict = '—';
      if (ours !== null && s && r.good === 'target') verdict = Math.abs(ours - s.median) <= 2 ? 'In line' : ours > s.median ? 'Higher' : 'Lower';
      else if (ours !== null && s && r.good !== 'target') {
        const q = besidePeers(ours, s.median, r.good, r.places);
        verdict = q > 0 ? 'Better' : q < 0 ? 'Worse' : 'In line';
        if (q) (q > 0 ? ahead : behind).push(`${inWords(r.label)} (${pct(ours, r.places)} against ${pct(s.median, r.places)})`);
      }
      return { measure: r.label, ours: pct(r.actual, r.places), median: pct(s?.median ?? null, r.places), against: beats === null ? verdict : `${verdict} (${beats}%)`, count: s ? String(s.count) : '—' };
    });
    const { better, judged } = standing(rows, (r) => peerStats(members, r.key)?.median ?? null);
    const standouts = [ahead.length ? `ahead on ${some(ahead)}` : '', behind.length ? `behind on ${some(behind)}` : ''].filter(Boolean).join('; ').replace(/^./, (c) => c.toUpperCase());
    const table = moduleTable(spec, `Against ${members.length} ${label}`, ctx.runId, 'peers.compare', [text('measure', 'Measure'), text('ours', `Ours, ${ourQ}`), text('median', `Median, ${peerQuarter()}`), text('against', 'Vs peers (% we beat)'), text('count', 'Filed')], found, peersAsOf());
    const compare = { ...table, subtitle: 'In line means within 3 in the last digit of the median, so two measures with a similar share beaten can read differently.' };
    const near = assets ? [...members].sort((a, b) => Math.abs(a[4] - assets) - Math.abs(b[4] - assets)) : members;
    const list = moduleTable(spec, members.length > 20 ? (assets ? 'The 20 closest to our size' : 'Group’s 20 largest') : 'Who is in the group', ctx.runId, 'peers.members', [text('name', One), text('place', 'City'), text('assets', 'Total assets')], near.slice(0, 20).map((m) => ({ name: m[1], place: `${m[2]}, ${m[3]}`, assets: size(m[4]) })), peersAsOf());
    const saved = await savedPeers(deps.pool);
    const same = JSON.stringify(saved.definition) === JSON.stringify(d);
    return {
      text: `Against **${members.length} ${label}** (our ${ourQ} against their ${peerQuarter()} filings, the latest), we are in line with or better than the median on **${better} of ${judged}** measures.${standouts ? ` ${standouts}.` : ''}${sizeNote(members, assets)} ${DEMO}`,
      blocks: [compare, list],
      suggestions: same ? ['What is our peer group?'] : [isDefaultPeers(d) ? 'Reset our peer group' : `Make ${phrase(d)} our peer group`, 'What is our peer group?'],
    };
  };

  // Figures side by side, one column each: for a named comparison, or a group too small to have a median.
  const side = async (spec: ModuleSpec, ctx: ModuleContext, members: NcuaMember[], lead: string) => {
    const shown = members.slice(0, NAMED_LIMIT);
    const rows = await deps.scorecard();
    const assets = await deps.assets();
    // The takeaway: where we do better than every one of them, and where worse than every one.
    const against = (way: 1 | -1) =>
      rows.flatMap((r) => {
        const { good, actual, places } = r;
        if (good === 'target' || actual === null) return [];
        return shown.every((m) => {
          const v = peerValue(m, r.key);
          return v !== null && besidePeers(actual, v, good, places) === way;
        })
          ? [inWords(r.label)]
          : [];
      });
    const them = shown.length === 1 ? 'it' : 'all of them';
    const [ahead, behind] = [against(1), against(-1)];
    const takeaway = [ahead.length ? `ahead of ${them} on ${some(ahead)}` : '', behind.length ? `behind ${them} on ${some(behind)}` : ''].filter(Boolean).join(', and ');
    const table = moduleTable(
      spec,
      'Side by side',
      ctx.runId,
      'peers.side',
      [text('measure', 'Measure'), text('ours', `Ours, ${oursQuarter(rows)}`), ...shown.map((m, i) => text(`c${i}`, m[1].slice(0, 60)))],
      [
        { measure: 'Total assets', ours: assets ? size(assets) : '—', ...Object.fromEntries(shown.map((m, i) => [`c${i}`, size(m[4])])) },
        ...rows.filter((r) => !bank || shown.some((m) => peerValue(m, r.key) !== null)).map((r) => ({ measure: r.label, ours: pct(r.actual, r.places), ...Object.fromEntries(shown.map((m, i) => [`c${i}`, pct(peerValue(m, r.key), r.places)])) })),
      ],
      peersAsOf(),
    );
    return { text: `${lead} ${shown.map(named).join('; ')}. ${takeaway ? `We are ${takeaway}. ` : ''}Theirs are ${peerQuarter()} filings, the latest; ours are ${oursQuarter(rows)}. ${DEMO}`, blocks: [table], suggestions: ['What is our peer group?'] };
  };

  // Us against the saved peer group over the quarters both have: whether we gained or lost ground.
  const trend = async (spec: ModuleSpec, ctx: ModuleContext, metric?: string) => {
    const { definition } = await savedPeers(deps.pool);
    const members = peerMembers(definition);
    const label = peerLabel(definition);
    const rows = await deps.scorecard();
    const quarters = peerTrendQuarters();
    const ours = (r: ScorecardRow, end: string) => {
      const v = r.trend[r.ends?.indexOf(end) ?? -1];
      return v === null || v === undefined ? null : Number(v.toFixed(r.places));
    };
    const shared = quarters.filter((end) => rows.some((r) => ours(r, end) !== null));
    if (shared.length < 2) return { text: 'DI has too little history of our own figures to follow them against peers.' };
    const [from, to] = [shared[0]!, shared.at(-1)!];
    const span = `${quarterOf(from)} to ${quarterOf(to)}`;
    // How far the gap to the median moved in our favor; null for a target or without both ends.
    const moved = (r: ScorecardRow) => {
      const [a, b, x, y] = [ours(r, from), ours(r, to), peerAt(members, r.key, from), peerAt(members, r.key, to)];
      if (r.good === 'target' || a === null || b === null || !x || !y) return null;
      return (r.good === 'up' ? 1 : -1) * (b - y.median - (a - x.median));
    };
    const ground = (r: ScorecardRow) => {
      const m = moved(r);
      return m === null ? '—' : m > peerHair(r.places) + 1e-9 ? 'Gained' : m < -peerHair(r.places) - 1e-9 ? 'Lost' : 'Held';
    };
    const rank = (r: ScorecardRow, end: string) => {
      const [v, at] = [ours(r, end), peerAt(members, r.key, end)];
      const n = v === null || !at || r.good === 'target' ? null : at.beats(v, r.good);
      return n === null ? '—' : `${n}%`;
    };

    const one = metric ? rows.find((r) => r.key === metric) : undefined;
    if (one) {
      const history = quarters.map((end) => ({ end, ours: ours(one, end), median: peerAt(members, one.key, end)?.median ?? null }));
      const words = inWords(one.label);
      const latest = peerAt(members, one.key, to)?.median ?? null;
      // Two-decimal ratios are talked about in basis points, the others in points.
      const size_ = (gap: number) => (one.places >= 2 ? `${Math.round(Math.abs(gap) * 100)} bp` : `${Math.abs(gap).toFixed(1)} points`);
      const side_ = (gap: number) => (Math.abs(gap) < 1e-9 ? 'level with' : `${size_(gap)} ${gap > 0 ? 'above' : 'below'}`);
      const went_ = (a: number, b: number) => (b - a > 1e-9 ? 'rose' : a - b > 1e-9 ? 'fell' : 'held');
      const has = ours(one, to) !== null;
      let lead: string;
      if (!has) {
        const now = one.actual === null ? null : Number(one.actual.toFixed(one.places));
        const gap = now === null || latest === null ? null : now - latest;
        lead = `Our ${words} is **${pct(now, one.places)}** today against a peer median of ${pct(latest, one.places)} (${quarterOf(to)})${gap === null ? '' : `, ${side_(gap)} it`}. DI has no quarterly history of ours yet, so it can’t say whether that gap is widening.`;
      } else {
        const [first, now, then] = [ours(one, from)!, ours(one, to)!, peerAt(members, one.key, from)?.median ?? null];
        const verdict = ground(one);
        lead =
          then === null || latest === null
            ? `Our ${words} was **${pct(now, one.places)}** in ${quarterOf(to)}.`
            : `Our ${words} went from ${side_(first - then)} the peer median in ${quarterOf(from)} to **${side_(now - latest)}** it in ${quarterOf(to)} (${pct(now, one.places)} against ${pct(latest, one.places)}): their median ${went_(then, latest)} while ours ${went_(first, now)}${verdict === '—' ? '' : verdict === 'Held' ? ', so we have **held** our ground' : `, so we have **${verdict.toLowerCase()} ground**`}.`;
      }
      const chart: ChartBlock = {
        id: newBlockId('cht'),
        type: 'chart',
        version: '2.0.0',
        title: has ? `${one.label}: us and the peer median` : `${one.label}: the peer median`,
        subtitle: `${members.length} ${label}${has ? `. Our figures start in ${quarterOf(from)}, so the table does too.` : ''}`.slice(0, 200),
        provenance: { agent: spec.agent, runId: ctx.runId, operations: ['peers.trend'], sources: spec.sources },
        freshness: { kind: 'nightly_build', asOf: `${peersAsOf()}T00:00:00Z` },
        a11y: { summary: `Line chart of ${words} by quarter, ${has ? 'ours and ' : ''}the peer median.` },
        data: {
          chartType: 'line',
          dataset: { dimensions: [{ name: 'x', displayName: 'Quarter', type: 'ordinal' }, ...(has ? [{ name: 'us', displayName: 'Ours (demo)' }] : []), { name: 'them', displayName: 'Peer median' }], source: history.map((h) => [quarterOf(h.end), ...(has ? [h.ours] : []), h.median]) },
          series: [...(has ? [{ name: 'Ours (demo)', encode: { x: 'x', y: 'us' } }] : []), { name: 'Peer median', encode: { x: 'x', y: 'them' } }],
          axes: { y: [{ unit: 'percent' }] },
          legend: has,
        },
      };
      // The chart keeps the peers' longer path; the table covers the quarters we can compare.
      const listed = [...history].reverse().filter((h) => !has || h.ours !== null);
      const table = moduleTable(spec, `${one.label} by quarter`, ctx.runId, 'peers.trend_quarters', [text('quarter', 'Quarter'), ...(has ? [text('ours', 'Ours')] : []), text('median', 'Their median'), ...(has && one.good !== 'target' ? [text('rank', '% we beat')] : [])], listed.map((h) => ({ quarter: quarterOf(h.end), ...(has ? { ours: pct(h.ours, one.places) } : {}), median: pct(h.median, one.places), ...(has && one.good !== 'target' ? { rank: rank(one, h.end) } : {}) })), peersAsOf());
      return { text: `${lead} Peers: ${members.length} ${label}. ${DEMO}`, blocks: [chart, table], suggestions: [...(one.key === 'net_interest_margin' ? ['Why is our margin behind peers?'] : []), 'Are we gaining or losing ground on peers?'] };
    }

    const pair = (a: string, b: string) => (a === '—' && b === '—' ? '—' : `${a} → ${b}`);
    const noHistory = (r: ScorecardRow) => ours(r, from) === null && ours(r, to) === null;
    const table = moduleTable(
      spec,
      `${span} against ${members.length} peers`,
      ctx.runId,
      'peers.trend',
      [text('measure', 'Measure'), text('ours', 'Ours'), text('median', 'Median now'), text('rank', '% we beat'), text('ground', 'Ground')],
      rows.filter((r) => !bank || peerAt(members, r.key, to)).map((r) => ({
        measure: r.label,
        ours: noHistory(r) ? (r.actual === null ? '—' : `${pct(r.actual, r.places)} today`) : pair(pct(ours(r, from), r.places), pct(ours(r, to), r.places)),
        median: pct(peerAt(members, r.key, to)?.median ?? null, r.places),
        rank: pair(rank(r, from), rank(r, to)),
        ground: r.good === 'target' ? 'Not ranked' : noHistory(r) ? 'No history' : ground(r),
      })),
      peersAsOf(),
    );
    const went = (way: string) => rows.filter((r) => ground(r) === way);
    const all = (found: ScorecardRow[]) => {
      const words = found.map((r) => inWords(r.label));
      return words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : (words[0] ?? '');
    };
    const [gained, lost, held] = [went('Gained'), went('Lost'), went('Held')];
    const judged = gained.length + lost.length + held.length;
    const verdict = gained.length > lost.length ? `Gaining ground on ${gained.length} of ${judged}.` : lost.length > gained.length ? `Losing ground on ${lost.length} of ${judged}.` : gained.length ? 'Mixed.' : 'Holding.';
    const ranks = lost.length === 1 && rank(lost[0]!, from) !== '—' ? ` (we beat ${rank(lost[0]!, from)} of peers then, ${rank(lost[0]!, to)} now)` : '';
    const parts = [gained.length ? `gained ground on ${all(gained)}` : '', held.length ? `held on ${all(held)}` : '', lost.length ? `lost ground on ${all(lost)}${ranks}` : ''].filter(Boolean);
    const sentence = parts.length > 1 ? `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}` : (parts[0] ?? '');
    const stillBehind = gained.filter((r) => besidePeers(ours(r, to), peerAt(members, r.key, to)?.median ?? null, r.good as 'up' | 'down', r.places) < 0);
    return {
      text: sentence
        ? `**${verdict}** From ${span} (the latest ${bank ? 'FDIC' : 'NCUA'} filings), against ${members.length} ${label}, we ${sentence}.${stillBehind.length ? ` In ${quarterOf(to)} we were still behind the median on ${all(stillBehind)}.` : ''}${held.length ? ' Held means our gap to the median moved by no more than 3 in the last digit.' : ''} ${DEMO}`
        : `There is nothing to judge yet from ${span}. ${DEMO}`,
      blocks: [table],
      suggestions: [lost[0] ? `How has our ${inWords(lost[0].label)} moved against peers?` : 'How has our margin moved against peers?', 'What is our peer group?'],
    };
  };

  // Our margin and the peers' average, taken apart: what we earn on loans (rate and how much we lend),
  // what the rest of the assets earn, and what we pay for money. The parts add up to the gap.
  const margin = async (spec: ModuleSpec, ctx: ModuleContext) => {
    const { definition } = await savedPeers(deps.pool);
    const members = peerMembers(definition);
    const label = peerLabel(definition);
    // The lines of our own report. A bank's margin is measured on earning assets (interest-bearing
    // balances, securities and loans), a credit union's on total assets, as each one's peers are.
    const codes = bank ? ['RCON0071', 'RCON1754', 'RCON1773', 'RCON2122', 'RIAD4010', 'RIAD4107', 'RIAD4073'] : ['010', '025B', '110', '119', '115', '350'];
    const base = bank ? 'earning assets' : 'assets';
    const [filed] = (await deps.pool.query("SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q, code, amount FROM cr_value WHERE code IN (?)", [codes])) as unknown as [{ q: string; code: string; amount: number }[]];
    const ourParts = (end: string): MarginParts | null => {
      const of = (code: string) => {
        const row = filed.find((f) => f.q === end && f.code === code);
        return row ? Number(row.amount) : null;
      };
      const earning = ['RCON0071', 'RCON1754', 'RCON1773', 'RCON2122'].map(of);
      const [assets, loans, onLoans, income, paid] = bank
        ? [earning.some((v) => v === null) ? null : earning.reduce((n, v) => n! + v!, 0), of('RCON2122'), of('RIAD4010'), of('RIAD4107'), of('RIAD4073')]
        : [of('010'), of('025B'), of('110'), of('115'), of('350')];
      if (!assets || loans === null || onLoans === null || income === null || paid === null) return null;
      // A 5300 reports interest refunded to members apart; it comes off loan interest.
      const loanInterest = onLoans - (bank ? 0 : (of('119') ?? 0));
      const annual = (v: number) => ((v * 12) / Number(end.slice(5, 7)) / assets) * 100;
      return { loanInterest: annual(loanInterest), otherInterest: annual(income - loanInterest), interestPaid: annual(paid), loans: (loans / assets) * 100 };
    };
    const both = peerTrendQuarters().filter((end) => ourParts(end) && peerMargin(members, end));
    if (!both.length) return { text: `DI has no quarter where both our ${bank ? 'Call Report' : '5300'} and the peers’ filings can be taken apart.` };
    const [from, to] = [both[0]!, both.at(-1)!];
    const split = (end: string) => {
      const [us, them] = [ourParts(end)!, peerMargin(members, end)!];
      const theirYield = them.loanInterest / them.loans;
      return {
        us,
        them,
        ourMargin: us.loanInterest + us.otherInterest - us.interestPaid,
        theirMargin: them.loanInterest + them.otherInterest - them.interestPaid,
        // In basis points of margin; plus helps us.
        parts: {
          rate: (us.loanInterest - us.loans * theirYield) * 100,
          mix: (us.loans - them.loans) * theirYield * 100,
          other: (us.otherInterest - them.otherInterest) * 100,
          cost: (them.interestPaid - us.interestPaid) * 100,
        },
      };
    };
    const [now, then] = [split(to), split(from)];
    const sign = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `\u2212${-n}` : '0');
    const bp = (n: number) => `${sign(n)} bp`;
    // Whole basis points that add up to the whole total: the rounding difference goes to the largest part.
    const whole = (x: ReturnType<typeof split>) => {
      const total = Math.round((x.ourMargin - x.theirMargin) * 100);
      const keys = ['mix', 'rate', 'other', 'cost'] as const;
      const n = Object.fromEntries(keys.map((k) => [k, Math.round(x.parts[k])])) as Record<(typeof keys)[number], number>;
      const biggest = [...keys].sort((p, q) => Math.abs(x.parts[q]) - Math.abs(x.parts[p]))[0]!;
      n[biggest] += total - keys.reduce((t, k) => t + n[k], 0);
      return { n, total };
    };
    const [nowN, thenN] = [whole(now), whole(then)];
    const yieldOf = (p: MarginParts) => (p.loanInterest / p.loans) * 100;
    const lines = [
      { key: 'mix' as const, label: `How much we lend (loans, % of ${base})`, ours: pct(now.us.loans, 1), theirs: pct(now.them.loans, 1), say: now.parts.mix < 0 ? 'lending less of our balance sheet' : 'lending more of our balance sheet', said: `we lend ${now.parts.mix < 0 ? 'less' : 'more'} of our balance sheet (loans are ${pct(now.us.loans, 1)} of ${base} against ${pct(now.them.loans, 1)})` },
      { key: 'rate' as const, label: 'What loans earn (yield on loans)', ours: pct(yieldOf(now.us), 2), theirs: pct(yieldOf(now.them), 2), say: `loans earning ${now.parts.rate < 0 ? 'less' : 'more'}`, said: `what our loans earn (${pct(yieldOf(now.us), 2)} against ${pct(yieldOf(now.them), 2)} for peers)` },
      { key: 'other' as const, label: `Investment and cash income (% of ${base})`, ours: pct(now.us.otherInterest, 2), theirs: pct(now.them.otherInterest, 2), say: `investments and cash earning ${now.parts.other < 0 ? 'less' : 'more'}`, said: `investment and cash income (${pct(now.us.otherInterest, 2)} of ${base} against ${pct(now.them.otherInterest, 2)})` },
      { key: 'cost' as const, label: `Interest we pay (% of ${base})`, ours: pct(now.us.interestPaid, 2), theirs: pct(now.them.interestPaid, 2), say: `paying ${now.parts.cost < 0 ? 'more' : 'less'} for money`, said: `what we pay for money (${pct(now.us.interestPaid, 2)} of ${base} against ${pct(now.them.interestPaid, 2)} for peers)` },
    ];
    const moved = [...lines].sort((a, b) => Math.abs(nowN.n[b.key] - thenN.n[b.key]) - Math.abs(nowN.n[a.key] - thenN.n[a.key]))[0]!;
    const span = from !== to;
    const table = {
      ...moduleTable(
        spec,
        `Where the margin gap comes from, ${quarterOf(to)}`,
        ctx.runId,
        'peers.margin',
        [text('part', 'Part'), text('ours', 'Ours'), text('theirs', 'Peer average'), text('effect', 'Effect on our margin'), ...(span ? [text('was', `Effect in ${quarterOf(from)}`), text('change', 'Change')] : [])],
        [
          ...lines.map((l) => ({ part: l.label, ours: l.ours, theirs: l.theirs, effect: bp(nowN.n[l.key]), ...(span ? { was: bp(thenN.n[l.key]), change: bp(nowN.n[l.key] - thenN.n[l.key]) } : {}) })),
          { part: 'Net interest margin (gap to the average)', ours: pct(now.ourMargin, 2), theirs: pct(now.theirMargin, 2), effect: bp(nowN.total), ...(span ? { was: bp(thenN.total), change: bp(nowN.total - thenN.total) } : {}) },
        ],
        peersAsOf(),
      ),
      subtitle: `The parts split the gap to the peer average (${pct(now.theirMargin, 2)}; ours is ${Math.abs(nowN.total)} bp ${nowN.total < 0 ? 'lower' : 'higher'}), because averages add up and medians don't. ${DEMO}`.slice(0, 200),
    };
    const median = (end: string) => peerAt(members, 'net_interest_margin', end)?.median;
    const [medNow, medThen] = [median(to), median(from)];
    const side = (v: number) => (Math.round(v) === 0 ? 'level with' : `${Math.abs(Math.round(v))} bp ${v < 0 ? 'below' : 'above'}`);
    const parts = [...lines].sort((a, b) => Math.abs(nowN.n[b.key]) - Math.abs(nowN.n[a.key])).filter((l) => nowN.n[l.key] !== 0).map((l) => `${l.say} (${bp(nowN.n[l.key])})`);
    const head = medNow === undefined
      ? `In ${quarterOf(to)} our net interest margin was ${pct(now.ourMargin, 2)}, against a peer average of ${pct(now.theirMargin, 2)}.`
      : `We're **${side((now.ourMargin - medNow) * 100)}** the peer median in ${quarterOf(to)} (${pct(now.ourMargin, 2)} against ${pct(medNow, 2)}; one bp, or basis point, is 0.01%).`;
    const since = !span || medThen === undefined || medNow === undefined ? '' : ` In ${quarterOf(from)} we were ${side((then.ourMargin - medThen) * 100)} it. Most of the change since is ${moved.said}, ${bp(nowN.n[moved.key] - thenN.n[moved.key])}.`;
    return {
      text: `${head}${since} Against the peer average the gap is ${Math.abs(nowN.total)} bp and splits into ${parts.slice(0, -1).join(', ')}${parts.length > 1 ? ' and ' : ''}${parts.at(-1) ?? 'nothing material'}. Peers: ${members.length} ${label}.`,
      blocks: [table],
      suggestions: [moved.key === 'cost' ? 'What is our cost of funds?' : moved.key === 'mix' ? 'Show loan balances by category' : 'What is our yield on assets?', 'Are we gaining or losing ground on peers?'],
    };
  };

  const spec: ModuleSpec = {
    id: 'peers',
    prefix: 'peers',
    agent: 'Peer Comparison',
    request,
    exact: request,
    complete: true,
    noAccess: `Comparing with other ${set.noun} and choosing the peer group is for leadership and analysts.`,
    sources: [{ kind: 'table', label: `${set.filings} filings`, ref: 'table:fin_benchmark' }],
    prompt: () => 'Peer comparisons are read from the request by code.',
    plan: (said) => {
      if (WHY_MARGIN.test(said)) return { tool: 'peers_margin', args: {} };
      if (TREND.test(said)) {
        const metric = readMeasure(said);
        return { tool: 'peers_trend', args: metric ? { metric } : {} };
      }
      if (SAVE.test(said)) return { tool: 'peers_save', args: /\breset\b|\ball (?:credit unions|banks)\b|\bdefault\b/i.test(said) ? {} : readFilter(said, set.kind) };
      if (SHOW.test(said)) return { tool: 'peers_show', args: {} };
      if (wording(set.kind).closest.test(said)) return { tool: 'peers_closest', args: {} };
      const names = readNames(said);
      if (names.length) return { tool: 'peers_named', args: { names } };
      return { tool: 'peers_compare', args: readFilter(said, set.kind) };
    },
    tools: [
      {
        name: 'peers_compare',
        description: `Our scorecard measures against ${set.noun} picked by size or state.`,
        input: z.object({ min: z.number().optional(), max: z.number().optional(), state: z.string().length(2).optional() }).strict(),
        run: async (a: PeerDefinition, ctx) => {
          need(ctx);
          return group(spec, ctx, a);
        },
      },
      {
        name: 'peers_margin',
        description: 'Why our net interest margin differs from the saved peer group: loan yield, how much we lend, investment income and interest paid.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          return margin(spec, ctx);
        },
      },
      {
        name: 'peers_trend',
        description: 'Whether we gained or lost ground on the saved peer group over recent quarters, for all measures or one.',
        input: z.object({ metric: z.string().max(40).optional() }).strict(),
        run: async (a: { metric?: string }, ctx) => {
          need(ctx);
          return trend(spec, ctx, a.metric);
        },
      },
      {
        name: 'peers_named',
        description: `Our scorecard measures beside named ${set.noun}.`,
        input: z.object({ names: z.array(z.string().min(2).max(80)).min(1).max(8) }).strict(),
        run: async (a: { names: string[] }, ctx) => {
          need(ctx);
          await loadPeers(deps.pool);
          const chosen: NcuaMember[] = [];
          const unsure: string[] = [];
          for (const n of a.names) {
            const found = findByName(n);
            if (found.length === 1) chosen.push(found[0]!);
            else if (!found.length) unsure.push(`I found no ${set.one} called “${n}”.`);
            else unsure.push(`“${n}” could be ${found.slice(0, 4).map(named).join('; ')}${found.length > 4 ? ` or ${found.length - 4} more` : ''}. Give its full name.`);
          }
          if (unsure.length) return { text: unsure.join(' ') };
          return side(spec, ctx, chosen, `Here we are beside the ${chosen.length === 1 ? 'one you named' : `${Math.min(chosen.length, NAMED_LIMIT)} you named`}:`);
        },
      },
      {
        name: 'peers_closest',
        description: `The ${set.noun} nearest our total assets, side by side.`,
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const assets = await deps.assets();
          if (!assets) return { text: 'DI has no filed total assets for us to measure size against.' };
          await loadPeers(deps.pool);
          return side(spec, ctx, closestInSize(assets, 4), `Nearest our ${size(assets)} of assets:`);
        },
      },
      {
        name: 'peers_show',
        description: 'The saved peer group.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const saved = await savedPeers(deps.pool);
          const members = peerMembers(saved.definition);
          return {
            text: `Our peer group is **${members.length} ${peerLabel(saved.definition)}** (${peerQuarter()}, ${set.filings} data)${saved.savedBy ? `, saved by ${saved.savedBy}` : ', DI’s default'}. The scorecard and ${bank ? 'loan-loss' : 'net worth'} answers measure against its medians.`,
            suggestions: [`Compare us with ${phrase(saved.definition)}`, ...(isDefaultPeers(saved.definition) ? [bank ? 'Compare us with banks from $500M to $1B' : 'Compare us with credit unions from $1B to $3B'] : ['Reset our peer group'])],
          };
        },
      },
      {
        name: 'peers_save',
        description: 'Make a size or state group the saved peer group. Needs approval.',
        input: z.object({ min: z.number().optional(), max: z.number().optional(), state: z.string().length(2).optional() }).strict(),
        run: async (a: PeerDefinition, ctx) => {
          need(ctx);
          const saved = await savedPeers(deps.pool);
          const members = peerMembers(a);
          if (members.length < PEER_GROUP_FLOOR) return { text: `A saved peer group needs at least ${PEER_GROUP_FLOOR} ${set.noun}; ${peerLabel(a)} has ${members.length}. Widen the size range or drop the state.` };
          if (JSON.stringify(saved.definition) === JSON.stringify(a)) return { text: `That is already our peer group: ${members.length} ${peerLabel(a)}.` };
          const now = peerMembers(saved.definition);
          const rows = await deps.scorecard();
          const today = standing(rows, (r) => r.peer);
          const then = standing(rows, (r) => peerStats(members, r.key)?.median ?? null);
          return {
            change: {
              summary: `Make ${members.length} ${peerLabel(a)} our peer group`,
              changes: [
                { label: 'Peer group', before: `${now.length} ${peerLabel(saved.definition)}`, after: `${members.length} ${peerLabel(a)}` },
                ...rows.filter((r) => !bank || r.peer !== null || peerStats(members, r.key)).map((r) => ({ label: `${r.label}, peer median`, before: pct(r.peer, r.places), after: pct(peerStats(members, r.key)?.median ?? null, r.places) })),
              ],
              text: `This would measure us against **${members.length} ${peerLabel(a)}** everywhere DI compares with peers: the scorecard, ${bank ? 'loan-loss, fee income' : 'net worth, charge-off'}, CAMELS and budget answers. Today we are in line with or better than peers on **${today.better} of ${today.judged}** measures; against this group it would be **${then.better} of ${then.judged}**.${sizeNote(members, await deps.assets())} ${groupSource(a, members.length)}.`,
              done: `Saved. Our peers are now ${members.length} ${peerLabel(a)}.`,
              risk: 'medium',
              apply: a,
            },
          };
        },
        apply: async (d: PeerDefinition, meta, ctx) => savePeerGroup(deps.pool, d, { approvalId: meta.approvalId, by: ctx.user.name }),
      },
    ],
  };
  return spec;
}
