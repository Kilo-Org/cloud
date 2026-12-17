CREATE INDEX CONCURRENTLY "account_import_receipts_method_idx" ON "uts"."account_import_receipts" USING btree ("provider","provider_subject");
