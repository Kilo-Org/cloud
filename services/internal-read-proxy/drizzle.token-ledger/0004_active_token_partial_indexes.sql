CREATE INDEX `idx_read_proxy_token_active_expires_at` ON `read_proxy_token` (`expires_at`) WHERE "read_proxy_token"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_read_proxy_token_active_subject_service_expires_at` ON `read_proxy_token` (`subject`,`service`,`expires_at`) WHERE "read_proxy_token"."revoked_at" IS NULL;
