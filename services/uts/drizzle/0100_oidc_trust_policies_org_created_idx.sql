CREATE INDEX CONCURRENTLY "oidc_trust_policies_org_created_active_idx" ON "uts"."oidc_trust_policies" USING btree ("org_id","created_at" DESC NULLS FIRST) WHERE (status = 'active'::text);
