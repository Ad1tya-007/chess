import type { Config } from '../config/env.js';
import { ENGINE_METRIC_DEFINITIONS, severityLabel } from '../domain/engine-metrics.js';
import type { AnalysisProfileRepository } from '../repositories/analysis-profile.repository.js';
import type { AnalysisJobRepository } from '../repositories/analysis-job.repository.js';
import type { GameAnalysisRepository } from '../repositories/game-analysis.repository.js';
import type { GameFilters, GameRepository } from '../repositories/game.repository.js';
import type { PlayerRepository } from '../repositories/player.repository.js';
import type { LocalDataService } from './local-data.service.js';
import { resolveUsername } from '../utils/chesscom-username.js';
import { AppError } from '../utils/errors.js';
import { canonicalGameUrl } from '../utils/game-url.js';
import { profileKey } from '../engine/fingerprint.js';
import type { ChessEngine } from '../engine/engine.types.js';

export interface EngineAnalyticsServiceDeps {
  config: Config;
  players: PlayerRepository;
  games: GameRepository;
  profiles: AnalysisProfileRepository;
  jobs: AnalysisJobRepository;
  analyses: GameAnalysisRepository;
  localData: LocalDataService;
  getEngine: () => ChessEngine | null;
  defaultUsername: string;
  now?: () => Date;
}

function mean(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
}

export class EngineAnalyticsService {
  private readonly now: () => Date;

