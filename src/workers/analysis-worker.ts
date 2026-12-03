import { Chess } from 'chess.js';
import { hostname } from 'node:os';

import type { Config } from '../config/env.js';
import type { Database } from '../db/client.js';
import type { WhitePovEval } from '../domain/engine-analysis.types.js';
import {
  buildGameAnalysis,
  classifyMove,
  terminalEval,
  toWhitePov,
} from '../domain/engine-metrics.js';
import { replaySanMoves } from '../domain/game-replay.js';
import type { ChessEngine } from '../engine/engine.types.js';
import { EngineError } from '../engine/engine.types.js';
import type { AnalysisJobRepository, AnalysisJobRow } from '../repositories/analysis-job.repository.js';
import type { GameAnalysisRepository } from '../repositories/game-analysis.repository.js';
import type { GameRepository } from '../repositories/game.repository.js';
import { analysisEvents } from '../services/analysis-jobs.service.js';
import type { Logger } from '../utils/logger.js';

export interface AnalysisWorkerDeps {
  config: Config;
  database: Database;
  jobs: AnalysisJobRepository;
  games: GameRepository;
  analyses: GameAnalysisRepository;
  createEngine: () => Promise<ChessEngine>;
  logger: Logger;
  workerIndex?: number;
}

export class AnalysisWorker {
  private running = false;
  private stopping = false;
  private engine: ChessEngine | null = null;
  private readonly workerId: string;
  private abort: AbortController | null = null;

  constructor(private readonly deps: AnalysisWorkerDeps) {
    this.workerId = `${hostname()}:${process.pid}:${deps.workerIndex ?? 0}`;
  }

