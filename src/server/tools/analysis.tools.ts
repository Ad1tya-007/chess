import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import type { AnalysisJobsService } from '../../services/analysis-jobs.service.js';
import type { EngineAnalyticsService } from '../../services/engine-analytics.service.js';
import type { Logger } from '../../utils/logger.js';
import {
  fromDateInput,
  iso,
  opponentInput,
  parseFromDate,
  parseToDate,
  ratedInput,
  runTool,
  SOURCE_LOCAL,
  timeClassInput,
  timeControlInput,
  toDateInput,
  type UsernamePolicy,
} from './shared.js';

export function registerAnalysisTools(
  server: McpServer,
  jobs: AnalysisJobsService,
  analytics: EngineAnalyticsService,
  users: UsernamePolicy,
  logger: Logger,
  maxWaitSeconds: number,
): void {
  server.registerTool(
    'analyze_games',
    {
      title: 'Analyze games with Stockfish',
      description:
        'Queues Stockfish analysis of already-synced standard games. Returns a batch_id; poll ' +
        'get_analysis_status. Without game_urls, picks newest matching games not yet analyzed. ' +
        'Never contacts Chess.com. Structured numbers only — no coaching.',
      inputSchema: z
        .object({
          username: users.input,
          game_urls: z.array(z.string().url()).min(1).max(25).optional(),
          time_class: timeClassInput,
          result: z.enum(['win', 'loss', 'draw']).optional(),
          color: z.enum(['white', 'black']).optional(),
          from_date: fromDateInput,
          to_date: toDateInput,
          rated: ratedInput,
          opponent: opponentInput,
          time_control: timeControlInput,
          limit: z.number().int().min(1).max(200).optional(),
          force: z.boolean().optional(),
          wait_seconds: z.number().int().min(0).max(maxWaitSeconds).optional(),
        })
        .refine((v) => !(v.game_urls && (v.time_class || v.result || v.color || v.opponent)), {
          message: 'game_urls cannot be combined with filter fields',
        }),
      annotations: {
        title: 'Analyze games with Stockfish',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(logger, 'analyze_games', async () => {
        users.check(args.username);
        const result = await jobs.enqueue({
          username: args.username,
          gameUrls: args.game_urls,
          filters: {
            timeClass: args.time_class,
            result: args.result,
            color: args.color,
            from: parseFromDate(args.from_date),
            until: parseToDate(args.to_date),
            rated: args.rated,
            opponent: args.opponent,
            timeControl: args.time_control,
          },
          limit: args.limit,
          force: args.force,
          waitSeconds: args.wait_seconds,
          source: 'tool',
        });
        const queued =
          result.status !== 'noop' && 'jobs' in result && Array.isArray(result.jobs)
            ? result.jobs.length
            : 0;
        return {
          summary:
            result.status === 'noop'
              ? 'No games queued for analysis.'
              : `Queued ${queued} game(s) for Stockfish analysis.`,
          data: {
            username: result.username,
            source: SOURCE_LOCAL,
            generated_at: iso(new Date()),
            result: serialize(result),
            warnings: [],
          },
        };
      }),
  );

  server.registerTool(
    'get_analysis_status',
    {
      title: 'Analysis job status',
      description: 'Status of Stockfish analysis batches for the player.',
      inputSchema: z.object({
        username: users.input,
        batch_id: z.string().uuid().optional(),
        wait_seconds: z.number().int().min(0).max(maxWaitSeconds).optional(),
      }),
      annotations: {
        title: 'Analysis job status',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(logger, 'get_analysis_status', async () => {
        users.check(args.username);
        const status = await jobs.getStatus({
          username: args.username,
          batchId: args.batch_id,
          waitSeconds: args.wait_seconds,
        });
        return {
          summary: `Analysis status for ${status.username}.`,
          data: {
            source: SOURCE_LOCAL,
            generated_at: iso(new Date()),
            ...status,
            warnings: [],
          },
        };
      }),
  );

  server.registerTool(
    'cancel_analysis',
    {
      title: 'Cancel analysis',
      description: 'Cancel queued/running Stockfish analysis jobs for a batch or all batches.',
      inputSchema: z
        .object({
          username: users.input,
          batch_id: z.string().uuid().optional(),
          all: z.boolean().optional(),
        })
        .refine((v) => Boolean(v.batch_id) !== Boolean(v.all), {
          message: 'Provide exactly one of batch_id or all',
        }),
      annotations: {
        title: 'Cancel analysis',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(logger, 'cancel_analysis', async () => {
        users.check(args.username);
        const result = await jobs.cancel({
          username: args.username,
          batchId: args.batch_id,
          all: args.all,
        });
        return {
          summary: `Canceled ${result.canceled_jobs} job(s).`,
          data: {
            source: SOURCE_LOCAL,
            generated_at: iso(new Date()),
            ...result,
            warnings: [],
          },
        };
      }),
  );

  server.registerTool(
    'get_game_analysis',
    {
      title: 'Game analysis',
      description:
        'Stockfish accuracy graph and key moments for one synced game. Structured data only.',
      inputSchema: z.object({
        username: users.input,
        game_url: z.string().url(),
        detail: z.enum(['graph', 'full']).optional(),
      }),
      annotations: {
        title: 'Game analysis',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(logger, 'get_game_analysis', async () => {
        users.check(args.username);
        const result = await analytics.getGameAnalysis({
          username: args.username,
          gameUrl: args.game_url,
          detail: args.detail,
        });
        return {
          summary: `Game analysis status: ${result.status}.`,
          data: {
            source: SOURCE_LOCAL,
            generated_at: iso(new Date()),
            ...result,
          },
        };
      }),
  );

  server.registerTool(
    'get_accuracy_summary',
    {
      title: 'Accuracy summary',
      description:
        'Aggregate Stockfish accuracy / ACPL / mistake rates over analyzed games. Not Chess.com Accuracy.',
      inputSchema: z.object({
        username: users.input,
        period: z.enum(['7d', '30d', '90d', 'all']).optional(),
        from_date: fromDateInput,
        to_date: toDateInput,
        time_class: timeClassInput,
        color: z.enum(['white', 'black']).optional(),
        rated: ratedInput,
        opponent: opponentInput,
        time_control: timeControlInput,
      }),
      annotations: {
        title: 'Accuracy summary',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(logger, 'get_accuracy_summary', async () => {
        users.check(args.username);
        const result = await analytics.getAccuracySummary({
          username: args.username,
          period: args.period,
          from: parseFromDate(args.from_date),
          until: parseToDate(args.to_date),
          filters: {
            timeClass: args.time_class,
            color: args.color,
            rated: args.rated,
            opponent: args.opponent,
            timeControl: args.time_control,
          },
        });
        return {
          summary: `Accuracy over ${result.games_analyzed} analyzed game(s); mean ${result.accuracy.mean ?? 'n/a'}.`,
          data: {
            source: SOURCE_LOCAL,
            generated_at: iso(new Date()),
            ...result,
          },
        };
      }),
  );

  server.registerTool(
    'get_critical_moments',
    {
      title: 'Critical moments',
      description:
        'Largest Stockfish win% swings (mistakes/blunders) across analyzed games. Structured data only.',
      inputSchema: z.object({
        username: users.input,
        game_url: z.string().url().optional(),
        min_severity: z.enum(['inaccuracy', 'mistake', 'blunder']).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: {
        title: 'Critical moments',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      runTool(logger, 'get_critical_moments', async () => {
        users.check(args.username);
        const result = await analytics.getCriticalMoments({
          username: args.username,
          gameUrl: args.game_url,
          minSeverity: args.min_severity,
          limit: args.limit,
        });
        return {
          summary: `${result.moments.length} critical moment(s).`,
          data: {
            source: SOURCE_LOCAL,
            generated_at: iso(new Date()),
            ...result,
          },
        };
      }),
  );
}

function serialize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => {
      if (v instanceof Date) return v.toISOString();
      return v;
    }),
  );
}
