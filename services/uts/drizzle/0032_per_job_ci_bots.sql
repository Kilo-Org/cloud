SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Admit the ten per-job Gateway CI bots alongside the two fixed internal bots. Each CI workload
-- runs as its own `bot-internal-<slug>` account in the Kilo organization, with the canonical
-- `<slug>-internal-bot@kilocode.internal` email, so its spend limit and revocation are
-- independent. Only the exact identities below may be inserted by the app role; any other
-- `bot-internal-*` id still fails the check.
DROP POLICY accounts_bot_insert ON uts.accounts;
--> statement-breakpoint
CREATE POLICY accounts_bot_insert ON uts.accounts FOR INSERT TO uts_app WITH CHECK (
  id !~ '^bot-(ci|internal)-' OR
  (id ~ '^bot-ci-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND primary_email = 'ci-bot-' || substring(id FROM 8) || '@kilocode.internal')
  OR (id = 'bot-internal-benchmark' AND primary_email = 'benchmark-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-bouncer-watch' AND primary_email = 'bouncer-watch-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilocode-docs-sync' AND primary_email = 'ci-kilocode-docs-sync-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilocode-v2-port-tracker' AND primary_email = 'ci-kilocode-v2-port-tracker-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilocode-landing-review' AND primary_email = 'ci-kilocode-landing-review-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilocode-publish-version' AND primary_email = 'ci-kilocode-publish-version-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilo-bench-eval' AND primary_email = 'ci-kilo-bench-eval-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilo-bench-deepswe' AND primary_email = 'ci-kilo-bench-deepswe-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilo-bench-frontier' AND primary_email = 'ci-kilo-bench-frontier-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-kilo-bench-smoke' AND primary_email = 'ci-kilo-bench-smoke-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-handbook-weekly-digest' AND primary_email = 'ci-handbook-weekly-digest-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-ci-handbook-kilo-review' AND primary_email = 'ci-handbook-kilo-review-internal-bot@kilocode.internal')
);
--> statement-breakpoint
DROP POLICY org_memberships_bot_insert ON uts.org_memberships;
--> statement-breakpoint
CREATE POLICY org_memberships_bot_insert ON uts.org_memberships FOR INSERT TO uts_app WITH CHECK (
  account_id !~ '^bot-(ci|internal)-' OR (role = 'member' AND event_version = 0 AND (
    account_id = 'bot-ci-' || org_id::text OR (
      org_id = '9d278969-5453-4ae3-a51f-a8d2274a7b56' AND
      account_id IN (
        'bot-internal-benchmark',
        'bot-internal-bouncer-watch',
        'bot-internal-ci-kilocode-docs-sync',
        'bot-internal-ci-kilocode-v2-port-tracker',
        'bot-internal-ci-kilocode-landing-review',
        'bot-internal-ci-kilocode-publish-version',
        'bot-internal-ci-kilo-bench-eval',
        'bot-internal-ci-kilo-bench-deepswe',
        'bot-internal-ci-kilo-bench-frontier',
        'bot-internal-ci-kilo-bench-smoke',
        'bot-internal-ci-handbook-weekly-digest',
        'bot-internal-ci-handbook-kilo-review'
      )
    )
  ))
);
