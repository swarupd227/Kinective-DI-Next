// Choosing peers from regulators' filings: credit unions from NCUA's 5300 files, banks from FDIC Call
// Report data. By size, by state or by name, with the group's medians, where a figure ranks in it, and
// saving a choice as the institution's peer group.
import { BANK_FILED_PEERS } from './benchmarks.ts';
import { NCUA_MARGIN, NCUA_MARGIN_QUARTERS } from './ncuaMargin.ts';
import { NCUA_MEMBERS, NCUA_MEMBER_MEASURES, type NcuaMember } from './ncuaMembers.ts';
import { CU_PEER_ORDER } from './ncuaPeerSource.ts';
import { NCUA_NET_WORTH_PEERS } from './ncuaPeers.ts';
import { NCUA_TREND_QUARTERS, NCUA_TRENDS } from './ncuaTrends.ts';

export type { NcuaMember };

type MarginRow = [loanInterest: number, otherInterest: number, interestPaid: number, loans: number];

/** The institutions peers are drawn from, with each one's measures and margin parts by quarter. */
interface Universe {
  members: NcuaMember[];
  trends: Record<string, (number | null)[][]>;
  quarters: string[];
  margin: Record<string, (MarginRow | null)[]>;
  marginQuarters: string[];
  /** Institutions that can be named but are in no size or state group: savings banks. */
  outside?: Set<string>;
}

/** A bank's measures: the ten both kinds share, then the three only a bank's scorecard has. */
export const BANK_MEMBER_MEASURES = [...NCUA_MEMBER_MEASURES, 'non_interest_income_share', 'provision_to_average_loans', 'allowance_to_loans'];
/** Banks file loans 90 days past due rather than 60, and do not count customers: neither has a peer figure. */
const BANK_UNFILED = ['delinquency_ratio_60_plus', 'member_growth'];
const COMMERCIAL = ['N', 'SM', 'NM'];
const SHARED = NCUA_MEMBER_MEASURES.length;

interface Filed {
  id: string;
  name: string;
  city: string;
  state: string;
  assets: number | string;
  class?: string;
  quarters: string;
}

const SMALL_WORDS = ['of', 'and', 'the', 'in', 'for', 'at', 'on'];

/** The FDIC files names in capitals: "FIRST BANK OF OHIO, NATIONAL ASSOCIATION" reads "First Bank of Ohio". */
export function titled(filed: string) {
  const s = filed.replace(/,?\s+NATIONAL ASSOCIATION\b/i, '').trim();
  if (s !== s.toUpperCase()) return s;
  return s
    // Filed apart: "MC GREGOR" is McGregor.
    .replace(/\bMC (?=[A-Z])/g, 'MC')
    .toLowerCase()
    .split(/\s+/)
    .map((w, i) => {
      if (i && SMALL_WORDS.includes(w)) return w;
      // Initials stay in capitals: "U.S.", "TBK", "USA". "St." and "Ft." are words.
      if (/^(?:[a-z]\.){2,},?$|^[b-df-hj-np-tv-xz]{2,4},?$|^(?:usa|bmo),?$/.test(w) && !/^(?:st|ft|mt|jr|sr),?$/.test(w)) return w.toUpperCase();
      return w.replace(/(^|[-/(.])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase()).replace(/^Mc([a-z])/, (_, c: string) => `Mc${c.toUpperCase()}`);
    })
    .join(' ');
}

/**
 * Turns the database's rows into a universe. Each row's quarters hold, per quarter, the ten shared
 * measures, then loan interest, other interest income, interest paid and loans, then a bank's own three.
 */
function universeOf(found: Filed[], quarters: string[], measures: readonly string[]): Universe {
  const last = quarters.length - 1;
  const round = (v: number | null | undefined, places: number) => (v === null || v === undefined ? null : Math.round(v * 10 ** places) / 10 ** places);
  const members: NcuaMember[] = [];
  const trends: Universe['trends'] = {};
  const margin: Universe['margin'] = {};
  const outside = new Set<string>();
  for (const r of found) {
    const by = (typeof r.quarters === 'string' ? JSON.parse(r.quarters) : r.quarters) as ((number | null)[] | null)[];
    const bank = r.class !== undefined;
    const at = (e: (number | null)[] | null | undefined, i: number) => (bank && BANK_UNFILED.includes(measures[i]!) ? null : e?.[i < SHARED ? i : i + 4]);
    trends[r.id] = measures.map((_, i) => by.map((e) => round(at(e, i), 2)));
    margin[r.id] = by.map((e) => (e && e[SHARED] !== null && e[SHARED] !== undefined ? ([e[SHARED], e[SHARED + 1], e[SHARED + 2], e[SHARED + 3]] as MarginRow) : null));
    members.push([r.id, bank ? titled(r.name) : r.name, bank ? titled(r.city) : r.city, r.state, Number(r.assets), measures.map((_, i) => round(at(by[last], i), 3)), trends[r.id]![SHARED - 1]!]);
    if (bank && !COMMERCIAL.includes(r.class!)) outside.add(r.id);
  }
  return { members, trends, quarters, margin, marginQuarters: quarters, outside };
}

interface PeerSource {
  kind: 'credit_union' | 'bank';
  /** What a group is made of, and one of them: "credit unions", "credit union". */
  noun: string;
  one: string;
  /** Whose filings, as an answer names them. */
  filings: string;
  measures: readonly string[];
  /** The benchmark rows a saved group rewrites. */
  benchmarks: readonly string[];
  /** The default group's size. */
  band: { min: number; max?: number };
  initial: Universe;
  periods: string;
  rows: string;
}

/** An empty definition is the default: credit unions over $1B, or commercial banks from $1B to $3B. */
export interface PeerDefinition {
  min?: number;
  max?: number;
  state?: string;
  /** NCUA charter or FDIC certificate numbers, for a named group. */
  numbers?: string[];
}

/** Below this a group has no median or rank: its members are shown side by side. */
export const PEER_GROUP_FLOOR = 10;

export const STATES: Record<string, string> = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', PR: 'Puerto Rico', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming' };

