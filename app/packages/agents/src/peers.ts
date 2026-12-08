// Choosing your peers: the credit union beside others picked by size, state or name, from NCUA's 5300
// files, and saving a size or state group as the institution's peers by approval. Code writes every
// answer and reads the request word for word: no model decides who is compared.
import { z } from 'zod';
import type { ChartBlock } from '@dinext/block-schemas';
import { CoreError } from '@dinext/di-core';
import { closestInSize, findCreditUnions, groupBeaten, groupSource, isDefaultPeers, PEER_GROUP_FLOOR, peerAt, peerLabel, peerMembers, peerQuarter, peerStats, peerTrendQuarters, peerValue,savedPeers, savePeerGroup, STATES, type NcuaMember, type PeerDefinition, type Pool } from '@dinext/tenant-db';
import { newBlockId } from './answer.ts';
import { moduleTable, type ModuleContext, type ModuleSpec } from './moduleAgent.ts';
import { besidePeers, peerHair, type ScorecardRow } from './scorecard.ts';

const NAMED_LIMIT = 5;
/** The last day of the peers' quarter: a table says what date its figures are for. */
const peersAsOf = () => {
  const [q, year] = peerQuarter().split(' ');
  return `${year}-${['03-31', '06-30', '09-30', '12-31'][Number(q!.slice(1)) - 1]}`;
};

const pct = (v: number | null, places: number) => (v === null ? '—' : `${v.toFixed(places)}%`);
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
const NAMES = /\bcompare (?:us|ourselves|harborview) (?:with|to|against)\s+(.+?)[?.!]*$/i;
const FILTER = /\b(?:compare|look|stack up|benchmark|how do we|peer group)\b.*\bcredit unions\b|\bcredit unions (?:from|between|over|above|under|below)\b/i;
// Over time. Net worth is left to its own agent, which already follows peers on it.
const TREND = /^(?!.*\bnet worth\b)(?=.*\bpeers?\b).*\b(?:gaining|losing|gained|lost) (?:any )?ground\b|^(?!.*\bnet worth\b).*\bpeer trends?\b|^(?!.*\bnet worth\b).*\b(?:moved|changed|trended|trending|moving) (?:against|compared (?:with|to)|relative to|versus|vs\.?) (?:our )?peers\b|^(?!.*\bnet worth\b).*\b(?:against|with|to) (?:our )?peers over (?:time|the (?:last|past) (?:year|few quarters))\b/i;
export const PEERS_REQUEST = new RegExp([SAVE, SHOW, CLOSEST, NAMES, FILTER, TREND].map((r) => r.source).join('|'), 'i');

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

const quarterOf = (end: string) => `Q${Number(end.slice(5, 7)) / 3} ${end.slice(0, 4)}`;

const amount = (n: string, unit: string | undefined) => Number(n) * (/^m/i.test(unit ?? '') ? 1e6 : 1e9);

