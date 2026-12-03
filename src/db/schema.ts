import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { GAME_RESULTS, PLAYER_COLORS } from '../domain/game.types.js';

export const gameResultEnum = pgEnum('game_result', GAME_RESULTS);
export const playerColorEnum = pgEnum('player_color', PLAYER_COLORS);
export const syncStatusEnum = pgEnum('sync_status', ['running', 'success', 'failed']);

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const players = pgTable(
  'players',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chesscomUsername: text('chesscom_username').notNull().unique(),
    profileUrl: text('profile_url'),
    country: text('country'),
    title: text('title'),
    name: text('name'),
    joinedAt: timestamp('joined_at', { withTimezone: true }),
    lastProfileSyncAt: timestamp('last_profile_sync_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    check(
      'players_chesscom_username_lowercase',
      sql`${table.chesscomUsername} = lower(${table.chesscomUsername})`,
    ),
  ],
);

export const games = pgTable(
  'games',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerId: uuid('player_id')
      .notNull()
      .references(() => players.id, { onDelete: 'cascade' }),
    chesscomGameUrl: text('chesscom_game_url').notNull(),
    playedAt: timestamp('played_at', { withTimezone: true }).notNull(),
    timeClass: text('time_class'),
    timeControl: text('time_control'),
    rated: boolean('rated'),
    whiteUsername: text('white_username').notNull(),
    blackUsername: text('black_username').notNull(),
    whiteRating: integer('white_rating'),
    blackRating: integer('black_rating'),
    /** Normalized from the configured player's perspective. */
    result: gameResultEnum('result').notNull(),
    /** Player's Chess.com result code; null for pre-migration rows or unknown codes. */
    playerResultCode: text('player_result_code'),
    /**
     * How the game ended (opponent loss code on wins; player's code on losses/draws).
     * Null for pre-migration rows or when only a PGN Result tag was available.
     */
    termination: text('termination'),
    playerColor: playerColorEnum('player_color').notNull(),
    opponentUsername: text('opponent_username').notNull(),
    opponentRating: integer('opponent_rating'),
    eco: text('eco'),
    openingName: text('opening_name'),
    pgn: text('pgn').notNull(),
    /** SAN move list; null when the PGN could not be parsed reliably. */
    sanMoves: jsonb('san_moves').$type<string[]>(),
    ...timestamps,
  },
  (table) => [
    // Per player: a game between two synced players is stored once from each perspective.
    uniqueIndex('games_player_game_url_key').on(table.playerId, table.chesscomGameUrl),
    index('games_player_played_at_idx').on(table.playerId, table.playedAt.desc()),
    index('games_player_time_class_played_at_idx').on(
      table.playerId,
      table.timeClass,
      table.playedAt.desc(),
    ),
    index('games_player_color_idx').on(table.playerId, table.playerColor),
    index('games_player_eco_idx').on(table.playerId, table.eco),
    index('games_player_opponent_username_idx').on(table.playerId, table.opponentUsername),
    index('games_player_rated_idx').on(table.playerId, table.rated),
    index('games_player_termination_idx').on(table.playerId, table.termination),
  ],
);

/** Per-month Chess.com archive state, so unchanged archives can be skipped via ETag. */
export const chesscomArchives = pgTable(
  'chesscom_archives',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerId: uuid('player_id')
      .notNull()
      .references(() => players.id, { onDelete: 'cascade' }),
    year: integer('year').notNull(),
    month: integer('month').notNull(),
    etag: text('etag'),
    lastModified: text('last_modified'),
    /** Last time Chess.com was asked about this archive (200 or 304). */
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    /** Last time the archive was downloaded with changed content. */
    lastChangedAt: timestamp('last_changed_at', { withTimezone: true }),
    /** Games in the archive at the last download, before filtering. */
    gamesCount: integer('games_count'),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('chesscom_archives_player_month_key').on(table.playerId, table.year, table.month),
    check('chesscom_archives_month_range', sql`${table.month} between 1 and 12`),
    check('chesscom_archives_year_range', sql`${table.year} between 2000 and 2100`),
  ],
);

