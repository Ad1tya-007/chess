import { describe, expect, it } from 'vitest';

import {
  classifyMove,
  moveAccuracy,
  severityFromWinLoss,
  toWhitePov,
  whiteWinPercent,
} from '../../src/domain/engine-metrics.js';

describe('engine-metrics', () => {
  it('maps cp 0 to ~50 win%', () => {
    expect(whiteWinPercent({ kind: 'cp', cp: 0, mate: null })).toBeCloseTo(50, 5);
  });

  it('clamps extreme cp', () => {
    expect(whiteWinPercent({ kind: 'cp', cp: 5000, mate: null })).toBeGreaterThan(90);
    expect(whiteWinPercent({ kind: 'cp', cp: -5000, mate: null })).toBeLessThan(10);
  });

  it('maps mate scores to 0/100', () => {
    expect(whiteWinPercent({ kind: 'mate', cp: null, mate: 3 })).toBe(100);
    expect(whiteWinPercent({ kind: 'mate', cp: null, mate: -2 })).toBe(0);
  });

  it('inverts side-to-move scores to white POV', () => {
    expect(toWhitePov('black', { kind: 'cp', value: 40 })).toEqual({
      kind: 'cp',
      cp: -40,
      mate: null,
    });
  });

  it('classifies severity thresholds', () => {
    expect(severityFromWinLoss(4.9)).toBe(0);
    expect(severityFromWinLoss(5)).toBe(1);
    expect(severityFromWinLoss(10)).toBe(2);
    expect(severityFromWinLoss(15)).toBe(3);
  });

  it('clamps move accuracy', () => {
    expect(moveAccuracy(0)).toBe(100);
    expect(moveAccuracy(100)).toBeGreaterThanOrEqual(0);
  });

  it('classifies a blunder swing', () => {
    const move = classifyMove({
      ply: 1,
      moveNumber: 1,
      color: 'white',
      san: 'Qh5',
      uci: 'd1h5',
      fenBefore: 'start',
      evalBefore: { kind: 'cp', cp: 50, mate: null },
      evalAfter: { kind: 'cp', cp: -400, mate: null },
      bestUci: 'e2e4',
      bestSan: 'e4',
      bestPvSan: ['e4'],
      searchDepth: 12,
    });
    expect(move.severity).toBe(3);
    expect(move.isBestMove).toBe(false);
  });
});