export const peerQuarter = () => {
  const [end] = NCUA_NET_WORTH_PEERS.at(-1)!;
  return `Q${Number(end.slice(5, 7)) / 3} ${end.slice(0, 4)}`;
};

export const isDefaultPeers = (d: PeerDefinition) => d.min === undefined && d.max === undefined && !d.state && !d.numbers?.length;

const money = (v: number) => (v >= 1e9 ? `$${+(v / 1e9).toFixed(2)}B` : `$${+(v / 1e6).toFixed(v >= 1e8 ? 0 : 1)}M`);

const median = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

const beaten = (values: number[], value: number, good: 'up' | 'down') => {
  if (values.length < PEER_GROUP_FLOOR) return null;
  return Math.min(99, Math.round((values.filter((v) => (good === 'up' ? v < value : v > value)).length / values.length) * 100));
};

/** What a margin is made of, annualized, each a percent of total assets (a bank's: of earning assets). */
export interface MarginParts {
  loanInterest: number;
  otherInterest: number;
  interestPaid: number;
  loans: number;
}

const plain = (s: string) => ` ${s.toUpperCase().replace(/&/g, ' AND ').replace(/[^A-Z0-9 ]+/g, ' ').replace(/\b(FEDERAL|CREDIT UNION|FCU|CU|THE)\b/g, ' ').replace(/\s+/g, ' ').trim()} `;

interface Db {
  query: (sql: string, values?: unknown[]) => Promise<unknown>;
}

