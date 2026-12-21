CREATE INDEX CONCURRENTLY "worktree_runtime_grants_deadline_idx" ON "uts"."worktree_runtime_grants" USING btree ("deadline");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "workspace_sidebar_grants_expires_idx" ON "uts"."workspace_sidebar_grants" USING btree ("expires_at");
