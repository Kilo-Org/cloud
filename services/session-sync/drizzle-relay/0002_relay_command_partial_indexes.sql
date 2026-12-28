CREATE INDEX `relay_commands_receipt_idx` ON `relay_commands` (`finished_at`) WHERE "relay_commands"."payload" IS NULL;--> statement-breakpoint
CREATE INDEX `relay_commands_live_only_idx` ON `relay_commands` (`live_only`,`ordinal`) WHERE "relay_commands"."payload" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `relay_commands_mailbox_idx` ON `relay_commands` (`ordinal`) WHERE "relay_commands"."payload" IS NOT NULL;
