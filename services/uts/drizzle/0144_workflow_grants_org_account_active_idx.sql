CREATE INDEX CONCURRENTLY "workflow_grants_org_account_active_idx" ON "uts"."workflow_grants" USING btree ("org_id","account_id") WHERE (status = 'active'::uts.grant_status);
