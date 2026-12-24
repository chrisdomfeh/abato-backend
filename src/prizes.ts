import type { Pesewas, PrizeSplit } from './types.js';

/** Same rank for the same votes: 1, 2, 2, 4. */
export function rankByVotes<T extends { votes: number }>(items: T[]): (T & { rank: number })[] {
  const sorted = [...items].sort((a, b) => b.votes - a.votes);
  let rank = 0;
  return sorted.map((item, i) => {
    if (i === 0 || item.votes !== sorted[i - 1].votes) rank = i + 1;
    return { ...item, rank };
  });
}

/**
 * Shares one category's income between first, second and third place.
 * - Tied contestants add up the places they cover and split them equally.
 * - A contestant with no votes wins nothing.
 * - A place nobody fills goes to first place, never to the organiser.
 * - Fractions of a pesewa are left over and stay with the platform.
 */
export function prizesFor(gross: Pesewas, split: PrizeSplit, standings: { id: string; votes: number }[]): Record<string, Pesewas> {
  const places = [split.first, split.second, split.third].map((pct) => Math.floor((gross * pct) / 100));
  const ranked = rankByVotes(standings.filter((s) => s.votes > 0));
  const out: Record<string, Pesewas> = {};
  if (!ranked.length || gross <= 0) return out;
  for (let i = ranked.length; i < 3; i++) {
    places[0] += places[i];
    places[i] = 0;
  }
  for (let i = 0; i < ranked.length && i < 3; ) {
    const group = ranked.filter((r) => r.rank === ranked[i].rank);
    const pot = places.slice(i, i + group.length).reduce((a, b) => a + b, 0);
    const each = Math.floor(pot / group.length);
    if (each > 0) group.forEach((g) => { out[g.id] = each; });
    i += group.length;
  }
  return out;
}

export const organiserCut = (gross: Pesewas, split: PrizeSplit) => Math.floor((gross * split.organiser) / 100);
export const splitTotal = (s: PrizeSplit) => s.organiser + s.first + s.second + s.third;

export function defaultSplit(platformFeePct: number): PrizeSplit {
  const rest = 100 - platformFeePct;
  const first = 30, second = 15, third = 10;
  return { organiser: rest - first - second - third, first, second, third };
}

/** Only whole votes are charged, so GH₵12 at GH₵5 a vote buys 2 votes for GH₵10. */
export function votesForAmount(amount: Pesewas, price: Pesewas) {
  const votes = price > 0 ? Math.max(0, Math.floor(amount / price)) : 0;
  return { votes, charge: votes * price, leftover: amount - votes * price };
}
