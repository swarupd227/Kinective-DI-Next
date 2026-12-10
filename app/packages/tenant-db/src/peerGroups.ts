// Choosing a credit union's peers from NCUA's 5300 files: by size, by state or by name, with the
// group's medians, where a figure ranks in it, and saving a choice as the institution's peer group.
import { NCUA_MARGIN, NCUA_MARGIN_QUARTERS } from './ncuaMargin.ts';
import { NCUA_MEMBERS, NCUA_MEMBER_MEASURES, type NcuaMember } from './ncuaMembers.ts';
import { CU_PEER_ORDER } from './ncuaPeerSource.ts';
import { NCUA_NET_WORTH_PEERS } from './ncuaPeers.ts';
import { NCUA_TREND_QUARTERS, NCUA_TRENDS } from './ncuaTrends.ts';

export type { NcuaMember };

type MarginRow = [loanInterest: number, otherInterest: number, interestPaid: number, loans: number];

/**
 * The credit unions peers are drawn from, with each one's measures and margin parts by quarter. Until
 * loadPeerUniverse reads the ncua_cu and ncua_quarter tables it is the files written beside this one:
 * credit unions over $1B only.
 */
let universe = { members: NCUA_MEMBERS, trends: NCUA_TRENDS as Record<string, (number | null)[][]>, quarters: NCUA_TREND_QUARTERS, margin: NCUA_MARGIN as Record<string, (MarginRow | null)[]>, marginQuarters: NCUA_MARGIN_QUARTERS };

let loading: Promise<number> | null = null;

/**
 * Reads every federally insured credit union from the database, once per process: how many it found,
 * or 0 where the tables are missing or empty (the built-in over-$1B set then stays in use).
 */
export function loadPeerUniverse(db: Db): Promise<number> {
  loading ??= (async () => {
    const read = <T>(sql: string) => db.query(sql).then((r) => (r as [T[]])[0], () => [] as T[]);
    const periods = await read<{ q: string }>("SELECT DATE_FORMAT(quarter_end, '%Y-%m-%d') AS q FROM ncua_period ORDER BY idx");
    const found = periods.length ? await read<{ charter: string; name: string; city: string; state: string; assets: number | string; quarters: string }>('SELECT charter, name, city, state, assets, quarters FROM ncua_cu ORDER BY assets DESC, charter') : [];
    if (!found.length) return 0;
    const quarters = periods.map((p) => p.q);
    const last = quarters.length - 1;
    const round = (v: number | null | undefined, places: number) => (v === null || v === undefined ? null : Math.round(v * 10 ** places) / 10 ** places);
    const members: NcuaMember[] = [];
    const trends: Record<string, (number | null)[][]> = {};
    const margin: Record<string, (MarginRow | null)[]> = {};
    for (const r of found) {
      // Per quarter: the ten measures, then loan interest, other interest income, interest paid and loans, or null.
      const by = (typeof r.quarters === 'string' ? JSON.parse(r.quarters) : r.quarters) as ((number | null)[] | null)[];
      const m = NCUA_MEMBER_MEASURES.length;
      trends[r.charter] = NCUA_MEMBER_MEASURES.map((_, i) => by.map((e) => round(e?.[i], 2)));
      margin[r.charter] = by.map((e) => (e && e[m] !== null && e[m] !== undefined ? ([e[m], e[m + 1], e[m + 2], e[m + 3]] as MarginRow) : null));
      members.push([r.charter, r.name, r.city, r.state, Number(r.assets), NCUA_MEMBER_MEASURES.map((_, i) => round(by[last]?.[i], 3)), trends[r.charter]![m - 1]!]);
    }
    universe = { members, trends, quarters, margin, marginQuarters: quarters };
    return members.length;
  })();
  return loading;
}

/** Credit unions known to peer choices: every federally insured one once loaded, else those over $1B. */
export const peerUniverseSize = () => universe.members.length;

