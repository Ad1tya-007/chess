import { and, count, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';

import type { Db, DbExecutor } from '../db/client.js';
import { analysisBatches, analysisJobs } from '../db/schema.js';

export type AnalysisJobRow = typeof analysisJobs.$inferSelect;
export type AnalysisBatchRow = typeof analysisBatches.$inferSelect;

export class AnalysisJobRepository {
  constructor(private readonly db: DbExecutor) {}

  async createBatch(input: {
    playerId: string;
    profileId: string;
    source: 'tool' | 'cli';
    selection: Record<string, unknown>;
    gamesSelected: number;
    jobsCreated: number;
    skippedAnalyzed: number;
    skippedQueued: number;
    skippedIneligible: number;
    skippedBudget: number;
  }): Promise<AnalysisBatchRow> {
    const rows = await this.db.insert(analysisBatches).values(input).returning();
    return rows[0]!;
  }

  async insertJobs(
    jobs: Array<{
      batchId: string;
      playerId: string;
      gameId: string;
      profileId: string;
      priority: number;
      maxAttempts: number;
      totalPlies: number;
    }>,
  ): Promise<AnalysisJobRow[]> {
    if (jobs.length === 0) return [];
    return this.db.insert(analysisJobs).values(jobs).onConflictDoNothing().returning();
  }

  async claim(db: Db, workerId: string, leaseSeconds: number): Promise<AnalysisJobRow | null> {
    return db.transaction(async (tx) => {
      const candidates = await tx.execute(sql`
        select id from analysis_jobs
         where (status = 'queued' and run_after <= now())
            or (status = 'running' and locked_until < now() and attempts < max_attempts)
         order by priority desc, created_at
         limit 1
         for update skip locked
      `);
      const id = (candidates.rows[0] as { id?: string } | undefined)?.id;
      if (!id) return null;
      const updated = await tx
        .update(analysisJobs)
        .set({
          status: 'running',
          attempts: sql`${analysisJobs.attempts} + 1`,
          lockedBy: workerId,
          lockedUntil: sql`now() + make_interval(secs => ${leaseSeconds})`,
          startedAt: sql`coalesce(${analysisJobs.startedAt}, now())`,
          errorCode: null,
          errorMessage: null,
          updatedAt: new Date(),
        })
        .where(eq(analysisJobs.id, id))
        .returning();
      return updated[0] ?? null;
    });
  }

  async heartbeat(jobId: string, workerId: string, leaseSeconds: number, progressPlies: number) {
    await this.db
      .update(analysisJobs)
      .set({
        lockedUntil: sql`now() + make_interval(secs => ${leaseSeconds})`,
        progressPlies,
        updatedAt: new Date(),
      })
      .where(and(eq(analysisJobs.id, jobId), eq(analysisJobs.lockedBy, workerId)));
  }

  async succeed(jobId: string) {
    await this.db
      .update(analysisJobs)
      .set({
        status: 'succeeded',
        finishedAt: new Date(),
        lockedBy: null,
        lockedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(analysisJobs.id, jobId));
  }

  async fail(
    jobId: string,
    error: { code: string; message: string },
    opts: { retry: boolean; backoffSeconds?: number },
  ) {
    if (opts.retry) {
      await this.db
        .update(analysisJobs)
        .set({
          status: 'queued',
          runAfter: sql`now() + make_interval(secs => ${opts.backoffSeconds ?? 5})`,
          lockedBy: null,
          lockedUntil: null,
          errorCode: error.code,
          errorMessage: error.message,
          updatedAt: new Date(),
        })
        .where(eq(analysisJobs.id, jobId));
      return;
    }
    await this.db
      .update(analysisJobs)
      .set({
        status: 'failed',
        finishedAt: new Date(),
        lockedBy: null,
        lockedUntil: null,
        errorCode: error.code,
        errorMessage: error.message,
        updatedAt: new Date(),
      })
      .where(eq(analysisJobs.id, jobId));
  }

  async requeueOnShutdown(workerId: string) {
    await this.db
      .update(analysisJobs)
      .set({
        status: 'queued',
        attempts: sql`greatest(${analysisJobs.attempts} - 1, 0)`,
        lockedBy: null,
        lockedUntil: null,
        updatedAt: new Date(),
      })
      .where(and(eq(analysisJobs.status, 'running'), eq(analysisJobs.lockedBy, workerId)));
  }

  async cancelBatch(batchId: string, playerId: string): Promise<number> {
    await this.db
      .update(analysisBatches)
      .set({ canceledAt: new Date() })
      .where(and(eq(analysisBatches.id, batchId), eq(analysisBatches.playerId, playerId)));
    const updated = await this.db
      .update(analysisJobs)
      .set({
        status: 'canceled',
        finishedAt: new Date(),
        lockedBy: null,
        lockedUntil: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(analysisJobs.batchId, batchId),
          eq(analysisJobs.playerId, playerId),
          inArray(analysisJobs.status, ['queued', 'running']),
        ),
      )
      .returning({ id: analysisJobs.id });
    return updated.length;
  }

  async getBatch(batchId: string): Promise<AnalysisBatchRow | null> {
    const rows = await this.db
      .select()
      .from(analysisBatches)
      .where(eq(analysisBatches.id, batchId))
      .limit(1);
    return rows[0] ?? null;
  }

  async listJobsForBatch(batchId: string): Promise<AnalysisJobRow[]> {
    return this.db.select().from(analysisJobs).where(eq(analysisJobs.batchId, batchId));
  }

  async recentBatches(playerId: string, limit: number): Promise<AnalysisBatchRow[]> {
    return this.db
      .select()
      .from(analysisBatches)
      .where(eq(analysisBatches.playerId, playerId))
      .orderBy(desc(analysisBatches.createdAt))
      .limit(limit);
  }

  async countPending(playerId: string): Promise<number> {
    const rows = await this.db
      .select({ n: count() })
      .from(analysisJobs)
      .where(
        and(
          eq(analysisJobs.playerId, playerId),
          inArray(analysisJobs.status, ['queued', 'running']),
        ),
      );
    return Number(rows[0]?.n ?? 0);
  }

  async countCreatedSince(playerId: string, since: Date): Promise<number> {
    const rows = await this.db
      .select({ n: count() })
      .from(analysisJobs)
      .where(
        and(
          eq(analysisJobs.playerId, playerId),
          gte(analysisJobs.createdAt, since),
          sql`${analysisJobs.status} <> 'canceled'`,
        ),
      );
    return Number(rows[0]?.n ?? 0);
  }

  async latestBatchAt(playerId: string): Promise<Date | null> {
    const rows = await this.db
      .select({ createdAt: analysisBatches.createdAt })
      .from(analysisBatches)
      .where(eq(analysisBatches.playerId, playerId))
      .orderBy(desc(analysisBatches.createdAt))
      .limit(1);
    return rows[0]?.createdAt ?? null;
  }

  async failExpiredLeases() {
    await this.db
      .update(analysisJobs)
      .set({
        status: 'failed',
        finishedAt: new Date(),
        errorCode: 'lease_expired',
        errorMessage: 'Analysis worker lease expired.',
        lockedBy: null,
        lockedUntil: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(analysisJobs.status, 'running'),
          lt(analysisJobs.lockedUntil, new Date()),
          sql`${analysisJobs.attempts} >= ${analysisJobs.maxAttempts}`,
        ),
      );
  }

  async hasActiveJob(gameId: string, profileId: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: analysisJobs.id })
      .from(analysisJobs)
      .where(
        and(
          eq(analysisJobs.gameId, gameId),
          eq(analysisJobs.profileId, profileId),
          inArray(analysisJobs.status, ['queued', 'running']),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }
}
