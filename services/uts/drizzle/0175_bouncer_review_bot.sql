SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Do not queue an ACCESS EXCLUSIVE lock behind active account traffic. Each failed attempt
-- rolls back to the exception block's savepoint before waiting, as in migration 0067.
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.accounts IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER POLICY accounts_bot_insert ON uts.accounts WITH CHECK (
  id !~ '^bot-(ci|internal)-' OR
  (id ~ '^bot-ci-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND primary_email = 'ci-bot-' || substring(id FROM 8) || '@kilocode.internal')
  OR (id, primary_email) IN (
    ('bot-internal-ci-bouncer-review', 'ci-bouncer-review-internal-bot@kilocode.internal'),
    ('bot-internal-benchmark', 'benchmark-internal-bot@kilocode.internal'),
    ('bot-internal-bouncer-watch', 'bouncer-watch-internal-bot@kilocode.internal'),
    ('bot-internal-kwf-scanner', 'kwf-scanner-internal-bot@kilocode.internal'),
    ('bot-internal-kwf-fixer', 'kwf-fixer-internal-bot@kilocode.internal'),
    ('bot-internal-kwf-publisher', 'kwf-publisher-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilocode-docs-sync', 'ci-kilocode-docs-sync-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilocode-v2-port-tracker', 'ci-kilocode-v2-port-tracker-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilocode-landing-review', 'ci-kilocode-landing-review-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilocode-publish-version', 'ci-kilocode-publish-version-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilo-bench-eval', 'ci-kilo-bench-eval-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilo-bench-deepswe', 'ci-kilo-bench-deepswe-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilo-bench-frontier', 'ci-kilo-bench-frontier-internal-bot@kilocode.internal'),
    ('bot-internal-ci-kilo-bench-smoke', 'ci-kilo-bench-smoke-internal-bot@kilocode.internal'),
    ('bot-internal-ci-handbook-weekly-digest', 'ci-handbook-weekly-digest-internal-bot@kilocode.internal'),
    ('bot-internal-ci-handbook-kilo-review', 'ci-handbook-kilo-review-internal-bot@kilocode.internal')
  )
);