export const syncRuns = pgTable(
  'sync_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerId: uuid('player_id')
      .notNull()
      .references(() => players.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    status: syncStatusEnum('status').notNull().default('running'),
    archivesChecked: integer('archives_checked').notNull().default(0),
    gamesSeen: integer('games_seen').notNull().default(0),
    gamesInserted: integer('games_inserted').notNull().default(0),
    gamesUpdated: integer('games_updated').notNull().default(0),
    errorMessage: text('error_message'),
  },
  (table) => [index('sync_runs_player_started_at_idx').on(table.playerId, table.startedAt.desc())],
);

export const analysisJobStatusEnum = pgEnum('analysis_job_status', [
  'queued',
  'running',
  'succeeded',
  'failed',
  'canceled',
]);

export const gamePhaseEnum = pgEnum('game_phase', ['opening', 'middlegame', 'endgame']);

export const analysisProfiles = pgTable(
  'analysis_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: text('key').notNull().unique(),
    engineName: text('engine_name').notNull(),
    engineFingerprint: text('engine_fingerprint').notNull(),
    nodesPerPosition: integer('nodes_per_position').notNull(),
    threads: smallint('threads').notNull(),
    hashMb: smallint('hash_mb').notNull(),
    multipv: smallint('multipv').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('analysis_profiles_nodes_positive', sql`${table.nodesPerPosition} > 0`),
    check('analysis_profiles_threads_positive', sql`${table.threads} > 0`),
    check('analysis_profiles_hash_positive', sql`${table.hashMb} > 0`),
    check('analysis_profiles_multipv_positive', sql`${table.multipv} > 0`),
  ],
);

export const analysisBatches = pgTable(
  'analysis_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerId: uuid('player_id')
      .notNull()
      .references(() => players.id, { onDelete: 'cascade' }),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => analysisProfiles.id),
    source: text('source').notNull(),
    selection: jsonb('selection').$type<Record<string, unknown>>().notNull(),
    gamesSelected: integer('games_selected').notNull().default(0),
    jobsCreated: integer('jobs_created').notNull().default(0),
    skippedAnalyzed: integer('skipped_analyzed').notNull().default(0),
    skippedQueued: integer('skipped_queued').notNull().default(0),
    skippedIneligible: integer('skipped_ineligible').notNull().default(0),
    skippedBudget: integer('skipped_budget').notNull().default(0),
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('analysis_batches_player_created_at_idx').on(table.playerId, table.createdAt.desc()),
    check('analysis_batches_source_check', sql`${table.source} in ('tool', 'cli')`),
  ],
);

