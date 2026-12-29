CREATE TABLE "leaderboard_usage_daily" (
	"day" date NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cache_hit_tokens" bigint NOT NULL,
	"cost_microdollars" bigint NOT NULL,
	"request_count" integer NOT NULL,
	"error_count" integer NOT NULL,
	"model_id" integer,
	"requested_model_id" integer,
	"provider_id" integer,
	"inference_provider_id" integer,
	"mode_id" integer,
	"is_user_byok" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "leaderboard_usage_daily_days" (
	"day" date PRIMARY KEY NOT NULL,
	"daily_built_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_leaderboard_usage_daily_day" ON "leaderboard_usage_daily" USING btree ("day");
--> statement-breakpoint
-- Backfill. The days come first: a day rebuilt while this runs then has a later `built_at` than
-- recorded here, so the daily rollup builds it again. Split by range to stay under the server's
-- statement timeout.
INSERT INTO "leaderboard_usage_daily_days" ("day", "daily_built_at")
SELECT "day", "built_at" FROM "usage_daily_days";
--> statement-breakpoint
INSERT INTO "leaderboard_usage_daily" ("day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", "input_tokens", "output_tokens", "cache_hit_tokens", "cost_microdollars", "request_count", "error_count")
SELECT "day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", sum("input_tokens"), sum("output_tokens"), sum("cache_hit_tokens"), sum("cost_microdollars"), sum("request_count"), sum("error_count")
FROM "usage_daily"
WHERE "day" >= '2025-04-01' AND "day" < '2026-04-01'
GROUP BY 1, 2, 3, 4, 5, 6, 7;
--> statement-breakpoint
INSERT INTO "leaderboard_usage_daily" ("day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", "input_tokens", "output_tokens", "cache_hit_tokens", "cost_microdollars", "request_count", "error_count")
SELECT "day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", sum("input_tokens"), sum("output_tokens"), sum("cache_hit_tokens"), sum("cost_microdollars"), sum("request_count"), sum("error_count")
FROM "usage_daily"
WHERE "day" >= '2026-04-01' AND "day" < '2026-07-01'
GROUP BY 1, 2, 3, 4, 5, 6, 7;
--> statement-breakpoint
INSERT INTO "leaderboard_usage_daily" ("day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", "input_tokens", "output_tokens", "cache_hit_tokens", "cost_microdollars", "request_count", "error_count")
SELECT "day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", sum("input_tokens"), sum("output_tokens"), sum("cache_hit_tokens"), sum("cost_microdollars"), sum("request_count"), sum("error_count")
FROM "usage_daily"
WHERE "day" >= '2026-07-01' AND "day" < '2026-10-01'
GROUP BY 1, 2, 3, 4, 5, 6, 7;
--> statement-breakpoint
INSERT INTO "leaderboard_usage_daily" ("day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", "input_tokens", "output_tokens", "cache_hit_tokens", "cost_microdollars", "request_count", "error_count")
SELECT "day", "model_id", "requested_model_id", "provider_id", "inference_provider_id", "mode_id", "is_user_byok", sum("input_tokens"), sum("output_tokens"), sum("cache_hit_tokens"), sum("cost_microdollars"), sum("request_count"), sum("error_count")
FROM "usage_daily"
WHERE "day" >= '2026-10-01'
GROUP BY 1, 2, 3, 4, 5, 6, 7;
