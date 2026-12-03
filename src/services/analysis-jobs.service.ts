import { EventEmitter } from 'node:events';

import type { Config } from '../config/env.js';
import type { Database } from '../db/client.js';
import { profileKey } from '../engine/fingerprint.js';
import type { ChessEngine } from '../engine/engine.types.js';
import type { AnalysisJobRepository } from '../repositories/analysis-job.repository.js';
import type { AnalysisProfileRepository } from '../repositories/analysis-profile.repository.js';
import type { GameAnalysisRepository } from '../repositories/game-analysis.repository.js';
import type { GameFilters, GameRepository, GameRow } from '../repositories/game.repository.js';
import type { PlayerRepository } from '../repositories/player.repository.js';
import { resolveUsername } from '../utils/chesscom-username.js';
import { AppError } from '../utils/errors.js';
import { canonicalGameUrl } from '../utils/game-url.js';

const ENQUEUE_LOCK_NS = 0x5c4e6;

export const analysisEvents = new EventEmitter();
analysisEvents.setMaxListeners(50);

export interface AnalysisJobsServiceDeps {
  config: Config;
  database: Database;
  players: PlayerRepository;
  games: GameRepository;
  profiles: AnalysisProfileRepository;
  jobs: AnalysisJobRepository;
  analyses: GameAnalysisRepository;
  getEngine: () => ChessEngine | null;
  defaultUsername: string;
  now?: () => Date;
}

export class AnalysisJobsService {
  private readonly now: () => Date;

