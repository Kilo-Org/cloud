ALTER TABLE "factory"."configurations"
	ADD CONSTRAINT "factory_configurations_current_revision_fk"
	FOREIGN KEY ("id","current_revision_id") REFERENCES "factory"."configuration_revisions"("configuration_id","id")
	DEFERRABLE INITIALLY DEFERRED;
