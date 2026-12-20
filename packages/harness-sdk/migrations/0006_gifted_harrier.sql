ALTER TABLE sessions ADD COLUMN compact_at real;
ALTER TABLE sessions ADD COLUMN summary_tokens integer;
ALTER TABLE sessions ADD COLUMN inline_for integer;
ALTER TABLE sessions ADD COLUMN max_rounds integer;