  constructor(private readonly deps: AnalysisJobsServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private resolveUsername(username?: string): string {
    return resolveUsername(username, this.deps.defaultUsername);
  }

  async ensureActiveProfile() {
    const engine = this.deps.getEngine();
    if (!engine) {
      throw new AppError('engine_unavailable', 'Stockfish is not available on this server.');
    }
    const key = profileKey({
      fingerprint: engine.info.fingerprint,
      engineName: engine.info.name,
      nodes: this.deps.config.ANALYSIS_NODES_PER_POSITION,
      threads: this.deps.config.ANALYSIS_ENGINE_THREADS,
      hashMb: this.deps.config.ANALYSIS_ENGINE_HASH_MB,
      multipv: 1,
    });
    return this.deps.profiles.upsert({
      key,
      engineName: engine.info.name,
      engineFingerprint: engine.info.fingerprint,
      nodesPerPosition: this.deps.config.ANALYSIS_NODES_PER_POSITION,
      threads: this.deps.config.ANALYSIS_ENGINE_THREADS,
      hashMb: this.deps.config.ANALYSIS_ENGINE_HASH_MB,
      multipv: 1,
    });
  }

  async enqueue(input: {
    username?: string;
    gameUrls?: string[];
    filters?: GameFilters;
    limit?: number;
    force?: boolean;
    source?: 'tool' | 'cli';
    waitSeconds?: number;
  }) {
    if (!this.deps.config.ANALYSIS_ENABLED) {
      throw new AppError('analysis_disabled', 'Analysis is disabled (ANALYSIS_ENABLED=false).');
    }
    const username = this.resolveUsername(input.username);
    const player = await this.deps.players.findByUsername(username);
    if (!player) {
      return {
        status: 'noop' as const,
        username,
        batch_id: null,
        message: 'No synchronized player/games yet. Call sync_chesscom_games first.',
      };
    }

    const profile = await this.ensureActiveProfile();
    const limit = Math.min(
      input.limit ?? 10,
      this.deps.config.ANALYSIS_MAX_GAMES_PER_REQUEST,
    );
    const force = input.force === true;
    const source = input.source ?? 'tool';

    const locked = await this.deps.database.tryWithAdvisoryLock(
      ENQUEUE_LOCK_NS,
      player.id,
      async () => {
        const pending = await this.deps.jobs.countPending(player.id);
        if (pending >= this.deps.config.ANALYSIS_MAX_PENDING_JOBS) {
          throw new AppError(
            'analysis_queue_full',
            `Too many pending analysis jobs (${pending}). Wait for some to finish.`,
          );
        }

        const latest = await this.deps.jobs.latestBatchAt(player.id);
        const cooldown = this.deps.config.ANALYSIS_REQUEST_COOLDOWN_SECONDS;
        if (latest && cooldown > 0) {
          const elapsed = (this.now().getTime() - latest.getTime()) / 1000;
          if (elapsed < cooldown) {
            throw new AppError(
              'analysis_cooldown',
              `Wait ${Math.ceil(cooldown - elapsed)} seconds before starting another analysis job.`,
            );
          }
        }

        const since = new Date(this.now().getTime() - 24 * 60 * 60 * 1000);
        const used24h = await this.deps.jobs.countCreatedSince(player.id, since);
        const daily = this.deps.config.ANALYSIS_DAILY_GAME_LIMIT;
        const dailyRemaining =
          daily === 0 ? Number.POSITIVE_INFINITY : Math.max(0, daily - used24h);
        const pendingRemaining = Math.max(
          0,
          this.deps.config.ANALYSIS_MAX_PENDING_JOBS - pending,
        );
        const allowed = Math.min(limit, pendingRemaining, dailyRemaining);

        let candidates: GameRow[] = [];
        const notFound: string[] = [];
        if (input.gameUrls?.length) {
          for (const raw of input.gameUrls) {
            const canonical = canonicalGameUrl(raw);
            if (!canonical) {
              notFound.push(raw);
              continue;
            }
            const row = await this.deps.games.findByUrl(player.id, canonical);
            if (!row) notFound.push(raw);
            else candidates.push(row);
          }
          if (candidates.length === 0 && notFound.length > 0) {
            throw new AppError('game_not_found', 'None of the given game URLs were found locally.');
          }
        } else {
          const listed = await this.deps.games.listSummaries(player.id, input.filters ?? {}, {
            limit: Math.min(limit * 4, 200),
            offset: 0,
          });
          for (const summary of listed) {
            const full = await this.deps.games.findByUrl(player.id, summary.chesscomGameUrl);
            if (full) candidates.push(full);
          }
        }

        let skippedAnalyzed = 0;
        let skippedQueued = 0;
        let skippedIneligible = 0;
        const ineligible: Array<{ game_url: string; reason: string }> = [];
        const toEnqueue: typeof candidates = [];

        for (const game of candidates) {
          if (!game.sanMoves || game.sanMoves.length === 0) {
            skippedIneligible += 1;
            ineligible.push({ game_url: game.chesscomGameUrl, reason: 'no_moves' });
            continue;
          }
          if (!force) {
            const existing = await this.deps.analyses.findByGameProfile(game.id, profile.id);
            if (existing) {
              skippedAnalyzed += 1;
              continue;
            }
          }
          if (await this.deps.jobs.hasActiveJob(game.id, profile.id)) {
            skippedQueued += 1;
            continue;
          }
          toEnqueue.push(game);
        }

        let skippedBudget = 0;
        let selected = toEnqueue;
        if (selected.length > allowed) {
          skippedBudget = selected.length - allowed;
          selected = selected.slice(0, allowed);
        }

        if (selected.length === 0) {
          return {
            status: 'noop' as const,
            username,
            batch_id: null,
            profile,
            skippedAnalyzed,
            skippedQueued,
            skippedIneligible,
            skippedBudget,
            notFound,
            ineligible,
            used24h,
            pending,
          };
        }

        if (allowed === 0) {
          throw new AppError(
            'analysis_daily_limit',
            'Daily analysis game budget exhausted. Try again after the rolling 24h window resets.',
          );
        }

        const batch = await this.deps.jobs.createBatch({
          playerId: player.id,
          profileId: profile.id,
          source,
          selection: {
            game_urls: input.gameUrls ?? null,
            filters: input.filters ?? null,
            limit,
            force,
          },
          gamesSelected: selected.length,
          jobsCreated: 0,
          skippedAnalyzed,
          skippedQueued,
          skippedIneligible,
          skippedBudget,
        });

        const priority = selected.length <= 3 ? 10 : 0;
        const inserted = await this.deps.jobs.insertJobs(
          selected.map((g) => ({
            batchId: batch.id,
            playerId: player.id,
            gameId: g.id,
            profileId: profile.id,
            priority,
            maxAttempts: this.deps.config.ANALYSIS_MAX_ATTEMPTS,
            totalPlies: Math.min(g.sanMoves?.length ?? 0, this.deps.config.ANALYSIS_MAX_PLIES),
          })),
        );

        return {
          status: 'queued' as const,
          username,
          batch_id: batch.id,
          profile,
          jobs: inserted,
          games: selected,
          skippedAnalyzed,
          skippedQueued,
          skippedIneligible,
          skippedBudget,
          notFound,
          ineligible,
          used24h,
          pending: pending + inserted.length,
        };
      },
    );

    if (!locked.acquired) {
      throw new AppError('analysis_queue_full', 'Could not acquire analysis enqueue lock; try again.');
    }

    const result = locked.value;
    if (result.status !== 'noop' && result.batch_id) {
      analysisEvents.emit('enqueued', result.batch_id);
    }

    if (input.waitSeconds && input.waitSeconds > 0 && result.batch_id) {
      await this.waitForBatch(result.batch_id, input.waitSeconds * 1000);
    }

    return result;
  }

  async waitForBatch(batchId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const jobs = await this.deps.jobs.listJobsForBatch(batchId);
      if (jobs.length > 0 && jobs.every((j) => !['queued', 'running'].includes(j.status))) return;
      await new Promise<void>((resolve) => {
        const onDone = () => {
          clearTimeout(timer);
          analysisEvents.off('job_done', onDone);
          resolve();
        };
        const timer = setTimeout(onDone, 1_000);
        analysisEvents.once('job_done', onDone);
      });
    }
  }

