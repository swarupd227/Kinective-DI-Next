// One answer often shows several cards built from the same data. Naming the sources under each repeats
// them down the screen, so a card leaves them to another card in the answer that lists every one of them:
// one with more besides, or else the last of those that list the same.
interface Sourced {
  id: string;
  provenance?: { sources?: { kind: string; label: string; ref?: string; accessible?: boolean }[] };
}

/** The ids of the cards whose source labels another card in the same answer already carries. */
export function coveredSources(blocks: readonly Sourced[]): Set<string> {
  // A locked source is drawn differently from the same source opened, so access is part of the key.
  const keys = blocks.map((b) => (b.provenance?.sources ?? []).map((s) => `${s.kind}:${s.ref ?? s.label}:${s.accessible === false}`));
  const covered = new Set<string>();
  blocks.forEach((b, i) => {
    const mine = keys[i]!;
    if (mine.length && keys.some((other, j) => j !== i && mine.every((k) => other.includes(k)) && (j > i || other.some((k) => !mine.includes(k))))) covered.add(b.id);
  });
  return covered;
}
