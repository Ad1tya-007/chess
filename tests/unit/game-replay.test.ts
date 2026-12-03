import { describe, expect, it } from 'vitest';

import { replaySanMoves } from '../../src/domain/game-replay.js';

describe('game-replay', () => {
  it('replays a short game', () => {
    const result = replaySanMoves(['e4', 'e5', 'Nf3']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.moves).toHaveLength(3);
    expect(result.value.moves[0]?.uci).toBe('e2e4');
    expect(result.value.movesHash).toHaveLength(64);
  });

  it('rejects empty games', () => {
    expect(replaySanMoves([])).toEqual({ ok: false, error: 'no_moves' });
  });

  it('truncates long games', () => {
    const moves = Array.from({ length: 10 }, () => 'a3');
    // invalid continuation after first — use legal shuffle via repeating e4/e5 style won't work
    const legal = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7'];
    const result = replaySanMoves(legal, { maxPlies: 4 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.moves).toHaveLength(4);
    expect(result.value.truncated).toBe(true);
  });
});
