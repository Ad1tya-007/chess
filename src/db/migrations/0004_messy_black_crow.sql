CREATE TYPE "public"."analysis_job_status" AS ENUM('queued', 'running', 'succeeded', 'failed', 'canceled');--> statement-breakpoint
CREATE TYPE "public"."game_phase" AS ENUM('opening', 'middlegame', 'endgame');--> statement-breakpoint
CREATE TABLE "analysis_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"player_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"source" text NOT NULL,
	"selection" jsonb NOT NULL,
	"games_selected" integer DEFAULT 0 NOT NULL,
	"jobs_created" integer DEFAULT 0 NOT NULL,
	"skipped_analyzed" integer DEFAULT 0 NOT NULL,
	"skipped_queued" integer DEFAULT 0 NOT NULL,
	"skipped_ineligible" integer DEFAULT 0 NOT NULL,
	"skipped_budget" integer DEFAULT 0 NOT NULL,
	"canceled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analysis_batches_source_check" CHECK ("analysis_batches"."source" in ('tool', 'cli'))
);
--> statement-breakpoint
CREATE TABLE "analysis_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"player_id" uuid NOT NULL,
	"game_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"status" "analysis_job_status" DEFAULT 'queued' NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"max_attempts" smallint DEFAULT 3 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_by" text,
	"locked_until" timestamp with time zone,
	"progress_plies" smallint DEFAULT 0 NOT NULL,
	"total_plies" smallint DEFAULT 0 NOT NULL,
	"error_code" text,
	"error_message" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analysis_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"engine_name" text NOT NULL,
	"engine_fingerprint" text NOT NULL,
	"nodes_per_position" integer NOT NULL,
	"threads" smallint NOT NULL,
	"hash_mb" smallint NOT NULL,
	"multipv" smallint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analysis_profiles_key_unique" UNIQUE("key"),
	CONSTRAINT "analysis_profiles_nodes_positive" CHECK ("analysis_profiles"."nodes_per_position" > 0),
	CONSTRAINT "analysis_profiles_threads_positive" CHECK ("analysis_profiles"."threads" > 0),
	CONSTRAINT "analysis_profiles_hash_positive" CHECK ("analysis_profiles"."hash_mb" > 0),
	CONSTRAINT "analysis_profiles_multipv_positive" CHECK ("analysis_profiles"."multipv" > 0)
);
--> statement-breakpoint
CREATE TABLE "game_analyses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game_id" uuid NOT NULL,
	"player_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"moves_hash" text NOT NULL,
	"classifier_version" smallint NOT NULL,
	"start_fen" text,
	"plies" smallint NOT NULL,
	"truncated_plies" boolean DEFAULT false NOT NULL,
	"start_eval_cp" integer,
	"start_eval_mate" smallint,
	"white_accuracy" double precision,
	"black_accuracy" double precision,
	"white_acpl" double precision,
	"black_acpl" double precision,
	"white_moves" smallint DEFAULT 0 NOT NULL,
	"black_moves" smallint DEFAULT 0 NOT NULL,
	"white_inaccuracies" smallint DEFAULT 0 NOT NULL,
	"white_mistakes" smallint DEFAULT 0 NOT NULL,
	"white_blunders" smallint DEFAULT 0 NOT NULL,
	"black_inaccuracies" smallint DEFAULT 0 NOT NULL,
	"black_mistakes" smallint DEFAULT 0 NOT NULL,
	"black_blunders" smallint DEFAULT 0 NOT NULL,
	"phase_stats" jsonb NOT NULL,
	"positions_evaluated" smallint DEFAULT 0 NOT NULL,
	"engine_ms" integer DEFAULT 0 NOT NULL,
	"analyzed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "game_analysis_moves" (
	"analysis_id" uuid NOT NULL,
	"ply" smallint NOT NULL,
	"move_number" smallint NOT NULL,
	"color" "player_color" NOT NULL,
	"san" text NOT NULL,
	"uci" text NOT NULL,
	"fen_before" text NOT NULL,
	"eval_before_kind" text NOT NULL,
	"eval_before_cp" integer,
	"eval_before_mate" smallint,
	"eval_after_kind" text NOT NULL,
	"eval_after_cp" integer,
	"eval_after_mate" smallint,
	"best_uci" text,
	"best_san" text,
	"best_pv_san" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"search_depth" smallint,
	"win_before" double precision NOT NULL,
	"win_after" double precision NOT NULL,
	"win_loss" double precision NOT NULL,
	"cp_loss" smallint NOT NULL,
	"move_accuracy" double precision NOT NULL,
	"severity" smallint DEFAULT 0 NOT NULL,
	"is_best_move" boolean DEFAULT false NOT NULL,
	"missed_mate" boolean DEFAULT false NOT NULL,
	"allowed_mate" boolean DEFAULT false NOT NULL,
	"phase" "game_phase" NOT NULL
);
--> statement-breakpoint
ALTER TABLE "analysis_batches" ADD CONSTRAINT "analysis_batches_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_batches" ADD CONSTRAINT "analysis_batches_profile_id_analysis_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."analysis_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_jobs" ADD CONSTRAINT "analysis_jobs_batch_id_analysis_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."analysis_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_jobs" ADD CONSTRAINT "analysis_jobs_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_jobs" ADD CONSTRAINT "analysis_jobs_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_jobs" ADD CONSTRAINT "analysis_jobs_profile_id_analysis_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."analysis_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_analyses" ADD CONSTRAINT "game_analyses_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_analyses" ADD CONSTRAINT "game_analyses_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_analyses" ADD CONSTRAINT "game_analyses_profile_id_analysis_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."analysis_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_analysis_moves" ADD CONSTRAINT "game_analysis_moves_analysis_id_game_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."game_analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analysis_batches_player_created_at_idx" ON "analysis_batches" USING btree ("player_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "analysis_jobs_active_game_profile_key" ON "analysis_jobs" USING btree ("game_id","profile_id") WHERE "analysis_jobs"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "analysis_jobs_claim_idx" ON "analysis_jobs" USING btree ("status","priority" DESC NULLS LAST,"run_after","created_at");--> statement-breakpoint
CREATE INDEX "analysis_jobs_batch_idx" ON "analysis_jobs" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "analysis_jobs_player_created_at_idx" ON "analysis_jobs" USING btree ("player_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "game_analyses_game_profile_key" ON "game_analyses" USING btree ("game_id","profile_id");--> statement-breakpoint
CREATE INDEX "game_analyses_player_profile_idx" ON "game_analyses" USING btree ("player_id","profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "game_analysis_moves_pk" ON "game_analysis_moves" USING btree ("analysis_id","ply");--> statement-breakpoint
CREATE INDEX "game_analysis_moves_severity_idx" ON "game_analysis_moves" USING btree ("analysis_id","severity") WHERE "game_analysis_moves"."severity" >= 1;