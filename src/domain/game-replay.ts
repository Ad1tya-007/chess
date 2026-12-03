import { createHash } from 'node:crypto';

import { Chess } from 'chess.js';

import type { PlayerColor } from './game.types.js';
import type { ReplayResult, ReplayedMove } from './engine-analysis.types.js';

export const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

export function movesHashFor(startFen: string | null, uciMoves: string[]): string {
  return createHash('sha256')
    .update(`${startFen ?? 'startpos'} ${uciMoves.join(' ')}`)
    .digest('hex');
}

/**
 * Replay stored SAN moves (and optional custom start FEN from a PGN) into validated UCI + FENs.
 * Returns an error string when the game cannot be analyzed.
 */
export function replaySanMoves(
  sanMoves: string[] | null | undefined,
  options: { pgn?: string | null; maxPlies?: number } = {},
): { ok: true; value: ReplayResult & { truncated: boolean } } | { ok: false; error: string } {
  if (!sanMoves || sanMoves.length === 0) {
    return { ok: false, error: 'no_moves' };
  }

  let startFen: string | null = null;
  if (options.pgn) {
    try {
      const headerBoard = new Chess();
      headerBoard.loadPgn(options.pgn, { strict: false });
      const headers = headerBoard.getHeaders();
      if (headers.SetUp === '1' && headers.FEN) startFen = headers.FEN;
    } catch {
      return { ok: false, error: 'unparseable_pgn' };
    }
  }

  const chess = new Chess();
  if (startFen) {
    try {
      chess.load(startFen);
    } catch {
      return { ok: false, error: 'unparseable_pgn' };
    }
  }

  const maxPlies = options.maxPlies ?? Number.POSITIVE_INFINITY;
  const moves: ReplayedMove[] = [];
  const uciMoves: string[] = [];
  let truncated = false;

  for (let i = 0; i < sanMoves.length; i++) {
    if (i >= maxPlies) {
      truncated = true;
      break;
    }
    const san = sanMoves[i]!;
    const fenBefore = chess.fen();
    const color: PlayerColor = chess.turn() === 'w' ? 'white' : 'black';
    const fullMove = Number(fenBefore.split(' ')[5] ?? '1');
    let moved;
    try {
      moved = chess.move(san);
    } catch {
      return { ok: false, error: 'unparseable_pgn' };
    }
    if (!moved || !UCI_RE.test(moved.lan)) return { ok: false, error: 'unparseable_pgn' };
    uciMoves.push(moved.lan);
    moves.push({
      ply: i + 1,
      moveNumber: fullMove,
      color,
      san: moved.san,
      uci: moved.lan,
      fenBefore,
    });
  }

  let terminal: ReplayResult['terminal'] = null;
  if (chess.isCheckmate()) terminal = 'checkmate';
  else if (chess.isStalemate()) terminal = 'stalemate';
  else if (chess.isInsufficientMaterial()) terminal = 'insufficient';

  return {
    ok: true,
    value: {
      startFen,
      moves,
      movesHash: movesHashFor(startFen, uciMoves),
      finalFen: chess.fen(),
      terminal,
      truncated,
    },
  };
}
