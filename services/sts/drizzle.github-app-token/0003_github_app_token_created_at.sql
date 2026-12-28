CREATE INDEX `github_app_token_created_at` ON `github_app_token` (`created_at`) WHERE "github_app_token"."sealed_token" IS NULL;
