CREATE INDEX `idx_oauth_refresh_token_history_expires_at` ON `oauth_refresh_token_history` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `idx_mcp_protected_requests_expires_at` ON `mcp_protected_requests` (`expires_at`);