/** One kind of institution's peers: who they are, how a group is chosen and how it is saved. */
function peerSet(source: PeerSource) {
  let universe = source.initial;
  let loading: Promise<number> | null = null;

  /**
   * Reads every institution from the database, once per process: how many it found, or 0 where the
   * tables are missing or empty (what was built in then stays in use).
   */
  const load = (db: Db): Promise<number> => {
    loading ??= (async () => {
      const read = <T>(sql: string) => db.query(sql).then((r) => (r as [T[]])[0], () => [] as T[]);
      const periods = await read<{ q: string }>(source.periods);
      const found = periods.length ? await read<Filed>(source.rows) : [];
      if (!found.length) return 0;
      universe = universeOf(found, periods.map((p) => p.q), source.measures);
      return universe.members.length;
    })();
    return loading;
  };

  /** The size a definition asks for; with none given, the default group's. */
  const band = (d: PeerDefinition) => (d.min === undefined && d.max === undefined ? source.band : { min: d.min ?? 0, max: d.max });

  const members = (d: PeerDefinition): NcuaMember[] => {
    if (d.numbers?.length) return d.numbers.flatMap((n) => universe.members.filter((m) => m[0] === n));
    const { min, max } = band(d);
    return universe.members.filter((m) => m[4] >= min && (max === undefined || m[4] <= max) && (!d.state || m[3] === d.state) && !universe.outside?.has(m[0]));
  };

  /** "credit unions from $1B to $3B in assets", "Washington credit unions over $1B in assets". */
  const label = (d: PeerDefinition) => {
    if (d.numbers?.length) return `${d.numbers.length} named ${source.noun}`;
    const who = d.state ? `${STATES[d.state] ?? d.state} ${source.noun}` : source.noun;
    if (d.min === undefined && d.max !== undefined) return `${who} under ${money(d.max)} in assets`;
    const { min, max } = band(d);
    return max !== undefined ? `${who} from ${money(min)} to ${money(max)} in assets` : `${who} over ${money(min)} in assets`;
  };

  const value = (m: NcuaMember, metric: string) => {
    const i = source.measures.indexOf(metric);
    return i < 0 ? null : (m[5][i] ?? null);
  };

  const valuesOf = (group: NcuaMember[], metric: string) => group.map((m) => value(m, metric)).filter((v): v is number => v !== null);

  const stats = (group: NcuaMember[], metric: string) => {
    const values = valuesOf(group, metric);
    return values.length ? { median: Math.round(median(values) * 100 + 1e-7) / 100, count: values.length } : null;
  };

  /** The group's average of each part in a quarter. Averages, not medians, so the parts add up to a margin. */
  const margin = (group: NcuaMember[], end: string): MarginParts | null => {
    const q = universe.marginQuarters.indexOf(end);
    const found = q < 0 ? [] : group.flatMap((m) => (universe.margin[m[0]]?.[q] ? [universe.margin[m[0]]![q]!] : []));
    if (found.length < PEER_GROUP_FLOOR) return null;
    const mean = (i: number) => found.reduce((n, x) => n + x[i]!, 0) / found.length;
    return { loanInterest: mean(0), otherInterest: mean(1), interestPaid: mean(2), loans: mean(3) };
  };

  /**
   * One quarter of the group's history for a measure (today's members, as each filed then): the median,
   * and where a figure would have ranked. Null where too few filed it.
   */
  const at = (group: NcuaMember[], metric: string, end: string) => {
    const i = source.measures.indexOf(metric);
    const q = universe.quarters.indexOf(end);
    if (i < 0 || q < 0) return null;
    const values = group.map((m) => universe.trends[m[0]]?.[i]?.[q]).filter((v): v is number => v !== null && v !== undefined);
    if (values.length < PEER_GROUP_FLOOR) return null;
    return { median: Math.round(median(values) * 100 + 1e-7) / 100, beats: (v: number, good: 'up' | 'down') => beaten(values, v, good) };
  };

  const sourceLine = (d: PeerDefinition, count: number) => `Peer median: ${count} ${label(d)}, ${peerQuarter()}, computed by DI from ${source.filings} data`.slice(0, 160);

  /** The median net worth ratio of a credit union group's members, quarter by quarter. */
  const history = (d: PeerDefinition): [end: string, median: number][] => {
    if (isDefaultPeers(d)) return NCUA_NET_WORTH_PEERS.map(([end, m]) => [end, m]);
    const group = members(d);
    return NCUA_NET_WORTH_PEERS.flatMap(([end], i) => {
      const values = group.map((m) => m[6][i]).filter((v): v is number => v !== null && v !== undefined);
      return values.length >= PEER_GROUP_FLOOR ? [[end, Math.round(median(values) * 100 + 1e-7) / 100] as [string, number]] : [];
    });
  };

  /** Institutions whose name matches what was typed: an exact name alone, else every name holding all its words. */
  const find = (typed: string): NcuaMember[] => {
    const wanted = plain(typed);
    const words = wanted.trim().split(' ').filter(Boolean);
    if (!words.length) return [];
    const exact = universe.members.filter((m) => plain(m[1]) === wanted);
    return exact.length ? exact : universe.members.filter((m) => words.every((w) => plain(m[1]).includes(` ${w} `)));
  };

  const closest = (assets: number, n = 10) => [...universe.members].sort((a, b) => Math.abs(a[4] - assets) - Math.abs(b[4] - assets)).slice(0, n);

  /** The saved peer group; the default when none has been saved or the table is not there yet. */
  const saved = async (db: Db): Promise<{ definition: PeerDefinition; savedBy: string | null }> => {
    await load(db);
    const rows = await db.query('SELECT definition, saved_by AS savedBy FROM fin_peer_group WHERE id = 1').then(
      (r) => (r as [{ definition: string; savedBy: string }[]])[0],
      () => [],
    );
    return rows[0] ? { definition: JSON.parse(rows[0].definition) as PeerDefinition, savedBy: rows[0].savedBy } : { definition: {}, savedBy: null };
  };

  /**
   * Makes a group the institution's peers: the scorecard's peer medians (and a credit union's net worth
   * peer history) are rewritten from it, so everything that reads them follows.
   */
  const save = async (db: Db, d: PeerDefinition, meta: { by: string; approvalId: string }) => {
    await load(db);
    const group = members(d);
    if (group.length < PEER_GROUP_FLOOR) throw new Error(`A peer group needs at least ${PEER_GROUP_FLOOR} ${source.noun}.`);
    await db.query('INSERT INTO fin_peer_group (id, definition, saved_by, saved_at, approval_id) VALUES (1, ?, ?, NOW(), ?) ON DUPLICATE KEY UPDATE definition = VALUES(definition), saved_by = VALUES(saved_by), saved_at = VALUES(saved_at), approval_id = VALUES(approval_id)', [JSON.stringify(d), meta.by, meta.approvalId]);
    for (const metric of source.benchmarks) {
      const s = stats(group, metric);
      if (s) await db.query("UPDATE fin_benchmark SET value = ?, source = ? WHERE kind = 'peer' AND metric = ?", [s.median, sourceLine(d, s.count), metric]);
    }
    if (source.kind !== 'credit_union') return;
    const line = sourceLine(d, group.length);
    // A quarter the new group has no median for must not keep the old group's.
    const quarters = history(d);
    for (const [end] of NCUA_NET_WORTH_PEERS) {
      const found = quarters.find((h) => h[0] === end);
      if (found) await db.query('INSERT INTO fin_peer_quarter VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE net_worth_ratio = VALUES(net_worth_ratio), source = VALUES(source)', [end, found[1], line]);
    }
  };

  return {
    kind: source.kind,
    noun: source.noun,
    one: source.one,
    filings: source.filings,
    load,
    /** How many institutions peer choices know about. */
    size: () => universe.members.length,
    members,
    label,
    value,
    stats,
    margin,
    /** The percent of the group a figure does better than; null for a group too small to rank in. */
    beaten: (group: NcuaMember[], metric: string, v: number, good: 'up' | 'down') => beaten(valuesOf(group, metric), v, good),
    /** The quarter ends DI can follow a peer group over, oldest first. */
    trendQuarters: (): string[] => universe.quarters,
    at,
    sourceLine,
    history,
    find,
    closest,
    saved,
    save,
  };
}

