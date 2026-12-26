CREATE INDEX "factory_content_versions_owner_idx" ON "factory"."content_versions" USING btree ("owner_id","id");--> statement-breakpoint
CREATE INDEX "factory_instruction_versions_owner_idx" ON "factory"."instruction_versions" USING btree ("owner_id","id");
