-- Backfill yearly-upgrade issuance headers that were created by the hourly
-- `kilo-pass-yearly-monthly-base` cron during Stripe's draft-invoice window
-- before `invoice.paid` arrived. Promoting those rows to `stripe_invoice`
-- restores the 12-month issuance-cap anchor for each upgraded annual term.
WITH matched_issuances AS (
	SELECT DISTINCT ON (i.id)
		i.id AS issuance_id,
		a.stripe_invoice_id
	FROM "kilo_pass_issuances" i
	JOIN "kilo_pass_audit_log" a
		ON a.related_monthly_issuance_id = i.id
		AND a.action = 'kilo_pass_invoice_paid_handled'
		AND a.result = 'success'
		AND a.stripe_invoice_id IS NOT NULL
	WHERE i.source = 'cron'
		AND i.stripe_invoice_id IS NULL
		AND NOT EXISTS (
			SELECT 1
			FROM "kilo_pass_issuances" existing
			WHERE existing.stripe_invoice_id = a.stripe_invoice_id
		)
	ORDER BY i.id, a.created_at ASC
),
unique_invoices AS (
	SELECT
		issuance_id,
		stripe_invoice_id,
		COUNT(*) OVER (PARTITION BY stripe_invoice_id) AS invoice_match_count
	FROM matched_issuances
)
UPDATE "kilo_pass_issuances" AS i
SET
	"source" = 'stripe_invoice',
	"stripe_invoice_id" = u.stripe_invoice_id
FROM unique_invoices u
WHERE i.id = u.issuance_id
	AND u.invoice_match_count = 1
	AND i.source = 'cron'
	AND i.stripe_invoice_id IS NULL;
