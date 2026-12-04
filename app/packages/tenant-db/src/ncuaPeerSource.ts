// The latest peer figures, how DI says where they came from, and where a figure ranks among them.
import { NCUA_NET_WORTH_PEERS, NCUA_PEER_MEASURES } from './ncuaPeers.ts';

export { NCUA_NET_WORTH_PEERS, NCUA_PEER_MEASURES };

/** The scorecard's measures, as the benchmarks list them. */
export const CU_PEER_ORDER = ['return_on_assets', 'net_interest_margin', 'efficiency_ratio', 'net_worth_ratio', 'net_charge_off_ratio', 'delinquency_ratio_60_plus', 'loan_to_share_ratio', 'loan_growth', 'deposit_growth', 'member_growth'];

export const ncuaPeerMedian = (metric: string) => NCUA_PEER_MEASURES[metric]!.median;

/** "Peer median: 471 credit unions over $1B in assets, Q2 2026, computed by DI from NCUA 5300 data". */
export function ncuaPeerSource(metric = 'net_worth_ratio') {
  const [end] = NCUA_NET_WORTH_PEERS.at(-1)!;
  return `Peer median: ${NCUA_PEER_MEASURES[metric]!.count} credit unions over $1B in assets, Q${Number(end.slice(5, 7)) / 3} ${end.slice(0, 4)}, computed by DI from NCUA 5300 data`;
}

/**
 * The percent of the peer group a figure does better than, 0 to 100: higher than them when up is good,
 * lower when down is. Peers level with it are not counted as beaten.
 */
export function ncuaPeersBeaten(metric: string, value: number, good: 'up' | 'down') {
  const cuts = NCUA_PEER_MEASURES[metric]?.cuts;
  if (!cuts) return null;
  const beaten = cuts.slice(good === 'up' ? 1 : 0, good === 'up' ? 101 : 100).filter((cut) => (good === 'up' ? cut < value : cut > value)).length;
  return Math.min(99, beaten);
}
