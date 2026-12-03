import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';

import type { DbExecutor } from '../db/client.js';
import { gameAnalyses, gameAnalysisMoves, games, type PhaseStats } from '../db/schema.js';
import type { GameAnalysisComputed } from '../domain/engine-analysis.types.js';
import type { GameFilters } from './game.repository.js';

export type GameAnalysisRow = typeof gameAnalyses.$inferSelect;
export type GameAnalysisMoveRow = typeof gameAnalysisMoves.$inferSelect;

export class GameAnalysisRepository {
  constructor(private readonly db: DbExecutor) {}

  async findByGameProfile(gameId: string, profileId: string): Promise<GameAnalysisRow | null> {
    const rows = await this.db
      .select()
      .from(gameAnalyses)
      .where(and(eq(gameAnalyses.gameId, gameId), eq(gameAnalyses.profileId, profileId)))
      .limit(1);
    return rows[0] ?? null;
  }

  async findLatestForGame(gameId: string): Promise<GameAnalysisRow | null> {
    const rows = await this.db
      .select()
      .from(gameAnalyses)
      .where(eq(gameAnalyses.gameId, gameId))
      .orderBy(desc(gameAnalyses.analyzedAt))
      .limit(1);
    return rows[0] ?? null;
  }

  async saveComputed(input: {
    gameId: string;
    playerId: string;
    profileId: string;
    computed: GameAnalysisComputed;
  }): Promise<GameAnalysisRow> {
    const c = input.computed;
    const startKind = c.startEval.kind;
    const inserted = await this.db
      .insert(gameAnalyses)
      .values({
        gameId: input.gameId,
        playerId: input.playerId,
        profileId: input.profileId,
        movesHash: c.movesHash,
        classifierVersion: c.classifierVersion,
        startFen: c.startFen,
        plies: c.plies,
        truncatedPlies: c.truncatedPlies,
        startEvalCp: startKind === 'cp' ? c.startEval.cp : null,
        startEvalMate: startKind === 'mate' ? c.startEval.mate : null,
        whiteAccuracy: c.white.accuracy,
        blackAccuracy: c.black.accuracy,
        whiteAcpl: c.white.acpl,
        blackAcpl: c.black.acpl,
        whiteMoves: c.white.moves,
        blackMoves: c.black.moves,
        whiteInaccuracies: c.white.inaccuracies,
        whiteMistakes: c.white.mistakes,
        whiteBlunders: c.white.blunders,
        blackInaccuracies: c.black.inaccuracies,
        blackMistakes: c.black.mistakes,
        blackBlunders: c.black.blunders,
        phaseStats: c.phaseStats,
        positionsEvaluated: c.positionsEvaluated,
        engineMs: c.engineMs,
        analyzedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [gameAnalyses.gameId, gameAnalyses.profileId],
        set: {
          movesHash: c.movesHash,
          classifierVersion: c.classifierVersion,
          startFen: c.startFen,
          plies: c.plies,
          truncatedPlies: c.truncatedPlies,
          startEvalCp: startKind === 'cp' ? c.startEval.cp : null,
          startEvalMate: startKind === 'mate' ? c.startEval.mate : null,
          whiteAccuracy: c.white.accuracy,
          blackAccuracy: c.black.accuracy,
          whiteAcpl: c.white.acpl,
          blackAcpl: c.black.acpl,
          whiteMoves: c.white.moves,
          blackMoves: c.black.moves,
          whiteInaccuracies: c.white.inaccuracies,
          whiteMistakes: c.white.mistakes,
          whiteBlunders: c.white.blunders,
          blackInaccuracies: c.black.inaccuracies,
          blackMistakes: c.black.mistakes,
          blackBlunders: c.black.blunders,
          phaseStats: c.phaseStats,
          positionsEvaluated: c.positionsEvaluated,
          engineMs: c.engineMs,
          analyzedAt: new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();

    const row = inserted[0]!;
    await this.db.delete(gameAnalysisMoves).where(eq(gameAnalysisMoves.analysisId, row.id));
    if (c.moves.length > 0) {
      await this.db.insert(gameAnalysisMoves).values(
        c.moves.map((m) => ({
          analysisId: row.id,
          ply: m.ply,
          moveNumber: m.moveNumber,
          color: m.color,
          san: m.san,
          uci: m.uci,
          fenBefore: m.fenBefore,
          evalBeforeKind: m.evalBefore.kind,
          evalBeforeCp: m.evalBefore.cp,
          evalBeforeMate: m.evalBefore.mate,
          evalAfterKind: m.evalAfter.kind,
          evalAfterCp: m.evalAfter.cp,
          evalAfterMate: m.evalAfter.mate,
          bestUci: m.bestUci,
          bestSan: m.bestSan,
          bestPvSan: m.bestPvSan,
          searchDepth: m.searchDepth,
          winBefore: m.winBefore,
          winAfter: m.winAfter,
          winLoss: m.winLoss,
          cpLoss: m.cpLoss,
          moveAccuracy: m.moveAccuracy,
          severity: m.severity,
          isBestMove: m.isBestMove,
          missedMate: m.missedMate,
          allowedMate: m.allowedMate,
          phase: m.phase,
        })),
      );
    }
    return row;
  }

  async listMoves(analysisId: string): Promise<GameAnalysisMoveRow[]> {
    return this.db
      .select()
      .from(gameAnalysisMoves)
      .where(eq(gameAnalysisMoves.analysisId, analysisId))
      .orderBy(gameAnalysisMoves.ply);
  }

  async countForPlayerProfile(playerId: string, profileId: string): Promise<number> {
    const rows = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(gameAnalyses)
      .where(and(eq(gameAnalyses.playerId, playerId), eq(gameAnalyses.profileId, profileId)));
    return Number(rows[0]?.n ?? 0);
  }

  async listAnalysesForPlayer(
    playerId: string,
    profileId: string,
    filters: GameFilters,
    limit = 50_000,
  ): Promise<Array<GameAnalysisRow & { playerColor: 'white' | 'black'; gameUrl: string; playedAt: Date; timeClass: string | null; result: string }>> {
    const conditions = [
      eq(gameAnalyses.playerId, playerId),
      eq(gameAnalyses.profileId, profileId),
      eq(games.playerId, playerId),
    ];
    if (filters.timeClass) conditions.push(eq(games.timeClass, filters.timeClass));
    if (filters.result) conditions.push(eq(games.result, filters.result));
    if (filters.color) conditions.push(eq(games.playerColor, filters.color));
    if (filters.from) conditions.push(gte(games.playedAt, filters.from));
    if (filters.until) conditions.push(sql`${games.playedAt} < ${filters.until}`);
    if (filters.rated !== undefined) conditions.push(eq(games.rated, filters.rated));
    if (filters.opponent) {
      conditions.push(sql`lower(${games.opponentUsername}) = ${filters.opponent.toLowerCase()}`);
    }
    if (filters.timeControl) conditions.push(eq(games.timeControl, filters.timeControl));

    const rows = await this.db
      .select({
        analysis: gameAnalyses,
        playerColor: games.playerColor,
        gameUrl: games.chesscomGameUrl,
        playedAt: games.playedAt,
        timeClass: games.timeClass,
        result: games.result,
      })
      .from(gameAnalyses)
      .innerJoin(games, eq(games.id, gameAnalyses.gameId))
      .where(and(...conditions))
      .orderBy(desc(games.playedAt))
      .limit(limit);

    return rows.map((r) => ({
      ...r.analysis,
      playerColor: r.playerColor,
      gameUrl: r.gameUrl,
      playedAt: r.playedAt,
      timeClass: r.timeClass,
      result: r.result,
    }));
  }

  async listCriticalMoves(input: {
    playerId: string;
    profileId: string;
    minSeverity: number;
    limit: number;
    gameId?: string;
  }): Promise<
    Array<
      GameAnalysisMoveRow & {
        gameUrl: string;
        playedAt: Date;
        playerColor: 'white' | 'black';
        opponent: string;
        result: string;
        timeClass: string | null;
      }
    >
  > {
    const conditions = [
      eq(gameAnalyses.playerId, input.playerId),
      eq(gameAnalyses.profileId, input.profileId),
      gte(gameAnalysisMoves.severity, input.minSeverity),
    ];
    if (input.gameId) conditions.push(eq(gameAnalyses.gameId, input.gameId));

    const rows = await this.db
      .select({
        move: gameAnalysisMoves,
        gameUrl: games.chesscomGameUrl,
        playedAt: games.playedAt,
        playerColor: games.playerColor,
        opponent: games.opponentUsername,
        result: games.result,
        timeClass: games.timeClass,
      })
      .from(gameAnalysisMoves)
      .innerJoin(gameAnalyses, eq(gameAnalyses.id, gameAnalysisMoves.analysisId))
      .innerJoin(games, eq(games.id, gameAnalyses.gameId))
      .where(and(...conditions))
      .orderBy(desc(gameAnalysisMoves.winLoss), desc(games.playedAt))
      .limit(input.limit);

    return rows.map((r) => ({
      ...r.move,
      gameUrl: r.gameUrl,
      playedAt: r.playedAt,
      playerColor: r.playerColor,
      opponent: r.opponent,
      result: r.result,
      timeClass: r.timeClass,
    }));
  }
}
