CREATE INDEX CONCURRENTLY "worktree_runtime_grants_browser_session_idx" ON "uts"."worktree_runtime_grants" USING btree ("browser_session_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "worktree_runtime_grants_account_org_idx" ON "uts"."worktree_runtime_grants" USING btree ("account_id","org_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "workspace_sidebar_grants_browser_session_idx" ON "uts"."workspace_sidebar_grants" USING btree ("browser_session_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "workspace_sidebar_grants_account_org_idx" ON "uts"."workspace_sidebar_grants" USING btree ("account_id","org_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "secret_crud_confirmations_browser_session_idx" ON "uts"."secret_crud_confirmations" USING btree ("browser_session_id");
