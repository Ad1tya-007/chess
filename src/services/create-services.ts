import { ChessComClient } from '../clients/chesscom.client.js';
import type { Config } from '../config/env.js';
import type { Database } from '../db/client.js';
import type { ChessEngine } from '../engine/engine.types.js';
import { UciEngine } from '../engine/uci-engine.js';
import { ArchiveRepository } from '../repositories/archive.repository.js';
import { AnalysisJobRepository } from '../repositories/analysis-job.repository.js';
import { AnalysisProfileRepository } from '../repositories/analysis-profile.repository.js';
import { GameAnalysisRepository } from '../repositories/game-analysis.repository.js';
import { GameRepository } from '../repositories/game.repository.js';
import { PlayerRepository } from '../repositories/player.repository.js';
import { SyncRunRepository } from '../repositories/sync-run.repository.js';
import type { Logger } from '../utils/logger.js';
import { AnalysisWorker } from '../workers/analysis-worker.js';
import { AnalyticsService } from './analytics.service.js';
import { AnalysisJobsService } from './analysis-jobs.service.js';
import { EngineAnalyticsService } from './engine-analytics.service.js';
import { GameService } from './game.service.js';
import { LocalDataService } from './local-data.service.js';
import { PlayerService } from './player.service.js';
import { SyncService } from './sync.service.js';

export interface Services {
  chessCom: ChessComClient;
  repositories: {
    players: PlayerRepository;
    games: GameRepository;
    archives: ArchiveRepository;
    syncRuns: SyncRunRepository;
    analysisProfiles: AnalysisProfileRepository;
    analysisJobs: AnalysisJobRepository;
    gameAnalyses: GameAnalysisRepository;
  };
  localData: LocalDataService;
  player: PlayerService;
  sync: SyncService;
  games: GameService;
  analytics: AnalyticsService;
  analysisJobs: AnalysisJobsService | null;
  engineAnalytics: EngineAnalyticsService | null;
  analysisWorker: AnalysisWorker | null;
  getEngine: () => ChessEngine | null;
}

/** Builds long-lived services once per process; MCP servers created per request share them. */
export function createServices(
  config: Config,
  database: Database,
  logger: Logger,
  overrides: {
    chessCom?: ChessComClient;
    now?: () => Date;
    createEngine?: () => Promise<ChessEngine>;
  } = {},
): Services {
  const chessCom =
    overrides.chessCom ??
    new ChessComClient({
      userAgent: config.CHESSCOM_USER_AGENT,
      timeoutMs: config.REQUEST_TIMEOUT_MS,
      logger: logger.child({ component: 'chesscom' }),
    });
  const now = overrides.now;
  const defaultUsername = config.CHESSCOM_USERNAME;

  const repositories = {
    players: new PlayerRepository(database.db),
    games: new GameRepository(database.db),
    archives: new ArchiveRepository(database.db),
    syncRuns: new SyncRunRepository(database.db),
    analysisProfiles: new AnalysisProfileRepository(database.db),
    analysisJobs: new AnalysisJobRepository(database.db),
    gameAnalyses: new GameAnalysisRepository(database.db),
  };
  const localData = new LocalDataService({
    players: repositories.players,
    games: repositories.games,
    archives: repositories.archives,
    syncRuns: repositories.syncRuns,
    ...(now ? { now } : {}),
  });

  let engineRef: ChessEngine | null = null;
  const getEngine = () => engineRef;

  let analysisWorker: AnalysisWorker | null = null;
  let analysisJobs: AnalysisJobsService | null = null;
  let engineAnalytics: EngineAnalyticsService | null = null;

  if (config.ANALYSIS_ENABLED) {
    const createEngine =
      overrides.createEngine ??
      (async () =>
        UciEngine.create({
          path: config.STOCKFISH_PATH,
          threads: config.ANALYSIS_ENGINE_THREADS,
          hashMb: config.ANALYSIS_ENGINE_HASH_MB,
        }));

    analysisWorker = new AnalysisWorker({
      config,
      database,
      jobs: repositories.analysisJobs,
      games: repositories.games,
      analyses: repositories.gameAnalyses,
      createEngine: async () => {
        const engine = await createEngine();
        engineRef = engine;
        return engine;
      },
      logger: logger.child({ component: 'analysis-worker' }),
    });

    analysisJobs = new AnalysisJobsService({
      config,
      database,
      players: repositories.players,
      games: repositories.games,
      profiles: repositories.analysisProfiles,
      jobs: repositories.analysisJobs,
      analyses: repositories.gameAnalyses,
      getEngine,
      defaultUsername,
      ...(now ? { now } : {}),
    });

    engineAnalytics = new EngineAnalyticsService({
      config,
      players: repositories.players,
      games: repositories.games,
      profiles: repositories.analysisProfiles,
      jobs: repositories.analysisJobs,
      analyses: repositories.gameAnalyses,
      localData,
      getEngine,
      defaultUsername,
      ...(now ? { now } : {}),
    });
  }

  return {
    chessCom,
    repositories,
    localData,
    player: new PlayerService({ client: chessCom, localData, defaultUsername }),
    sync: new SyncService({
      database,
      client: chessCom,
      players: repositories.players,
      games: repositories.games,
      archives: repositories.archives,
      syncRuns: repositories.syncRuns,
      logger: logger.child({ component: 'sync' }),
      defaultUsername,
      maxMonthsPerCall: config.MAX_SYNC_MONTHS_PER_CALL,
      cooldownSeconds: config.SYNC_COOLDOWN_SECONDS,
      ...(now ? { now } : {}),
    }),
    games: new GameService({
      games: repositories.games,
      localData,
      defaultUsername,
      defaultLimit: config.DEFAULT_GAME_LIMIT,
    }),
    analytics: new AnalyticsService({
      games: repositories.games,
      localData,
      defaultUsername,
      ...(now ? { now } : {}),
    }),
    analysisJobs,
    engineAnalytics,
    analysisWorker,
    getEngine,
  };
}