  constructor(private readonly deps: EngineAnalyticsServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private resolve(username?: string) {
    return resolveUsername(username, this.deps.defaultUsername);
  }

  activeProfileKey(): string | null {
    const engine = this.deps.getEngine();
    if (!engine) return null;
    return profileKey({
      fingerprint: engine.info.fingerprint,
      engineName: engine.info.name,
      nodes: this.deps.config.ANALYSIS_NODES_PER_POSITION,
      threads: this.deps.config.ANALYSIS_ENGINE_THREADS,
      hashMb: this.deps.config.ANALYSIS_ENGINE_HASH_MB,
      multipv: 1,
    });
  }

  async getGameAnalysis(input: { username?: string; gameUrl: string; detail?: 'graph' | 'full' }) {
    const username = this.resolve(input.username);
    const player = await this.deps.players.findByUsername(username);
    const canonical = canonicalGameUrl(input.gameUrl);
    if (!canonical) throw new AppError('invalid_input', 'Invalid Chess.com game URL.');
    if (!player) throw new AppError('game_not_found', 'Game not found in local database.');
    const game = await this.deps.games.findByUrl(player.id, canonical);
    if (!game) throw new AppError('game_not_found', 'Game not found in local database.');

    const key = this.activeProfileKey();
    const profile = key ? await this.deps.profiles.findByKey(key) : null;
    let analysis = profile
      ? await this.deps.analyses.findByGameProfile(game.id, profile.id)
      : null;
    if (!analysis) analysis = await this.deps.analyses.findLatestForGame(game.id);

    const local = await this.deps.localData.describe(username);
    if (!analysis) {
      const queued = profile ? await this.deps.jobs.hasActiveJob(game.id, profile.id) : false;
      return {
        username,
        status: queued ? ('queued' as const) : ('not_analyzed' as const),
        game: {
          game_url: game.chesscomGameUrl,
          played_at: game.playedAt.toISOString(),
          time_class: game.timeClass,
          player_color: game.playerColor,
          opponent: game.opponentUsername,
          result: game.result,
          plies: game.sanMoves?.length ?? 0,
        },
        analysis: null,
        data_coverage: local,
        definitions: ENGINE_METRIC_DEFINITIONS,
        warnings: local.warnings,
      };
    }

    const moves = await this.deps.analyses.listMoves(analysis.id);
    const graph = moves.map((m) => ({
      ply: m.ply,
      move_number: m.moveNumber,
      color: m.color,
      san: m.san,
      eval_cp: m.evalAfterCp,
      eval_mate: m.evalAfterMate,
      win_white:
        m.color === 'white' ? m.winAfter : Math.round((100 - m.winAfter) * 10) / 10,
    }));
    const keyMoves = moves
      .filter((m) => m.severity >= 2 || (m.winBefore >= 60 && m.winAfter <= 40))
      .map((m) => this.moveWire(m));

    return {
      username,
      status: 'completed' as const,
      game: {
        game_url: game.chesscomGameUrl,
        played_at: game.playedAt.toISOString(),
        time_class: game.timeClass,
        player_color: game.playerColor,
        opponent: game.opponentUsername,
        result: game.result,
        plies: analysis.plies,
      },
      analysis: {
        analyzed_at: analysis.analyzedAt.toISOString(),
        truncated_plies: analysis.truncatedPlies,
        start_fen: analysis.startFen,
        sides: {
          white: {
            accuracy: analysis.whiteAccuracy,
            acpl: analysis.whiteAcpl,
            moves: analysis.whiteMoves,
            inaccuracies: analysis.whiteInaccuracies,
            mistakes: analysis.whiteMistakes,
            blunders: analysis.whiteBlunders,
          },
          black: {
            accuracy: analysis.blackAccuracy,
            acpl: analysis.blackAcpl,
            moves: analysis.blackMoves,
            inaccuracies: analysis.blackInaccuracies,
            mistakes: analysis.blackMistakes,
            blunders: analysis.blackBlunders,
          },
        },
        player_side: game.playerColor,
        graph,
        key_moves: keyMoves,
        moves: input.detail === 'full' ? moves.map((m) => this.moveWire(m)) : undefined,
      },
      data_coverage: local,
      definitions: ENGINE_METRIC_DEFINITIONS,
      warnings: [
        ...local.warnings,
        ...(analysis.truncatedPlies
          ? ['Game was truncated to ANALYSIS_MAX_PLIES for analysis.']
          : []),
      ],
    };
  }

  async getAccuracySummary(input: {
    username?: string;
    period?: '7d' | '30d' | '90d' | 'all';
    from?: Date;
    until?: Date;
    filters?: GameFilters;
  }) {
    const username = this.resolve(input.username);
    const player = await this.deps.players.findByUsername(username);
    const local = await this.deps.localData.describe(username);
    if (!player) {
      return emptySummary(username, local);
    }
    const key = this.activeProfileKey();
    const profile = key ? await this.deps.profiles.findByKey(key) : null;
    if (!profile) return emptySummary(username, local);

    const filters: GameFilters = { ...input.filters };
    const period = input.period ?? '30d';
    if (!input.from && !input.until && period !== 'all') {
      const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
      filters.from = new Date(this.now().getTime() - days * 86400000);
    }
    if (input.from) filters.from = input.from;
    if (input.until) filters.until = input.until;

    const rows = await this.deps.analyses.listAnalysesForPlayer(player.id, profile.id, filters);
    const playerAcc = rows.map((r) =>
      r.playerColor === 'white' ? r.whiteAccuracy : r.blackAccuracy,
    ).filter((n): n is number => n !== null);
    const playerAcpl = rows.map((r) =>
      r.playerColor === 'white' ? r.whiteAcpl : r.blackAcpl,
    ).filter((n): n is number => n !== null);
    const blunders = rows.map((r) =>
      r.playerColor === 'white' ? r.whiteBlunders : r.blackBlunders,
    );
    const mistakes = rows.map((r) =>
      r.playerColor === 'white' ? r.whiteMistakes : r.blackMistakes,
    );
    const inaccuracies = rows.map((r) =>
      r.playerColor === 'white' ? r.whiteInaccuracies : r.blackInaccuracies,
    );

    return {
      username,
      games_analyzed: rows.length,
      accuracy: { mean: mean(playerAcc) },
      acpl: { mean: mean(playerAcpl) },
      per_game: {
        inaccuracies: mean(inaccuracies),
        mistakes: mean(mistakes),
        blunders: mean(blunders),
      },
      low_sample: rows.length < 10,
      definitions: ENGINE_METRIC_DEFINITIONS,
      data_coverage: local,
      warnings: local.warnings,
    };
  }

  async getCriticalMoments(input: {
    username?: string;
    gameUrl?: string;
    minSeverity?: 'inaccuracy' | 'mistake' | 'blunder';
    limit?: number;
  }) {
    const username = this.resolve(input.username);
    const player = await this.deps.players.findByUsername(username);
    const local = await this.deps.localData.describe(username);
    if (!player) {
      return { username, moments: [], data_coverage: local, warnings: local.warnings };
    }
    const key = this.activeProfileKey();
    let profile = key ? await this.deps.profiles.findByKey(key) : null;
    let gameId: string | undefined;
    if (input.gameUrl) {
      const canonical = canonicalGameUrl(input.gameUrl);
      if (!canonical) throw new AppError('invalid_input', 'Invalid Chess.com game URL.');
      const game = await this.deps.games.findByUrl(player.id, canonical);
      if (!game) throw new AppError('game_not_found', 'Game not found in local database.');
      gameId = game.id;
      if (!profile) {
        const latest = await this.deps.analyses.findLatestForGame(game.id);
        if (latest) profile = await this.deps.profiles.findById(latest.profileId);
      }
    }
    if (!profile) {
      return { username, moments: [], data_coverage: local, warnings: local.warnings };
    }
    const min =
      input.minSeverity === 'inaccuracy' ? 1 : input.minSeverity === 'blunder' ? 3 : 2;
    const rows = await this.deps.analyses.listCriticalMoves({
      playerId: player.id,
      profileId: profile.id,
      minSeverity: min,
      limit: input.limit ?? 10,
      gameId,
    });
    return {
      username,
      moments: rows.map((m) => ({
        game_url: m.gameUrl,
        played_at: m.playedAt.toISOString(),
        time_class: m.timeClass,
        player_color: m.playerColor,
        opponent: m.opponent,
        result: m.result,
        ply: m.ply,
        move_number: m.moveNumber,
        mover: m.color === m.playerColor ? 'player' : 'opponent',
        san: m.san,
        best_san: m.bestSan,
        fen_before: m.fenBefore,
        win_loss: m.winLoss,
        cp_loss: m.cpLoss,
        move_accuracy: m.moveAccuracy,
        classification: severityLabel(m.severity as 0 | 1 | 2 | 3),
        phase: m.phase,
        missed_mate: m.missedMate,
        allowed_mate: m.allowedMate,
      })),
      definitions: ENGINE_METRIC_DEFINITIONS,
      data_coverage: local,
      warnings: local.warnings,
    };
  }

  private moveWire(m: {
    ply: number;
    moveNumber: number;
    color: 'white' | 'black';
    san: string;
    uci: string;
    fenBefore: string;
    bestSan: string | null;
    bestUci: string | null;
    bestPvSan: string[];
    evalBeforeCp: number | null;
    evalBeforeMate: number | null;
    evalAfterCp: number | null;
    evalAfterMate: number | null;
    winBefore: number;
    winAfter: number;
    winLoss: number;
    cpLoss: number;
    moveAccuracy: number;
    severity: number;
    phase: 'opening' | 'middlegame' | 'endgame';
    isBestMove: boolean;
    missedMate: boolean;
    allowedMate: boolean;
  }) {
    return {
      ply: m.ply,
      move_number: m.moveNumber,
      color: m.color,
      san: m.san,
      uci: m.uci,
      fen_before: m.fenBefore,
      best_san: m.bestSan,
      best_uci: m.bestUci,
      best_pv_san: m.bestPvSan,
      eval_before: { cp: m.evalBeforeCp, mate: m.evalBeforeMate },
      eval_after: { cp: m.evalAfterCp, mate: m.evalAfterMate },
      win_before: m.winBefore,
      win_after: m.winAfter,
      win_loss: m.winLoss,
      cp_loss: m.cpLoss,
      move_accuracy: m.moveAccuracy,
      classification: severityLabel(m.severity as 0 | 1 | 2 | 3),
      phase: m.phase,
      is_best_move: m.isBestMove,
      missed_mate: m.missedMate,
      allowed_mate: m.allowedMate,
      turning_point: m.winBefore >= 60 && m.winAfter <= 40,
    };
  }
}

function emptySummary(username: string, local: Awaited<ReturnType<LocalDataService['describe']>>) {
  return {
    username,
    games_analyzed: 0,
    accuracy: { mean: null },
    acpl: { mean: null },
    per_game: { inaccuracies: null, mistakes: null, blunders: null },
    low_sample: true,
    definitions: ENGINE_METRIC_DEFINITIONS,
    data_coverage: local,
    warnings: local.warnings,
  };
}
