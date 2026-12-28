SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.email_codes IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "uts"."email_codes" ADD COLUMN "mailbox_recovery" text;
--> statement-breakpoint
GRANT INSERT (mailbox_recovery) ON uts.email_codes TO uts_app;