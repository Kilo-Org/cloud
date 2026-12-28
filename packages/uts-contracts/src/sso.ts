import { STS_WEB_UTS_SSO_RESOLVE } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { WorkosConnectionIdSchema } from './signin';
import {
  SourceVersionSchema,
  SsoDomainSchema,
  SsoEnforcementSchema,
  UtsOrganizationNameSchema,
} from './subjects';

/**
 * The organization SSO authority, read live by Web for UTS (design 5.2, Option 1): the app
 * organization whose policy applies, its WorkOS organization, connections and verified domains.
 * UTS holds no SSO mirror, so it asks here on a cold login, a grant binding or a consent pick.
 */

export const UTS_SSO_RESOLVE_SCOPE = STS_WEB_UTS_SSO_RESOLVE.scope;
export const UTS_SSO_RESOLVE_PATH = '/api/internal/uts/sso/resolve';
export const UTS_SSO_DOMAINS_PATH = '/api/internal/uts/sso/domains';
export const UTS_SSO_MAX_CACHED_DOMAINS = 10_000;

/** Shared with the orgs-list read: the opt-in header gating both authority-version fields. */
export { UTS_AUTHORITY_VERSION_HEADER } from './orgs';

/** The provider facts one answer carries: a WorkOS organization's connections, and its domains. */
export const UTS_SSO_MAX_CONNECTIONS = 16;
export const UTS_SSO_MAX_VERIFIED_DOMAINS = 100;

/**
 * Why the SSO authority cannot be applied. The first seven are the app's own policy verdicts
 * (`SsoPolicyMisconfigurationReason` and `SsoDomainAuthority`); the last four are the provider
 * side of the same answer. Every one is a fixed label: no address, domain or organization id.
 */
/** The app policy verdicts the wire repeats, in wire order; Web guards this list against the app's own union. */
export const UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS = [
  'organization_not_found',
  'deleted_parent',
  'conflicting_child_policy',
  'unsupported_nested_parent',
  'invalid_domain',
  'domain_unclaimed',
  'ambiguous_domain',
] as const;

/** The provider-side reasons the wire adds after the app policy verdicts, in wire order. */
export const UTS_SSO_PROVIDER_MISCONFIGURED_REASONS = [
  'multiple_connections',
  'domain_not_workos_verified',
  'workos_organization_missing',
  'connection_organization_mismatch',
] as const;

export const UtsSsoMisconfiguredReasonSchema = z.enum([
  ...UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS,
  ...UTS_SSO_PROVIDER_MISCONFIGURED_REASONS,
]);
export type UtsSsoMisconfiguredReason = z.output<typeof UtsSsoMisconfiguredReasonSchema>;

/**
 * What UTS asks about, as it observed it: the address domain of the person signing in, a WorkOS
 * connection the identity provider named (the app's tile in that provider), or an app
 * organization whose SSO a standing session must satisfy.
 */
export const UtsSsoResolveRequestSchema = z.union([
  z.strictObject({ kind: z.literal('domain'), domain: SsoDomainSchema }),
  z.strictObject({ kind: z.literal('connection'), workosConnectionId: WorkosConnectionIdSchema }),
  z.strictObject({ kind: z.literal('organization'), appOrganizationId: z.uuid() }),
]);
export type UtsSsoResolveRequest = z.output<typeof UtsSsoResolveRequestSchema>;

/**
 * The answer. `ok` names the whole authority so UTS can bind a session without a second call:
 * `appOrganizationId` is the organization whose policy applies (a child organization inherits its
 * parent's, so this is the parent), `workosConnectionId` is set only when exactly one connection
 * serves it, and `verifiedDomains` is the provider's verified set, sorted. `not_found` is an
 * organization or provider fact that does not exist (no SSO policy claims the domain, no WorkOS
 * organization maps the app organization, an inactive connection), which is never an error.
 * `misconfigured` names one fixed reason for a policy or provider state the app refuses to apply.
 * `retry` means the live read failed and the same question may succeed later. No account is
 * named by this lookup, so the `ok` answer carries no user `authority_version`; its
 * `organization_authority_version` is present only when the caller opted in with
 * `UTS_AUTHORITY_VERSION_HEADER`, and is then the organization-stream authority version of
 * `appOrganizationId` (the policy source) read in the same Postgres snapshot as the policy (`0`
 * when that organization has no version row). Without the opt-in the field is omitted entirely
 * and the answer keeps its legacy shape. It fences the Postgres policy facts only: the WorkOS
 * facts are read live outside that snapshot.
 */
export const UtsSsoResolveResponseSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('ok'),
    appOrganizationId: z.uuid(),
    orgName: UtsOrganizationNameSchema,
    workosOrganizationId: z.string().min(1).max(255),
    workosConnectionIds: z.array(WorkosConnectionIdSchema).max(UTS_SSO_MAX_CONNECTIONS),
    workosConnectionId: WorkosConnectionIdSchema.nullable(),
    verifiedDomains: z.array(SsoDomainSchema).max(UTS_SSO_MAX_VERIFIED_DOMAINS),
    enforcement: SsoEnforcementSchema,
    organization_authority_version: SourceVersionSchema.optional(),
  }),
  z.strictObject({ outcome: z.literal('not_found') }),
  z.strictObject({ outcome: z.literal('misconfigured'), reason: UtsSsoMisconfiguredReasonSchema }),
  z.strictObject({ outcome: z.literal('retry') }),
]);
export type UtsSsoResolveResponse = z.output<typeof UtsSsoResolveResponseSchema>;

/**
 * The complete set of normalized domains currently claimed by at least one non-deleted
 * organization's SSO policy. UTS caches this read-only membership set for a short TTL so
 * non-SSO personal grants skip `/api/internal/uts/sso/resolve`, while any domain present in
 * the set still resolves live through `/api/internal/uts/sso/resolve`.
 */
export const UtsSsoDomainsResponseSchema = z.strictObject({
  outcome: z.literal('ok'),
  domains: z.array(SsoDomainSchema).max(UTS_SSO_MAX_CACHED_DOMAINS),
});
export type UtsSsoDomainsResponse = z.output<typeof UtsSsoDomainsResponseSchema>;
