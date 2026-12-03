import type { PhaseStats } from '../db/schema.js';
import type { PlayerColor } from './game.types.js';
import {
  CLASSIFIER_VERSION,
  type ClassifiedMove,
  type EvalKind,
  type GameAnalysisComputed,
  type GamePhase,
  type Severity,
  type SideSummary,
  type WhitePovEval,
} from './engine-analysis.types.js';

export const ENGINE_METRIC_DEFINITIONS = {
  accuracy:
    'lichess-style engine accuracy from win-probability loss (volatility-weighted + harmonic mean); not Chess.com Accuracy',
  win_percentage:
    'Estimated winning chance 0–100 from a white-POV eval using a logistic curve (lichess-compatible constants)',
  acpl: 'Average centipawn loss (mover POV), capped at 1000 per move',
  severity:
    'inaccuracy if win_loss ≥ 5, mistake if ≥ 10, blunder if ≥ 15 (win% points, mover POV)',
  phase: 'opening if ply ≤ 20 and material > 26; endgame if material ≤ 26; else middlegame',
} as const;

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Convert a side-to-move UCI score into white POV. */
export function toWhitePov(
  sideToMove: PlayerColor,
  score: { kind: 'cp' | 'mate'; value: number },
): WhitePovEval {
  const sign = sideToMove === 'white' ? 1 : -1;
  if (score.kind === 'cp') return { kind: 'cp', cp: sign * score.value, mate: null };
  return { kind: 'mate', cp: null, mate: sign * score.value };
}

export function terminalEval(
  terminal: 'checkmate' | 'stalemate' | 'insufficient' | null,
  sideToMove: PlayerColor,
): WhitePovEval {
  if (terminal === 'checkmate') {
    return sideToMove === 'black'
      ? { kind: 'checkmate_white', cp: null, mate: null }
      : { kind: 'checkmate_black', cp: null, mate: null };
  }
  if (terminal === 'stalemate' || terminal === 'insufficient') {
    return { kind: 'draw', cp: null, mate: null };
  }
  return { kind: 'cp', cp: 0, mate: null };
}

/** White win% 0–100. */
export function whiteWinPercent(eval_: WhitePovEval): number {
  switch (eval_.kind) {
    case 'checkmate_white':
      return 100;
    case 'checkmate_black':
      return 0;
    case 'draw':
      return 50;
    case 'mate':
      return (eval_.mate ?? 0) > 0 ? 100 : 0;
    case 'cp': {
      const cp = clamp(eval_.cp ?? 0, -1000, 1000);
      return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
    }
    default:
      return 50;
  }
}

export function moverWinPercent(eval_: WhitePovEval, mover: PlayerColor): number {
  const w = whiteWinPercent(eval_);
  return mover === 'white' ? w : 100 - w;
}

export function moveAccuracy(winLoss: number): number {
  const raw = 103.1668 * Math.exp(-0.04354 * winLoss) - 3.1669;
  return clamp(raw + 1, 0, 100);
}

export function severityFromWinLoss(winLoss: number): Severity {
  if (winLoss >= 15) return 3;
  if (winLoss >= 10) return 2;
  if (winLoss >= 5) return 1;
  return 0;
}

function cappedMoverCp(eval_: WhitePovEval, mover: PlayerColor): number {
  const whiteCp = (() => {
    switch (eval_.kind) {
      case 'cp':
        return clamp(eval_.cp ?? 0, -1000, 1000);
      case 'mate':
      case 'checkmate_white':
      case 'checkmate_black': {
        const whiteMate =
          eval_.kind === 'mate'
            ? (eval_.mate ?? 0)
            : eval_.kind === 'checkmate_white'
              ? 1
              : -1;
        return whiteMate > 0 ? 1000 : whiteMate < 0 ? -1000 : 0;
      }
      case 'draw':
        return 0;
      default:
        return 0;
    }
  })();
  return mover === 'white' ? whiteCp : -whiteCp;
}

