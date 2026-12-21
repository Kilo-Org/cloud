CREATE INDEX `relay_commands_active_idx` ON `relay_commands` (`expires_at`,`bytes`) WHERE "relay_commands"."payload" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `relay_commands_finished_idx` ON `relay_commands` (`finished_at`);
