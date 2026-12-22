CREATE INDEX CONCURRENTLY "oidc_trust_policies_org_created_idx" ON "uts"."oidc_trust_policies" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "oidc_trust_policies_creator_active_idx" ON "uts"."oidc_trust_policies" USING btree ("created_by") WHERE (status = 'active'::text);
