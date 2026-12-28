-- Slice 12 removal of the CI token exchange: the plan decided to delete it, and 0037 deferred
-- the routine and its grant to this separate cleanup migration. Nothing calls it.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint

DROP FUNCTION uts.exchange_ci_token(
  text, text, text, text, integer, text, text, text, text, text, text, text, text, text, text
);
