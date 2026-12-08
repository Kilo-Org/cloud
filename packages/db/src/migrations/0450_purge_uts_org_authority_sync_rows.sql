-- Data-only: the Web deployment no longer writes organization authority to UTS. Every queued
-- organization event and version row is retired here, before the code that stops draining them
-- ships, so no leftover event waits on a route the next release removes. Membership rows go too:
-- UTS holds no memberships once the organization authority stream is gone.
--
-- Only the outbox and version rows are removed. The organization authority intents table stays
-- until the receiving side stops serving its routes.
DELETE FROM web_uts_authority.uts_web_authority_outbox
WHERE stream = 'organization' OR kind IN ('membership', 'sso-organization');
--> statement-breakpoint
DELETE FROM web_uts_authority.uts_web_authority_versions
WHERE stream = 'organization';
