// Positions: (term, seq), written "term.seq" in JSON (spec 5.1, 5.5).
// Never parse them as numbers: "0.5" and "0.50" are different positions.

export type Position = { term: number; seq: bigint };

export function parsePosition(s: string): Position {
  const m = /^(\d+)\.(\d+)$/.exec(s);
  if (!m) throw new Error(`bad position: ${s}`);
  return { term: Number(m[1]), seq: BigInt(m[2]) };
}

export const formatPosition = (p: Position) => `${p.term}.${p.seq}`;

export function comparePositions(a: Position, b: Position): number {
  if (a.term !== b.term) return a.term - b.term;
  return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
}

/** Gaps within a term: seq is contiguous, so 0.41 then 0.43 means 0.42 is missing. */
export function findGaps(sorted: Position[]): { term: number; from: bigint; to: bigint }[] {
  const gaps: { term: number; from: bigint; to: bigint }[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i];
    if (a.term === b.term && b.seq > a.seq + 1n) gaps.push({ term: a.term, from: a.seq + 1n, to: b.seq - 1n });
  }
  return gaps;
}
