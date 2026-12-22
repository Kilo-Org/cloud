ALTER TABLE sessions ADD COLUMN compact_at real;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN summary_tokens integer;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN inline_for text;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN max_rounds integer;
