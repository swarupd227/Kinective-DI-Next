// The latest peer figure and how DI says where it came from.
import { NCUA_NET_WORTH_PEERS } from './ncuaPeers.ts';

export { NCUA_NET_WORTH_PEERS };

/** "Peer median: 471 credit unions over $1B in assets, Q2 2026, computed by DI from NCUA 5300 data". */
export function ncuaPeerSource() {
  const [end, , , , count] = NCUA_NET_WORTH_PEERS.at(-1)!;
  return `Peer median: ${count} credit unions over $1B in assets, Q${Number(end.slice(5, 7)) / 3} ${end.slice(0, 4)}, computed by DI from NCUA 5300 data`;
}
