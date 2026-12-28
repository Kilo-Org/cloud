-- A bot key held by a service account must stop with that account. Subject operations revoke the
-- key rows, but the lookup itself now refuses a key whose service account is not active or carries
-- a revoking tombstone (the rule of serviceAccountRevokingTombstone in
-- src/subjects/service-account.ts). A service account can have no uts.accounts row, so an absent
-- row does not refuse. Same signature and privileges, so old and new Workers both keep working.

SET LOCAL ROLE uts_owner;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.lookup_bot_key_v2(p_token_hash bytea)
RETURNS TABLE(
  bot_key_id uuid,
  org_id uuid,
  bot_user_id text,
  audience text,
  scope text,
  status text,
  valid_until timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    k.id AS bot_key_id,
    k.org_id,
    k.bot_user_id,
    k.audience,
    k.scope,
    k.status,
    CASE
      WHEN k.status = 'flagged' AND k.flagged_at IS NOT NULL THEN
        LEAST(k.expires_at, k.flagged_at + interval '168 hours')
      ELSE k.expires_at
    END AS valid_until
  FROM uts.org_bot_keys k
  WHERE k.token_hash = p_token_hash
    AND k.status IN ('active', 'kept', 'flagged')
    AND k.expires_at > statement_timestamp()
    AND (
      k.status IN ('active', 'kept')
      OR (k.flagged_at IS NOT NULL AND k.flagged_at + interval '168 hours' > statement_timestamp())
    )
    AND (
      k.bot_user_id IS NULL
      OR (
        NOT EXISTS (
          SELECT 1 FROM uts.accounts a WHERE a.id = k.bot_user_id AND a.status <> 'active'
        )
        -- An unblock supersedes an access block only when it is newer; nothing supersedes a
        -- deletion or a credential reset.
        AND NOT COALESCE((
          SELECT
            bool_or(
              t.reason IS NOT DISTINCT FROM 'account_deleted'
              OR (
                t.operation IN ('revoke', 'credential_reset_sync', 'workos_relink_sync')
                AND t.reason IS DISTINCT FROM 'access_block'
              )
            )
            OR COALESCE(
              max(t.source_version) FILTER (
                WHERE t.reason = 'access_block'
                  AND t.operation IN ('revoke', 'credential_reset_sync', 'workos_relink_sync')
              ) >= COALESCE(max(t.source_version) FILTER (WHERE t.operation = 'unblock'), 0),
              false
            )
          FROM uts.subject_tombstones t
          WHERE t.subject = k.bot_user_id
        ), false)
      )
    );
$$;
