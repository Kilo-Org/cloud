CREATE INDEX `scope_identity_fences_expires_at_idx` ON `scope_identity_fences` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `scoped_child_access_organization_id_idx` ON `scoped_child_access` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `scoped_child_access_expires_at_idx` ON `scoped_child_access` (`expires_at`);
