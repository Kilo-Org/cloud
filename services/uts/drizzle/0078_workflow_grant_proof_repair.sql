SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- One-time repair for org-bound grants created before the proof columns existed. The app role
-- keeps insert-only proof permission; this owner-run migration fills a legacy row only from the
-- one creation event written in the grant's own transaction and the consenting browser session
-- that event names. A later event cannot supply or replace the consent, and more than one event
-- at the exact transaction timestamp is ambiguous, so neither case is backfilled. The audit
-- partitions retain 168 hours, so a grant whose creation event aged out stays denied and needs a
-- new consent.
WITH creation AS (
  SELECT
    grant_row.id AS grant_id,
    grant_row.account_id AS account_id,
    event.event AS event
  FROM uts.workflow_grants AS grant_row
  JOIN uts.audit_events AS event
    ON event.event_type = 'ai.kilo.uts.workflow_grant.created'
    AND event.account_id = grant_row.account_id
    AND event.created_at = grant_row.created_at
    AND event.event -> 'data' -> 'attributes' ->> 'grantId' = grant_row.id::text
  WHERE grant_row.org_id IS NOT NULL
    AND grant_row.sso_connection_id IS NULL
    AND grant_row.sso_organization_id IS NULL
),
unique_creation AS (
  SELECT grant_id, account_id, event
  FROM (
    SELECT
      grant_id,
      account_id,
      event,
      count(*) OVER (PARTITION BY grant_id) AS event_count
    FROM creation
  ) AS counted
  WHERE event_count = 1
),
consent AS (
  SELECT
    creation.grant_id AS grant_id,
    session.sso_connection_id AS sso_connection_id,
    session.sso_organization_id AS sso_organization_id
  FROM unique_creation AS creation
  JOIN uts.browser_sessions AS session
    ON session.id = CASE
      WHEN (creation.event -> 'data' -> 'attributes' ->> 'sessionId')
        ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN (creation.event -> 'data' -> 'attributes' ->> 'sessionId')::uuid
      ELSE NULL
    END
    AND session.account_id = creation.account_id
  WHERE session.sso_connection_id IS NOT NULL
    AND session.sso_organization_id IS NOT NULL
)
UPDATE uts.workflow_grants AS grant_row
SET sso_connection_id = consent.sso_connection_id,
    sso_organization_id = consent.sso_organization_id
FROM consent
WHERE grant_row.id = consent.grant_id;
