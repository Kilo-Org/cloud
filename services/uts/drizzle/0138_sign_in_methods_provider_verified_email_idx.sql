CREATE INDEX CONCURRENTLY "sign_in_methods_provider_verified_email_idx" ON "uts"."sign_in_methods" USING btree ("provider","verified_email") WHERE (verified_email IS NOT NULL);