export function cpLoss(before: WhitePovEval, after: WhitePovEval, mover: PlayerColor): number {
  return Math.max(0, Math.round(cappedMoverCp(before, mover) - cappedMoverCp(after, mover)));
}

export function phaseFor(fenBefore: string, ply: number): GamePhase {
  const board = fenBefore.split(' ')[0] ?? '';
  let material = 0;
  for (const ch of board) {
    switch (ch.toLowerCase()) {
      case 'n':
      case 'b':
        material += 3;
        break;
      case 'r':
        material += 5;
        break;
      case 'q':
        material += 9;
        break;
      default:
        break;
    }
  }
  if (material <= 26) return 'endgame';
  if (ply <= 20) return 'opening';
  return 'middlegame';
}

function emptyPhaseBucket() {
  return { moves: 0, accuracySum: 0, cpLossSum: 0, inaccuracies: 0, mistakes: 0, blunders: 0 };
}

export function emptyPhaseStats(): PhaseStats {
  return {
    white: { opening: emptyPhaseBucket(), middlegame: emptyPhaseBucket(), endgame: emptyPhaseBucket() },
    black: { opening: emptyPhaseBucket(), middlegame: emptyPhaseBucket(), endgame: emptyPhaseBucket() },
  };
}

function stddev(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const varSum = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(varSum);
}

export function sideAccuracy(
  moves: Array<{ color: PlayerColor; moveAccuracy: number }>,
  whiteWinSeries: number[],
  side: PlayerColor,
): number | null {
  const sideMoves = moves
    .map((m, i) => ({ ...m, index: i }))
    .filter((m) => m.color === side);
  if (sideMoves.length === 0) return null;

  const N = Math.max(0, whiteWinSeries.length - 1);
  const window = clamp(Math.floor(N / 10), 2, 8);
  const weights: number[] = [];
  for (let i = 0; i < N; i++) {
    const start = Math.max(0, Math.min(i, whiteWinSeries.length - window));
    const slice = whiteWinSeries.slice(start, start + window);
    weights.push(clamp(stddev(slice), 0.5, 12));
  }

  let wSum = 0;
  let weighted = 0;
  let invSum = 0;
  for (const m of sideMoves) {
    const w = weights[m.index] ?? 0.5;
    wSum += w;
    weighted += m.moveAccuracy * w;
    invSum += 1 / Math.max(m.moveAccuracy, 0.0001);
  }
  const vol = wSum > 0 ? weighted / wSum : 0;
  const harmonic = sideMoves.length / invSum;
  return round1((vol + harmonic) / 2);
}

export function classifyMove(input: {
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  san: string;
  uci: string;
  fenBefore: string;
  evalBefore: WhitePovEval;
  evalAfter: WhitePovEval;
  bestUci: string | null;
  bestSan: string | null;
  bestPvSan: string[];
  searchDepth: number | null;
}): ClassifiedMove {
  const winBefore = moverWinPercent(input.evalBefore, input.color);
  const winAfter = moverWinPercent(input.evalAfter, input.color);
  const winLoss = Math.max(0, winBefore - winAfter);
  const severity = severityFromWinLoss(winLoss);
  const beforeMate = input.evalBefore.kind === 'mate' && (input.evalBefore.mate ?? 0) !== 0
    ? (input.color === 'white' ? (input.evalBefore.mate ?? 0) > 0 : (input.evalBefore.mate ?? 0) < 0)
    : input.evalBefore.kind === 'checkmate_white'
      ? input.color === 'white'
      : input.evalBefore.kind === 'checkmate_black'
        ? input.color === 'black'
        : false;
  const afterMateForMover =
    input.evalAfter.kind === 'mate'
      ? input.color === 'white'
        ? (input.evalAfter.mate ?? 0) > 0
        : (input.evalAfter.mate ?? 0) < 0
      : input.evalAfter.kind === 'checkmate_white'
        ? input.color === 'white'
        : input.evalAfter.kind === 'checkmate_black'
          ? input.color === 'black'
          : false;
  const afterMateForOpponent =
    input.evalAfter.kind === 'mate'
      ? input.color === 'white'
        ? (input.evalAfter.mate ?? 0) < 0
        : (input.evalAfter.mate ?? 0) > 0
      : input.evalAfter.kind === 'checkmate_white'
        ? input.color === 'black'
        : input.evalAfter.kind === 'checkmate_black'
          ? input.color === 'white'
          : false;
  const beforeMateForOpponent =
    input.evalBefore.kind === 'mate'
      ? input.color === 'white'
        ? (input.evalBefore.mate ?? 0) < 0
        : (input.evalBefore.mate ?? 0) > 0
      : false;

  return {
    ...input,
    winBefore: round1(winBefore),
    winAfter: round1(winAfter),
    winLoss: round1(winLoss),
    cpLoss: cpLoss(input.evalBefore, input.evalAfter, input.color),
    moveAccuracy: round1(moveAccuracy(winLoss)),
    severity,
    isBestMove: input.bestUci !== null && input.uci === input.bestUci,
    missedMate: beforeMate && !afterMateForMover,
    allowedMate: !beforeMateForOpponent && afterMateForOpponent,
    phase: phaseFor(input.fenBefore, input.ply),
  };
}

