-- Data-only: the Web deployment no longer writes organization authority to UTS. Before the code
-- that stops writing it ships, copy the binding the retired sync kept into the local organization
-- row sign-in reads, then discard every queued organization event so no leftover event waits on a
-- route the next release removes. Membership rows go too: UTS holds no memberships once the
-- organization authority stream is gone.
--
-- An SSO organization whose binding predates this migration holds it only in the version row the
-- retired sync wrote. Only a live organization that still records an SSO domain is backfilled: a
-- soft-deleted organization, or one whose SSO configuration was already deleted, only keeps a
-- stale release binding that must not be revived. A binding another organization already holds is
-- left alone rather than colliding. The version rows themselves stay: they are the only copy of
-- that proof until the deployment that reads them is retired, so deleting them here would lose it
-- during a rollback.
UPDATE public.organizations AS o
SET external_org_id = v.workos_organization_id
FROM web_uts_authority.uts_web_authority_versions AS v
WHERE v.stream = 'organization'
  AND v.workos_organization_id IS NOT NULL
  AND o.id::text = v.subject
  AND o.external_org_id IS NULL
  AND o.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.organizations AS other
    WHERE other.external_org_id = v.workos_organization_id
  )
  AND EXISTS (
    SELECT 1 FROM public.organization_sso_domains AS d
    WHERE d.organization_id = o.id
  );
--> statement-breakpoint
DELETE FROM web_uts_authority.uts_web_authority_outbox
WHERE stream = 'organization' OR kind IN ('membership', 'sso-organization');