export type PeerSet = ReturnType<typeof peerSet>;

const QUARTER = "DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q";

/** Until the database is read, the files written beside this one: credit unions over $1B only. */
export const cuPeers: PeerSet = peerSet({
  kind: 'credit_union',
  noun: 'credit unions',
  one: 'credit union',
  filings: 'NCUA 5300',
  measures: NCUA_MEMBER_MEASURES,
  benchmarks: CU_PEER_ORDER,
  band: { min: 1e9 },
  initial: { members: NCUA_MEMBERS, trends: NCUA_TRENDS as Universe['trends'], quarters: NCUA_TREND_QUARTERS, margin: NCUA_MARGIN as Universe['margin'], marginQuarters: NCUA_MARGIN_QUARTERS },
  periods: `SELECT ${QUARTER} FROM ncua_period ORDER BY idx`,
  rows: 'SELECT charter AS id, name, city, state, assets, quarters FROM ncua_cu ORDER BY assets DESC, charter',
});

/** Banks are read from the database only. */
export const bankPeers: PeerSet = peerSet({
  kind: 'bank',
  noun: 'commercial banks',
  one: 'bank',
  filings: 'FDIC Call Report',
  measures: BANK_MEMBER_MEASURES,
  benchmarks: BANK_FILED_PEERS,
  band: { min: 1e9, max: 3e9 },
  initial: { members: [], trends: {}, quarters: [], margin: {}, marginQuarters: [] },
  periods: `SELECT ${QUARTER} FROM fdic_period ORDER BY idx`,
  rows: 'SELECT cert AS id, name, city, state, assets, class, quarters FROM fdic_bank ORDER BY assets DESC, cert',
});

// The credit union set under the names the rest of the code has always used.
export const loadPeerUniverse = cuPeers.load;
export const peerUniverseSize = cuPeers.size;
export const peerMembers = cuPeers.members;
export const peerLabel = cuPeers.label;
export const peerValue = cuPeers.value;
export const peerStats = cuPeers.stats;
export const peerMargin = cuPeers.margin;
export const groupBeaten = cuPeers.beaten;
export const peerTrendQuarters = cuPeers.trendQuarters;
export const peerAt = cuPeers.at;
export const groupSource = cuPeers.sourceLine;
export const groupHistory = cuPeers.history;
export const findCreditUnions = cuPeers.find;
export const closestInSize = cuPeers.closest;
export const savedPeers = cuPeers.saved;
export const savePeerGroup = cuPeers.save;