function summarizeSide(moves: ClassifiedMove[], side: PlayerColor): SideSummary {
  const mine = moves.filter((m) => m.color === side);
  if (mine.length === 0) {
    return { moves: 0, accuracy: null, acpl: null, inaccuracies: 0, mistakes: 0, blunders: 0 };
  }
  const series = [
    whiteWinPercent(moves[0]!.evalBefore),
    ...moves.map((m) => whiteWinPercent(m.evalAfter)),
  ];
  const accuracy = sideAccuracy(
    moves.map((m) => ({ color: m.color, moveAccuracy: m.moveAccuracy })),
    series,
    side,
  );
  const acpl = round1(mine.reduce((s, m) => s + m.cpLoss, 0) / mine.length);
  return {
    moves: mine.length,
    accuracy,
    acpl,
    inaccuracies: mine.filter((m) => m.severity === 1).length,
    mistakes: mine.filter((m) => m.severity === 2).length,
    blunders: mine.filter((m) => m.severity === 3).length,
  };
}

export function buildGameAnalysis(input: {
  movesHash: string;
  startFen: string | null;
  truncatedPlies: boolean;
  startEval: WhitePovEval;
  moves: ClassifiedMove[];
  positionsEvaluated: number;
  engineMs: number;
}): GameAnalysisComputed {
  const phaseStats = emptyPhaseStats();
  for (const m of input.moves) {
    const bucket = phaseStats[m.color][m.phase];
    bucket.moves += 1;
    bucket.accuracySum += m.moveAccuracy;
    bucket.cpLossSum += m.cpLoss;
    if (m.severity === 1) bucket.inaccuracies += 1;
    if (m.severity === 2) bucket.mistakes += 1;
    if (m.severity === 3) bucket.blunders += 1;
  }

  return {
    movesHash: input.movesHash,
    startFen: input.startFen,
    plies: input.moves.length,
    truncatedPlies: input.truncatedPlies,
    startEval: input.startEval,
    white: summarizeSide(input.moves, 'white'),
    black: summarizeSide(input.moves, 'black'),
    moves: input.moves,
    positionsEvaluated: input.positionsEvaluated,
    engineMs: input.engineMs,
    classifierVersion: CLASSIFIER_VERSION,
    phaseStats,
  };
}

export function severityLabel(severity: Severity): 'none' | 'inaccuracy' | 'mistake' | 'blunder' {
  switch (severity) {
    case 1:
      return 'inaccuracy';
    case 2:
      return 'mistake';
    case 3:
      return 'blunder';
    default:
      return 'none';
  }
}

export type { EvalKind };
