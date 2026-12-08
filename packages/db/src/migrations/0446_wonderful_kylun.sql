DO $$
DECLARE
  attempts int := 0;
BEGIN
  LOOP
    BEGIN
      SET LOCAL lock_timeout = '2s';
      IF EXISTS (
        SELECT 1
        FROM pg_attribute
        WHERE attrelid = 'public.device_auth_requests'::regclass
          AND attname = 'code'
          AND attnotnull
          AND NOT attisdropped
      ) THEN
        ALTER TABLE "device_auth_requests" ALTER COLUMN "code" DROP NOT NULL;
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      attempts := attempts + 1;
      IF attempts >= 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
DO $$
DECLARE
  attempts int := 0;
BEGIN
  LOOP
    BEGIN
      SET LOCAL lock_timeout = '2s';
      IF EXISTS (
        SELECT 1
        FROM pg_attribute
        WHERE attrelid = 'public.organization_invitations'::regclass
          AND attname = 'token'
          AND attnotnull
          AND NOT attisdropped
      ) THEN
        ALTER TABLE "organization_invitations" ALTER COLUMN "token" DROP NOT NULL;
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      attempts := attempts + 1;
      IF attempts >= 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
DO $$
DECLARE
  attempts int := 0;
BEGIN
  LOOP
    BEGIN
      SET LOCAL lock_timeout = '2s';
      IF NOT EXISTS (
        SELECT 1
        FROM pg_attribute
        WHERE attrelid = 'public.organization_invitations'::regclass
          AND attname = 'token_hash'
          AND NOT attisdropped
      ) THEN
        ALTER TABLE "organization_invitations" ADD COLUMN "token_hash" text;
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      attempts := attempts + 1;
      IF attempts >= 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_organization_invitations_token_hash";
--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_organization_invitations_token_hash" ON "organization_invitations" USING btree ("token_hash") WHERE "organization_invitations"."token_hash" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
