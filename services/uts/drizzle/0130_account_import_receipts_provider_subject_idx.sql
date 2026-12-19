CREATE INDEX CONCURRENTLY "account_import_receipts_provider_subject_idx" ON "uts"."account_import_receipts" USING btree ("provider","provider_subject");