/** The size and state a sentence asks for. */
export function readFilter(said: string): PeerDefinition {
  const d: PeerDefinition = {};
  const money = String.raw`\$?(\d+(?:\.\d+)?)\s*(billion|million|bn|b|m)?\b`;
  const range = new RegExp(String.raw`\b(?:from|between)\s+${money}\s*(?:to|and|-|–)\s*${money}`, 'i').exec(said);
  if (range) {
    d.min = amount(range[1]!, range[2] ?? range[4]);
    d.max = amount(range[3]!, range[4]);
  } else {
    const over = new RegExp(String.raw`\b(?:over|above|more than)\s+${money}`, 'i').exec(said);
    const under = new RegExp(String.raw`\b(?:under|below|less than|up to)\s+${money}`, 'i').exec(said);
    if (over && amount(over[1]!, over[2]) > 1e9) d.min = amount(over[1]!, over[2]);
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
  if (!rest || /\bcredit unions\b|\bpeers?\b|\bplan\b|\bbudget\b|\blast (year|quarter|month)\b/i.test(rest)) return [];
  return rest.split(/\s*(?:,|;|\band\b)\s*/i).map((n) => n.trim()).filter(Boolean);
}

const phrase = (d: PeerDefinition) => peerLabel(d).replace(/ in assets$/, '');

export interface PeerDeps {
  pool: Pool;
  scorecard: () => Promise<ScorecardRow[]>;
  /** The institution's total assets on its latest filing, where there is one. */
  assets: () => Promise<number | null>;
}

export function peersModule(deps: PeerDeps): ModuleSpec {
  const DEMO = 'Our figures are demo data; the others are NCUA 5300 filings.';
  const need = (ctx: ModuleContext) => {
    if (!ctx.modules.includes('peers')) throw new CoreError('NO_ACCESS', 'Peer comparisons are not part of your access.');
  };

  const group = async (spec: ModuleSpec, ctx: ModuleContext, d: PeerDefinition) => {
    const members = peerMembers(d);
    const label = peerLabel(d);
    if (!members.length) return { text: `No federally insured credit union over $1B matches “${label}” in ${peerQuarter()}. DI holds only those over $1B.`, suggestions: ['What is our peer group?'] };
    if (members.length < PEER_GROUP_FLOOR) return side(spec, ctx, members, `There are only **${members.length}** ${label}, too few for a median or rank, so here they are side by side${members.length > NAMED_LIMIT ? ` (the ${NAMED_LIMIT} largest)` : ''}.`);
    const rows = await deps.scorecard();
    const ahead: string[] = [];
    const behind: string[] = [];
    const found = rows.map((r) => {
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
    const table = moduleTable(spec, `Against ${members.length} ${label}`, ctx.runId, 'peers.compare', [text('measure', 'Measure'), text('ours', 'Ours'), text('median', 'Their median'), text('against', 'Us (% beaten)'), text('count', 'Filed')], found, peersAsOf());
    const list = moduleTable(spec, members.length > 20 ? 'Group’s 20 largest' : 'Who is in the group', ctx.runId, 'peers.members', [text('name', 'Credit union'), text('place', 'City'), text('assets', 'Total assets')], members.slice(0, 20).map((m) => ({ name: m[1], place: `${m[2]}, ${m[3]}`, assets: size(m[4]) })), peersAsOf());
    const saved = await savedPeers(deps.pool);
    const same = JSON.stringify(saved.definition) === JSON.stringify(d);
    return {
      text: `Against **${members.length} ${label}** (${peerQuarter()}), we are in line with or better than the median on **${better} of ${judged}** measures.${standouts ? ` ${standouts}.` : ''} ${DEMO}`,
      blocks: [table, list],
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
      [text('measure', 'Measure'), text('ours', 'Ours (demo)'), ...shown.map((m, i) => text(`c${i}`, m[1]))],
      [
        ...rows.map((r) => ({ measure: r.label, ours: pct(r.actual, r.places), ...Object.fromEntries(shown.map((m, i) => [`c${i}`, pct(peerValue(m, r.key), r.places)])) })),
        { measure: 'Total assets', ours: assets ? size(assets) : '—', ...Object.fromEntries(shown.map((m, i) => [`c${i}`, size(m[4])])) },
      ],
      peersAsOf(),
    );
    return { text: `${lead} ${shown.map(named).join('; ')}. ${takeaway ? `We are ${takeaway}. ` : ''}${peerQuarter()} filings. ${DEMO}`, blocks: [table], suggestions: ['What is our peer group?'] };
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
            : `Our ${words} went from ${side_(first - then)} the peer median in ${quarterOf(from)} to **${side_(now - latest)}** it in ${quarterOf(to)}: their median ${went_(then, latest)} while ours ${went_(first, now)}.${verdict === '—' ? '' : verdict === 'Held' ? ' We have **held** our ground.' : ` We have **${verdict.toLowerCase()} ground**.`} Now ${pct(now, one.places)} against ${pct(latest, one.places)}.`;
      }
      const chart: ChartBlock = {
        id: newBlockId('cht'),
        type: 'chart',
        version: '2.0.0',
        title: has ? `${one.label}: us and the peer median` : `${one.label}: the peer median`,
        subtitle: `${members.length} ${label}`.slice(0, 200),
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
      const table = moduleTable(spec, `${one.label} by quarter`, ctx.runId, 'peers.trend_quarters', [text('quarter', 'Quarter'), ...(has ? [text('ours', 'Ours')] : []), text('median', 'Their median'), ...(has && one.good !== 'target' ? [text('rank', 'Us (% beaten)')] : [])], listed.map((h) => ({ quarter: quarterOf(h.end), ...(has ? { ours: pct(h.ours, one.places) } : {}), median: pct(h.median, one.places), ...(has && one.good !== 'target' ? { rank: rank(one, h.end) } : {}) })), peersAsOf());
      return { text: `${lead} Peers: ${members.length} ${label}. ${DEMO}`, blocks: [chart, table], suggestions: ['Are we gaining or losing ground on peers?'] };
    }

    const pair = (a: string, b: string) => (a === '—' && b === '—' ? '—' : `${a} → ${b}`);
    const noHistory = (r: ScorecardRow) => ours(r, from) === null && ours(r, to) === null;
    const table = moduleTable(
      spec,
      `${span} against ${members.length} peers`,
      ctx.runId,
      'peers.trend',
      [text('measure', 'Measure'), text('ours', 'Ours'), text('median', 'Their median'), text('rank', 'Us (% beaten)'), text('ground', 'Ground')],
      rows.map((r) => ({
        measure: r.label,
        ours: noHistory(r) ? (r.actual === null ? '—' : `${pct(r.actual, r.places)} today`) : pair(pct(ours(r, from), r.places), pct(ours(r, to), r.places)),
        median: pair(pct(peerAt(members, r.key, from)?.median ?? null, r.places), pct(peerAt(members, r.key, to)?.median ?? null, r.places)),
        rank: pair(rank(r, from), rank(r, to)),
        ground: r.good === 'target' ? 'No better way' : noHistory(r) ? 'No history' : ground(r),
      })),
      peersAsOf(),
    );
    const went = (way: string) => rows.filter((r) => ground(r) === way);
    const all = (found: ScorecardRow[]) => {
      const words = found.map((r) => inWords(r.label));
      return words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : (words[0] ?? '');
    };
    const [gained, lost, held] = [went('Gained'), went('Lost'), went('Held')];
    const verdict = gained.length > lost.length ? 'Mostly gaining.' : lost.length > gained.length ? 'Mostly losing ground.' : gained.length ? 'Mixed.' : 'Holding.';
    const ranks = lost.length === 1 && rank(lost[0]!, from) !== '—' ? ` (we beat ${rank(lost[0]!, from)} of peers then, ${rank(lost[0]!, to)} now)` : '';
    const parts = [gained.length ? `gained ground on ${all(gained)}` : '', held.length ? `held on ${all(held)}` : '', lost.length ? `lost ground on ${all(lost)}${ranks}` : ''].filter(Boolean);
    const sentence = parts.length > 1 ? `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}` : (parts[0] ?? '');
    const stillBehind = gained.filter((r) => besidePeers(ours(r, to), peerAt(members, r.key, to)?.median ?? null, r.good as 'up' | 'down', r.places) < 0);
    return {
      text: sentence
        ? `**${verdict}** From ${span} (the latest NCUA filings), against ${members.length} ${label}, we ${sentence}.${stillBehind.length ? ` We are still behind the median on ${all(stillBehind)}.` : ''} Held means our gap to the median moved by no more than 3 in the last digit. ${DEMO}`
        : `There is nothing to judge yet from ${span}. ${DEMO}`,
      blocks: [table],
      suggestions: [lost[0] ? `How has our ${inWords(lost[0].label)} moved against peers?` : 'How has our margin moved against peers?', 'What is our peer group?'],
    };
  };

  const spec: ModuleSpec = {
    id: 'peers',
    prefix: 'peers',
    agent: 'Peer Comparison',
    request: PEERS_REQUEST,
    exact: PEERS_REQUEST,
    complete: true,
    noAccess: 'Comparing with other credit unions and choosing the peer group is for leadership and analysts.',
    sources: [{ kind: 'table', label: 'NCUA 5300 filings', ref: 'table:fin_benchmark' }],
    prompt: () => 'Peer comparisons are read from the request by code.',
    plan: (said) => {
      if (TREND.test(said)) {
        const metric = readMeasure(said);
        return { tool: 'peers_trend', args: metric ? { metric } : {} };
      }
      if (SAVE.test(said)) return { tool: 'peers_save', args: /\breset\b|\ball credit unions\b|\bdefault\b/i.test(said) ? {} : readFilter(said) };
      if (SHOW.test(said)) return { tool: 'peers_show', args: {} };
      if (CLOSEST.test(said)) return { tool: 'peers_closest', args: {} };
      const names = readNames(said);
      if (names.length) return { tool: 'peers_named', args: { names } };
      return { tool: 'peers_compare', args: readFilter(said) };
    },
    tools: [
      {
        name: 'peers_compare',
        description: 'Our scorecard measures against credit unions picked by size or state.',
        input: z.object({ min: z.number().optional(), max: z.number().optional(), state: z.string().length(2).optional() }).strict(),
        run: async (a: PeerDefinition, ctx) => {
          need(ctx);
          return group(spec, ctx, a);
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
        description: 'Our scorecard measures beside named credit unions.',
        input: z.object({ names: z.array(z.string().min(2).max(80)).min(1).max(8) }).strict(),
        run: async (a: { names: string[] }, ctx) => {
          need(ctx);
          const chosen: NcuaMember[] = [];
          const unsure: string[] = [];
          for (const n of a.names) {
            const found = findCreditUnions(n);
            if (found.length === 1) chosen.push(found[0]!);
            else if (!found.length) unsure.push(`I found no credit union over $1B called “${n}”.`);
            else unsure.push(`“${n}” could be ${found.slice(0, 4).map(named).join('; ')}${found.length > 4 ? ` or ${found.length - 4} more` : ''}. Give its full name.`);
          }
          if (unsure.length) return { text: unsure.join(' ') };
          return side(spec, ctx, chosen, `Here we are beside the ${chosen.length === 1 ? 'one you named' : `${Math.min(chosen.length, NAMED_LIMIT)} you named`}:`);
        },
      },
      {
        name: 'peers_closest',
        description: 'The credit unions nearest our total assets, side by side.',
        input: z.object({}).strict(),
        run: async (_: unknown, ctx) => {
          need(ctx);
          const assets = await deps.assets();
          if (!assets) return { text: 'DI has no filed total assets for us to measure size against.' };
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
            text: `Our peer group is **${members.length} ${peerLabel(saved.definition)}** (${peerQuarter()}, NCUA 5300 data)${saved.savedBy ? `, saved by ${saved.savedBy}` : ', DI’s default'}. The scorecard and net worth answers measure against its medians.`,
            suggestions: [`Compare us with ${phrase(saved.definition)}`, ...(isDefaultPeers(saved.definition) ? ['Compare us with credit unions from $1B to $3B'] : ['Reset our peer group'])],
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
          if (members.length < PEER_GROUP_FLOOR) return { text: `A saved peer group needs at least ${PEER_GROUP_FLOOR} credit unions; ${peerLabel(a)} has ${members.length}. Widen the size range or drop the state.` };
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
                ...rows.map((r) => ({ label: `${r.label}, peer median`, before: pct(r.peer, r.places), after: pct(peerStats(members, r.key)?.median ?? null, r.places) })),
              ],
              text: `This would measure us against **${members.length} ${peerLabel(a)}** everywhere DI compares with peers: the scorecard, net worth, charge-off, CAMELS and budget answers. Today we are in line with or better than peers on **${today.better} of ${today.judged}** measures; against this group it would be **${then.better} of ${then.judged}**. ${groupSource(a, members.length)}.`,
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