  async getStatus(input: { username?: string; batchId?: string; waitSeconds?: number }) {
    const username = this.resolveUsername(input.username);
    const player = await this.deps.players.findByUsername(username);
    if (!player) {
      return { username, batches: [], worker: this.workerState() };
    }
    if (input.waitSeconds && input.waitSeconds > 0 && input.batchId) {
      await this.waitForBatch(input.batchId, input.waitSeconds * 1000);
    }
    const batches = input.batchId
      ? [await this.deps.jobs.getBatch(input.batchId)].filter(Boolean)
      : await this.deps.jobs.recentBatches(player.id, 5);
    const detailed = [];
    for (const batch of batches) {
      if (!batch || batch.playerId !== player.id) continue;
      const jobRows = await this.deps.jobs.listJobsForBatch(batch.id);
      const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, canceled: 0 };
      for (const j of jobRows) counts[j.status] += 1;
      const status =
        counts.queued + counts.running > 0
          ? 'running'
          : counts.failed > 0 && counts.succeeded > 0
            ? 'partial'
            : counts.failed > 0
              ? 'failed'
              : counts.canceled > 0 && counts.succeeded === 0
                ? 'canceled'
                : 'completed';
      detailed.push({
        batch_id: batch.id,
        created_at: batch.createdAt.toISOString(),
        status,
        counts,
        progress: {
          plies_done: jobRows.reduce((s, j) => s + j.progressPlies, 0),
          plies_total: jobRows.reduce((s, j) => s + j.totalPlies, 0),
        },
        failures: jobRows
          .filter((j) => j.status === 'failed')
          .slice(0, 20)
          .map((j) => ({
            job_id: j.id,
            error_code: j.errorCode,
            message: j.errorMessage,
          })),
      });
    }
    return {
      username,
      batches: detailed,
      worker: this.workerState(),
      budget: await this.budget(player.id),
    };
  }

  async cancel(input: { username?: string; batchId?: string; all?: boolean }) {
    const username = this.resolveUsername(input.username);
    const player = await this.deps.players.findByUsername(username);
    if (!player) throw new AppError('analysis_batch_not_found', 'No analysis batches found.');
    if (input.batchId) {
      const batch = await this.deps.jobs.getBatch(input.batchId);
      if (!batch || batch.playerId !== player.id) {
        throw new AppError('analysis_batch_not_found', 'Unknown analysis batch.');
      }
      const n = await this.deps.jobs.cancelBatch(input.batchId, player.id);
      analysisEvents.emit('canceled', input.batchId);
      return { canceled_jobs: n, batch_ids: [input.batchId] };
    }
    if (input.all) {
      const recent = await this.deps.jobs.recentBatches(player.id, 50);
      let total = 0;
      const ids: string[] = [];
      for (const b of recent) {
        const n = await this.deps.jobs.cancelBatch(b.id, player.id);
        if (n > 0) {
          total += n;
          ids.push(b.id);
        }
      }
      return { canceled_jobs: total, batch_ids: ids };
    }
    throw new AppError('invalid_input', 'Provide batch_id or all=true.');
  }

  private workerState() {
    return {
      mode: this.deps.config.ANALYSIS_WORKER_MODE,
      state: this.deps.config.ANALYSIS_ENABLED
        ? this.deps.getEngine()
          ? 'idle'
          : 'engine_unavailable'
        : 'disabled',
      workers: this.deps.config.ANALYSIS_WORKERS,
    };
  }

  private async budget(playerId: string) {
    const pending = await this.deps.jobs.countPending(playerId);
    const used = await this.deps.jobs.countCreatedSince(
      playerId,
      new Date(this.now().getTime() - 24 * 60 * 60 * 1000),
    );
    return {
      daily_limit: this.deps.config.ANALYSIS_DAILY_GAME_LIMIT,
      used_last_24h: used,
      pending_jobs: pending,
      max_pending_jobs: this.deps.config.ANALYSIS_MAX_PENDING_JOBS,
    };
  }
}
