import { eq } from 'drizzle-orm';

import type { DbExecutor } from '../db/client.js';
import { analysisProfiles } from '../db/schema.js';

export type AnalysisProfileRow = typeof analysisProfiles.$inferSelect;

export class AnalysisProfileRepository {
  constructor(private readonly db: DbExecutor) {}

  async upsert(input: {
    key: string;
    engineName: string;
    engineFingerprint: string;
    nodesPerPosition: number;
    threads: number;
    hashMb: number;
    multipv: number;
  }): Promise<AnalysisProfileRow> {
    const inserted = await this.db
      .insert(analysisProfiles)
      .values(input)
      .onConflictDoNothing({ target: analysisProfiles.key })
      .returning();
    if (inserted[0]) return inserted[0];
    const existing = await this.db
      .select()
      .from(analysisProfiles)
      .where(eq(analysisProfiles.key, input.key))
      .limit(1);
    return existing[0]!;
  }

  async findByKey(key: string): Promise<AnalysisProfileRow | null> {
    const rows = await this.db
      .select()
      .from(analysisProfiles)
      .where(eq(analysisProfiles.key, key))
      .limit(1);
    return rows[0] ?? null;
  }

  async findById(id: string): Promise<AnalysisProfileRow | null> {
    const rows = await this.db
      .select()
      .from(analysisProfiles)
      .where(eq(analysisProfiles.id, id))
      .limit(1);
    return rows[0] ?? null;
  }
}