/** An empty definition is the default: every federally insured credit union over $1B. */
export interface PeerDefinition {
  min?: number;
  max?: number;
  state?: string;
  /** NCUA charter numbers, for a named group. */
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

/** With no size given a group is the credit unions over $1B, as before; a size, floor or ceiling, replaces that. */
const sizeFloor = (d: PeerDefinition) => d.min ?? (d.max === undefined ? 1e9 : 0);

export function peerMembers(d: PeerDefinition): NcuaMember[] {
  if (d.numbers?.length) return d.numbers.flatMap((n) => universe.members.filter((m) => m[0] === n));
  const low = sizeFloor(d);
  return universe.members.filter((m) => m[4] >= low && (d.max === undefined || m[4] <= d.max) && (!d.state || m[3] === d.state));
}

const money = (v: number) => (v >= 1e9 ? `$${+(v / 1e9).toFixed(2)}B` : `$${+(v / 1e6).toFixed(v >= 1e8 ? 0 : 1)}M`);

/** "credit unions from $1B to $3B in assets", "Washington credit unions over $1B in assets". */
export function peerLabel(d: PeerDefinition) {
  if (d.numbers?.length) return `${d.numbers.length} named credit unions`;
  const who = d.state ? `${STATES[d.state] ?? d.state} credit unions` : 'credit unions';
  if (d.min === undefined && d.max !== undefined) return `${who} under ${money(d.max)} in assets`;
  const low = sizeFloor(d);
  return d.max !== undefined ? `${who} from ${money(low)} to ${money(d.max)} in assets` : `${who} over ${money(low)} in assets`;
}

export const peerValue = (m: NcuaMember, metric: string) => {
  const i = (NCUA_MEMBER_MEASURES as readonly string[]).indexOf(metric);
  return i < 0 ? null : (m[5][i] ?? null);
};

const median = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

export function peerStats(members: NcuaMember[], metric: string) {
  const values = members.map((m) => peerValue(m, metric)).filter((v): v is number => v !== null);
  return values.length ? { median: Math.round(median(values) * 100 + 1e-7) / 100, count: values.length } : null;
}

const beaten = (values: number[], value: number, good: 'up' | 'down') => {
  if (values.length < PEER_GROUP_FLOOR) return null;
  return Math.min(99, Math.round((values.filter((v) => (good === 'up' ? v < value : v > value)).length / values.length) * 100));
};

/** What a margin is made of, each a percent of total assets (annualized): see ncuaMargin.ts. */
export interface MarginParts {
  loanInterest: number;
  otherInterest: number;
  interestPaid: number;
  loans: number;
}

/** The group's average of each part in a quarter. Averages, not medians, so the parts add up to a margin. */
export function peerMargin(members: NcuaMember[], end: string): MarginParts | null {
  const q = universe.marginQuarters.indexOf(end);
  const found = q < 0 ? [] : members.flatMap((m) => (universe.margin[m[0]]?.[q] ? [universe.margin[m[0]]![q]!] : []));
  if (found.length < PEER_GROUP_FLOOR) return null;
  const mean = (i: number) => found.reduce((n, x) => n + x[i]!, 0) / found.length;
  return { loanInterest: mean(0), otherInterest: mean(1), interestPaid: mean(2), loans: mean(3) };
}

/** The percent of the group a figure does better than; null for a group too small to rank in. */
export const groupBeaten = (members: NcuaMember[], metric: string, value: number, good: 'up' | 'down') =>
  beaten(members.map((m) => peerValue(m, metric)).filter((v): v is number => v !== null), value, good);

/** The quarter ends DI can follow a peer group over, oldest first. */
export const peerTrendQuarters = (): string[] => universe.quarters;

/**
 * One quarter of the group's history for a measure (today's members, as each filed then): the median,
 * and where a figure would have ranked. Null where too few filed it.
 */
export function peerAt(members: NcuaMember[], metric: string, end: string) {
  const i = (NCUA_MEMBER_MEASURES as readonly string[]).indexOf(metric);
  const q = universe.quarters.indexOf(end);
  if (i < 0 || q < 0) return null;
  const values = members.map((m) => universe.trends[m[0]]?.[i]?.[q]).filter((v): v is number => v !== null && v !== undefined);
  if (values.length < PEER_GROUP_FLOOR) return null;
  return { median: Math.round(median(values) * 100 + 1e-7) / 100, beats: (value: number, good: 'up' | 'down') => beaten(values, value, good) };
}

export const groupSource = (d: PeerDefinition, count: number) => `Peer median: ${count} ${peerLabel(d)}, ${peerQuarter()}, computed by DI from NCUA 5300 data`.slice(0, 160);

/** The median net worth ratio of the group's members, quarter by quarter (today's members, as each filed). */
export function groupHistory(d: PeerDefinition): [end: string, median: number][] {
  if (isDefaultPeers(d)) return NCUA_NET_WORTH_PEERS.map(([end, m]) => [end, m]);
  const members = peerMembers(d);
  return NCUA_NET_WORTH_PEERS.flatMap(([end], i) => {
    const values = members.map((m) => m[6][i]).filter((v): v is number => v !== null && v !== undefined);
    return values.length >= PEER_GROUP_FLOOR ? [[end, Math.round(median(values) * 100 + 1e-7) / 100] as [string, number]] : [];
  });
}

const plain = (s: string) => ` ${s.toUpperCase().replace(/&/g, ' AND ').replace(/[^A-Z0-9 ]+/g, ' ').replace(/\b(FEDERAL|CREDIT UNION|FCU|CU|THE)\b/g, ' ').replace(/\s+/g, ' ').trim()} `;

/** Credit unions whose name matches what was typed: an exact name alone, else every name holding all its words. */
export function findCreditUnions(typed: string): NcuaMember[] {
  const wanted = plain(typed);
  const words = wanted.trim().split(' ').filter(Boolean);
  if (!words.length) return [];
  const exact = universe.members.filter((m) => plain(m[1]) === wanted);
  return exact.length ? exact : universe.members.filter((m) => words.every((w) => plain(m[1]).includes(` ${w} `)));
}

export const closestInSize = (assets: number, n = 10) => [...universe.members].sort((a, b) => Math.abs(a[4] - assets) - Math.abs(b[4] - assets)).slice(0, n);

interface Db {
  query: (sql: string, values?: unknown[]) => Promise<unknown>;
}

/** The saved peer group; the default when none has been saved or the table is not there yet. */
export async function savedPeers(db: Db): Promise<{ definition: PeerDefinition; savedBy: string | null }> {
  await loadPeerUniverse(db);
  const rows = await db.query('SELECT definition, saved_by AS savedBy FROM fin_peer_group WHERE id = 1').then(
    (r) => (r as [{ definition: string; savedBy: string }[]])[0],
    () => [],
  );
  return rows[0] ? { definition: JSON.parse(rows[0].definition) as PeerDefinition, savedBy: rows[0].savedBy } : { definition: {}, savedBy: null };
}

/**
 * Makes a group the institution's peers: the scorecard's peer medians and the net worth peer history
 * are rewritten from it, so everything that reads them follows.
 */
export async function savePeerGroup(db: Db, d: PeerDefinition, meta: { by: string; approvalId: string }) {
  await loadPeerUniverse(db);
  const members = peerMembers(d);
  if (members.length < PEER_GROUP_FLOOR) throw new Error(`A peer group needs at least ${PEER_GROUP_FLOOR} credit unions.`);
  await db.query('INSERT INTO fin_peer_group (id, definition, saved_by, saved_at, approval_id) VALUES (1, ?, ?, NOW(), ?) ON DUPLICATE KEY UPDATE definition = VALUES(definition), saved_by = VALUES(saved_by), saved_at = VALUES(saved_at), approval_id = VALUES(approval_id)', [JSON.stringify(d), meta.by, meta.approvalId]);
  for (const metric of CU_PEER_ORDER) {
    const s = peerStats(members, metric)!;
    await db.query("UPDATE fin_benchmark SET value = ?, source = ? WHERE kind = 'peer' AND metric = ?", [s.median, groupSource(d, s.count), metric]);
  }
  const source = groupSource(d, members.length);
  // A quarter the new group has no median for must not keep the old group's.
  const history = groupHistory(d);
  for (const [end] of NCUA_NET_WORTH_PEERS) {
    const found = history.find((h) => h[0] === end);
    if (found) await db.query('INSERT INTO fin_peer_quarter VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE net_worth_ratio = VALUES(net_worth_ratio), source = VALUES(source)', [end, found[1], source]);
  }
}
