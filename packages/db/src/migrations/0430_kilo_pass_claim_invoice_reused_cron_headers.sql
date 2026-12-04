-- Custom SQL migration file, put your code below! --

-- A successful paid-invoice audit can identify a reused cron header. Relabel it
-- so the yearly cron sees the paid issue month without changing any credits.
WITH reused AS (
  SELECT
    issuance.id AS issuance_id,
    audit.stripe_invoice_id,
    audit.created_at
  FROM kilo_pass_issuances issuance
  JOIN kilo_pass_audit_log audit
    ON audit.related_monthly_issuance_id = issuance.id
  WHERE issuance.source = 'cron'
    AND issuance.stripe_invoice_id IS NULL
    AND audit.action = 'kilo_pass_invoice_paid_handled'
    AND audit.result = 'success'
    AND audit.stripe_invoice_id IS NOT NULL
    AND audit.payload_json->>'issuanceHeaderWasCreated' = 'false'
    AND NOT EXISTS (
      SELECT 1
      FROM kilo_pass_issuances owner
      WHERE owner.stripe_invoice_id = audit.stripe_invoice_id
    )
), first_invoice_per_header AS MATERIALIZED (
  SELECT DISTINCT ON (issuance_id)
    issuance_id,
    stripe_invoice_id,
    created_at
  FROM reused
  ORDER BY issuance_id, created_at, stripe_invoice_id
), first_header_per_invoice AS MATERIALIZED (
  SELECT DISTINCT ON (stripe_invoice_id)
    issuance_id,
    stripe_invoice_id
  FROM first_invoice_per_header
  ORDER BY stripe_invoice_id, created_at, issuance_id
)
UPDATE kilo_pass_issuances issuance
SET source = 'stripe_invoice',
    stripe_invoice_id = claim.stripe_invoice_id
FROM first_header_per_invoice claim
WHERE issuance.id = claim.issuance_id
  AND issuance.source = 'cron'
  AND issuance.stripe_invoice_id IS NULL;
