import type { PlayerColor } from './game.types.js';

export const CLASSIFIER_VERSION = 1;

export type EvalKind = 'cp' | 'mate' | 'checkmate_white' | 'checkmate_black' | 'draw';
export type GamePhase = 'opening' | 'middlegame' | 'endgame';

/** 0 none, 1 inaccuracy, 2 mistake, 3 blunder */
export type Severity = 0 | 1 | 2 | 3;

export interface WhitePovEval {
  kind: EvalKind;
  cp: number | null;
  mate: number | null;
}

export interface ReplayedMove {
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  san: string;
  uci: string;
  fenBefore: string;
}

export interface ReplayResult {
  startFen: string | null;
  moves: ReplayedMove[];
  movesHash: string;
  finalFen: string;
  terminal: 'checkmate' | 'stalemate' | 'insufficient' | null;
}

export interface ClassifiedMove {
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
  winBefore: number;
  winAfter: number;
  winLoss: number;
  cpLoss: number;
  moveAccuracy: number;
  severity: Severity;
  isBestMove: boolean;
  missedMate: boolean;
  allowedMate: boolean;
  phase: GamePhase;
}

export interface SideSummary {
  moves: number;
  accuracy: number | null;
  acpl: number | null;
  inaccuracies: number;
  mistakes: number;
  blunders: number;
}

export interface GameAnalysisComputed {
  movesHash: string;
  startFen: string | null;
  plies: number;
  truncatedPlies: boolean;
  startEval: WhitePovEval;
  white: SideSummary;
  black: SideSummary;
  moves: ClassifiedMove[];
  positionsEvaluated: number;
  engineMs: number;
  classifierVersion: number;
  phaseStats: import('../db/schema.js').PhaseStats;
}
