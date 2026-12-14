SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- One-time repair for org-bound grants created before the proof columns existed. The app role
-- keeps insert-only proof permission; this owner-run migration fills a legacy row only from the
-- creation event and consenting browser session that match it. The audit partitions retain 168
-- hours, so a grant whose creation event aged out stays denied and needs a new consent.
WITH consent AS (
  SELECT
    grant_row.id AS grant_id,
    session.sso_connection_id AS sso_connection_id,
    session.sso_organization_id AS sso_organization_id
  FROM uts.workflow_grants AS grant_row
  JOIN uts.audit_events AS event
    ON event.event_type = 'ai.kilo.uts.workflow_grant.created'
    AND event.account_id = grant_row.account_id
    AND event.created_at BETWEEN grant_row.created_at - interval '1 minute'
      AND grant_row.created_at + interval '1 minute'
    AND event.event -> 'data' -> 'attributes' ->> 'grantId' = grant_row.id::text
  JOIN uts.browser_sessions AS session
    ON session.id = (event.event -> 'data' -> 'attributes' ->> 'sessionId')::uuid
    AND session.account_id = grant_row.account_id
  WHERE grant_row.org_id IS NOT NULL
    AND grant_row.sso_connection_id IS NULL
    AND grant_row.sso_organization_id IS NULL
    AND session.sso_connection_id IS NOT NULL
    AND session.sso_organization_id IS NOT NULL
)
UPDATE uts.workflow_grants AS grant_row
SET sso_connection_id = consent.sso_connection_id,
    sso_organization_id = consent.sso_organization_id
FROM consent
WHERE grant_row.id = consent.grant_id;