export const analysisJobs = pgTable(
  'analysis_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => analysisBatches.id, { onDelete: 'cascade' }),
    playerId: uuid('player_id')
      .notNull()
      .references(() => players.id, { onDelete: 'cascade' }),
    gameId: uuid('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => analysisProfiles.id),
    status: analysisJobStatusEnum('status').notNull().default('queued'),
    priority: smallint('priority').notNull().default(0),
    attempts: smallint('attempts').notNull().default(0),
    maxAttempts: smallint('max_attempts').notNull().default(3),
    runAfter: timestamp('run_after', { withTimezone: true }).notNull().defaultNow(),
    lockedBy: text('locked_by'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    progressPlies: smallint('progress_plies').notNull().default(0),
    totalPlies: smallint('total_plies').notNull().default(0),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('analysis_jobs_active_game_profile_key')
      .on(table.gameId, table.profileId)
      .where(sql`${table.status} in ('queued', 'running')`),
    index('analysis_jobs_claim_idx').on(
      table.status,
      table.priority.desc(),
      table.runAfter,
      table.createdAt,
    ),
    index('analysis_jobs_batch_idx').on(table.batchId),
    index('analysis_jobs_player_created_at_idx').on(table.playerId, table.createdAt.desc()),
  ],
);

export type PhaseStats = Record<
  'white' | 'black',
  Record<
    'opening' | 'middlegame' | 'endgame',
    {
      moves: number;
      accuracySum: number;
      cpLossSum: number;
      inaccuracies: number;
      mistakes: number;
      blunders: number;
    }
  >
>;

export const gameAnalyses = pgTable(
  'game_analyses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    gameId: uuid('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    playerId: uuid('player_id')
      .notNull()
      .references(() => players.id, { onDelete: 'cascade' }),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => analysisProfiles.id),
    movesHash: text('moves_hash').notNull(),
    classifierVersion: smallint('classifier_version').notNull(),
    startFen: text('start_fen'),
    plies: smallint('plies').notNull(),
    truncatedPlies: boolean('truncated_plies').notNull().default(false),
    startEvalCp: integer('start_eval_cp'),
    startEvalMate: smallint('start_eval_mate'),
    whiteAccuracy: doublePrecision('white_accuracy'),
    blackAccuracy: doublePrecision('black_accuracy'),
    whiteAcpl: doublePrecision('white_acpl'),
    blackAcpl: doublePrecision('black_acpl'),
    whiteMoves: smallint('white_moves').notNull().default(0),
    blackMoves: smallint('black_moves').notNull().default(0),
    whiteInaccuracies: smallint('white_inaccuracies').notNull().default(0),
    whiteMistakes: smallint('white_mistakes').notNull().default(0),
    whiteBlunders: smallint('white_blunders').notNull().default(0),
    blackInaccuracies: smallint('black_inaccuracies').notNull().default(0),
    blackMistakes: smallint('black_mistakes').notNull().default(0),
    blackBlunders: smallint('black_blunders').notNull().default(0),
    phaseStats: jsonb('phase_stats').$type<PhaseStats>().notNull(),
    positionsEvaluated: smallint('positions_evaluated').notNull().default(0),
    engineMs: integer('engine_ms').notNull().default(0),
    analyzedAt: timestamp('analyzed_at', { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex('game_analyses_game_profile_key').on(table.gameId, table.profileId),
    index('game_analyses_player_profile_idx').on(table.playerId, table.profileId),
  ],
);

export const gameAnalysisMoves = pgTable(
  'game_analysis_moves',
  {
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => gameAnalyses.id, { onDelete: 'cascade' }),
    ply: smallint('ply').notNull(),
    moveNumber: smallint('move_number').notNull(),
    color: playerColorEnum('color').notNull(),
    san: text('san').notNull(),
    uci: text('uci').notNull(),
    fenBefore: text('fen_before').notNull(),
    evalBeforeKind: text('eval_before_kind').notNull(),
    evalBeforeCp: integer('eval_before_cp'),
    evalBeforeMate: smallint('eval_before_mate'),
    evalAfterKind: text('eval_after_kind').notNull(),
    evalAfterCp: integer('eval_after_cp'),
    evalAfterMate: smallint('eval_after_mate'),
    bestUci: text('best_uci'),
    bestSan: text('best_san'),
    bestPvSan: jsonb('best_pv_san').$type<string[]>().notNull().default([]),
    searchDepth: smallint('search_depth'),
    winBefore: doublePrecision('win_before').notNull(),
    winAfter: doublePrecision('win_after').notNull(),
    winLoss: doublePrecision('win_loss').notNull(),
    cpLoss: smallint('cp_loss').notNull(),
    moveAccuracy: doublePrecision('move_accuracy').notNull(),
    severity: smallint('severity').notNull().default(0),
    isBestMove: boolean('is_best_move').notNull().default(false),
    missedMate: boolean('missed_mate').notNull().default(false),
    allowedMate: boolean('allowed_mate').notNull().default(false),
    phase: gamePhaseEnum('phase').notNull(),
  },
  (table) => [
    uniqueIndex('game_analysis_moves_pk').on(table.analysisId, table.ply),
    index('game_analysis_moves_severity_idx')
      .on(table.analysisId, table.severity)
      .where(sql`${table.severity} >= 1`),
  ],
);