  getEngine(): ChessEngine | null {
    return this.engine;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.engine = await this.deps.createEngine();
    void this.loop();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.abort?.abort();
    await this.deps.jobs.requeueOnShutdown(this.workerId);
    await this.engine?.close();
    this.engine = null;
    this.running = false;
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.deps.jobs.failExpiredLeases();
        const job = await this.deps.jobs.claim(
          this.deps.database.db,
          this.workerId,
          this.deps.config.ANALYSIS_JOB_LEASE_SECONDS,
        );
        if (!job) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(t);
              analysisEvents.off('enqueued', done);
              resolve();
            };
            const t = setTimeout(done, 2_000);
            analysisEvents.once('enqueued', done);
          });
          continue;
        }
        await this.runJob(job);
        analysisEvents.emit('job_done', job.batchId);
      } catch (error) {
        this.deps.logger.error(
          { err: { message: (error as Error).message } },
          'Analysis worker loop error',
        );
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }

  private async runJob(job: AnalysisJobRow): Promise<void> {
    this.abort = new AbortController();
    const engine = this.engine;
    if (!engine) {
      await this.deps.jobs.fail(
        job.id,
        { code: 'engine_unavailable', message: 'No engine' },
        { retry: true, backoffSeconds: 30 },
      );
      return;
    }

    const gameRow = await this.deps.games.findById(job.gameId);
    if (!gameRow) {
      await this.deps.jobs.fail(
        job.id,
        { code: 'game_deleted', message: 'Game no longer exists.' },
        { retry: false },
      );
      return;
    }

    const replay = replaySanMoves(gameRow.sanMoves, {
      pgn: gameRow.pgn,
      maxPlies: this.deps.config.ANALYSIS_MAX_PLIES,
    });
    if (!replay.ok) {
      await this.deps.jobs.fail(
        job.id,
        { code: replay.error, message: `Game is not analyzable (${replay.error}).` },
        { retry: false },
      );
      return;
    }

    try {
      await engine.newGame();
      const started = Date.now();
      let positions = 0;
      const classified = [];
      const uciSoFar: string[] = [];

      const startSide = (replay.value.startFen?.split(' ')[1] ?? 'w') === 'w' ? 'white' : 'black';
      const startSearch = await engine.search({
        startFen: replay.value.startFen,
        moves: [],
        nodes: this.deps.config.ANALYSIS_NODES_PER_POSITION,
        timeoutMs: this.deps.config.ANALYSIS_POSITION_TIMEOUT_MS,
        signal: this.abort.signal,
      });
      positions += 1;
      let evalBefore: WhitePovEval = toWhitePov(startSide, startSearch.score);
      let pendingBest = {
        bestUci: startSearch.bestUci,
        bestSan: null as string | null,
        depth: startSearch.depth,
      };

      for (const move of replay.value.moves) {
        if (this.stopping || this.abort.signal.aborted) {
          await this.deps.jobs.requeueOnShutdown(this.workerId);
          return;
        }

        // Best move was computed for fen_before on the previous search (or start).
        if (pendingBest.bestUci) {
          try {
            const tmp = new Chess(move.fenBefore);
            const played = tmp.move({
              from: pendingBest.bestUci.slice(0, 2),
              to: pendingBest.bestUci.slice(2, 4),
              promotion: pendingBest.bestUci.length > 4 ? pendingBest.bestUci[4] : undefined,
            });
            pendingBest.bestSan = played?.san ?? null;
          } catch {
            pendingBest.bestSan = null;
          }
        }

        uciSoFar.push(move.uci);
        const afterBoard = new Chess(move.fenBefore);
        afterBoard.move(move.san);

        let evalAfter: WhitePovEval;
        let nextBest = { bestUci: null as string | null, bestSan: null as string | null, depth: null as number | null };
        if (afterBoard.isGameOver()) {
          const term = afterBoard.isCheckmate()
            ? 'checkmate'
            : afterBoard.isStalemate()
              ? 'stalemate'
              : afterBoard.isInsufficientMaterial()
                ? 'insufficient'
                : null;
          evalAfter = terminalEval(term, afterBoard.turn() === 'w' ? 'white' : 'black');
        } else {
          const afterSearch = await engine.search({
            startFen: replay.value.startFen,
            moves: [...uciSoFar],
            nodes: this.deps.config.ANALYSIS_NODES_PER_POSITION,
            timeoutMs: this.deps.config.ANALYSIS_POSITION_TIMEOUT_MS,
            signal: this.abort.signal,
          });
          positions += 1;
          evalAfter = toWhitePov(afterBoard.turn() === 'w' ? 'white' : 'black', afterSearch.score);
          nextBest = {
            bestUci: afterSearch.bestUci,
            bestSan: null,
            depth: afterSearch.depth,
          };
        }

        classified.push(
          classifyMove({
            ply: move.ply,
            moveNumber: move.moveNumber,
            color: move.color,
            san: move.san,
            uci: move.uci,
            fenBefore: move.fenBefore,
            evalBefore,
            evalAfter,
            bestUci: pendingBest.bestUci,
            bestSan: pendingBest.bestSan,
            bestPvSan: [],
            searchDepth: pendingBest.depth,
          }),
        );

        evalBefore = evalAfter;
        pendingBest = nextBest;

        if (move.ply % 5 === 0) {
          await this.deps.jobs.heartbeat(
            job.id,
            this.workerId,
            this.deps.config.ANALYSIS_JOB_LEASE_SECONDS,
            move.ply,
          );
        }
      }

      const computed = buildGameAnalysis({
        movesHash: replay.value.movesHash,
        startFen: replay.value.startFen,
        truncatedPlies: replay.value.truncated,
        startEval: classified[0]?.evalBefore ?? evalBefore,
        moves: classified,
        positionsEvaluated: positions,
        engineMs: Date.now() - started,
      });

      await this.deps.analyses.saveComputed({
        gameId: gameRow.id,
        playerId: job.playerId,
        profileId: job.profileId,
        computed,
      });
      await this.deps.jobs.succeed(job.id);
    } catch (error) {
      const retryable = error instanceof EngineError ? error.retryable : true;
      const code = error instanceof EngineError ? error.code : 'internal_error';
      const attemptsLeft = job.attempts < job.maxAttempts;
      await this.deps.jobs.fail(
        job.id,
        {
          code,
          message: error instanceof Error ? error.message : 'Analysis failed',
        },
        {
          retry: retryable && attemptsLeft,
          backoffSeconds: Math.min(60, 2 ** job.attempts),
        },
      );
    } finally {
      this.abort = null;
    }
  }
}
