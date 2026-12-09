// Choosing a credit union's peers from NCUA's 5300 files: by size, by state or by name, with the
// group's medians, where a figure ranks in it, and saving a choice as the institution's peer group.
import { NCUA_MARGIN, NCUA_MARGIN_QUARTERS } from './ncuaMargin.ts';
import { NCUA_MEMBERS, NCUA_MEMBER_MEASURES, type NcuaMember } from './ncuaMembers.ts';
import { CU_PEER_ORDER } from './ncuaPeerSource.ts';
import { NCUA_NET_WORTH_PEERS } from './ncuaPeers.ts';
import { NCUA_TREND_QUARTERS, NCUA_TRENDS } from './ncuaTrends.ts';

export type { NcuaMember };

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

export function peerMembers(d: PeerDefinition): NcuaMember[] {
  if (d.numbers?.length) return d.numbers.flatMap((n) => NCUA_MEMBERS.filter((m) => m[0] === n));
  return NCUA_MEMBERS.filter((m) => (d.min === undefined || m[4] >= d.min) && (d.max === undefined || m[4] <= d.max) && (!d.state || m[3] === d.state));
}

const billions = (v: number) => `$${+(v / 1e9).toFixed(2)}B`;

/** "credit unions from $1B to $3B in assets", "Washington credit unions over $1B in assets". */
export function peerLabel(d: PeerDefinition) {
  if (d.numbers?.length) return `${d.numbers.length} named credit unions`;
  const who = d.state ? `${STATES[d.state] ?? d.state} credit unions` : 'credit unions';
  const low = d.min ?? 1e9;
  return d.max !== undefined ? `${who} from ${billions(low)} to ${billions(d.max)} in assets` : `${who} over ${billions(low)} in assets`;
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
  const q = NCUA_MARGIN_QUARTERS.indexOf(end);
  const found = q < 0 ? [] : members.flatMap((m) => (NCUA_MARGIN[m[0]]?.[q] ? [NCUA_MARGIN[m[0]]![q]!] : []));
  if (found.length < PEER_GROUP_FLOOR) return null;
  const mean = (i: number) => found.reduce((n, x) => n + x[i]!, 0) / found.length;
  return { loanInterest: mean(0), otherInterest: mean(1), interestPaid: mean(2), loans: mean(3) };
}

/** The percent of the group a figure does better than; null for a group too small to rank in. */
export const groupBeaten = (members: NcuaMember[], metric: string, value: number, good: 'up' | 'down') =>
  beaten(members.map((m) => peerValue(m, metric)).filter((v): v is number => v !== null), value, good);

/** The quarter ends DI can follow a peer group over, oldest first. */
export const peerTrendQuarters = (): string[] => NCUA_TREND_QUARTERS;

/**
 * One quarter of the group's history for a measure (today's members, as each filed then): the median,
 * and where a figure would have ranked. Null where too few filed it.
 */
export function peerAt(members: NcuaMember[], metric: string, end: string) {
  const i = (NCUA_MEMBER_MEASURES as readonly string[]).indexOf(metric);
  const q = NCUA_TREND_QUARTERS.indexOf(end);
  if (i < 0 || q < 0) return null;
  const values = members.map((m) => NCUA_TRENDS[m[0]]?.[i]?.[q]).filter((v): v is number => v !== null && v !== undefined);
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
  const exact = NCUA_MEMBERS.filter((m) => plain(m[1]) === wanted);
  return exact.length ? exact : NCUA_MEMBERS.filter((m) => words.every((w) => plain(m[1]).includes(` ${w} `)));
}

export const closestInSize = (assets: number, n = 10) => [...NCUA_MEMBERS].sort((a, b) => Math.abs(a[4] - assets) - Math.abs(b[4] - assets)).slice(0, n);

interface Db {
  query: (sql: string, values?: unknown[]) => Promise<unknown>;
}

/** The saved peer group; the default when none has been saved or the table is not there yet. */
export async function savedPeers(db: Db): Promise<{ definition: PeerDefinition; savedBy: string | null }> {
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
