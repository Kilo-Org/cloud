ALTER TABLE "web_uts_import"."uts_account_import_checkpoint" ADD COLUMN "high_water" integer;--> statement-breakpoint
ALTER TABLE "web_uts_import"."uts_account_import_outbox" ADD COLUMN "source_version" bigint;--> statement-breakpoint
ALTER TABLE "web_uts_authority"."uts_web_authority_versions" ADD COLUMN "last_invalidating_version" bigint;--> statement-breakpoint
ALTER TABLE "web_uts_authority"."uts_web_authority_versions" ADD COLUMN "mailbox_unconfirmed" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
WITH email_effects AS (
  SELECT subject, source_version, body
  FROM web_uts_authority.uts_web_authority_outbox
  WHERE stream = 'user' AND kind = 'email'
  UNION ALL
  SELECT intent.subject, (effect->'body'->>'source_version')::bigint, effect->'body'
  FROM web_uts_authority.uts_web_authority_intents AS intent
  CROSS JOIN LATERAL jsonb_array_elements(coalesce(intent.request->'prepare', intent.request)->'effects') AS effect
  WHERE intent.phase = 'committed' AND effect->>'kind' = 'email'
), latest AS (
  SELECT DISTINCT ON (subject) subject, body
  FROM email_effects
  ORDER BY subject, source_version DESC
)
UPDATE web_uts_authority.uts_web_authority_versions AS version
SET mailbox_unconfirmed = true
FROM latest JOIN public.kilocode_users AS account ON account.id = latest.subject
WHERE version.stream = 'user' AND version.subject = latest.subject AND NOT version.deleted
  AND latest.body->'move'->>'kind' = 'unconfirmed'
  AND latest.body->>'primary_email' = lower(btrim(account.google_user_email));