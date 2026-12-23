import { STS_WEB_UTS_ORGS_LIST } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { StoredServiceAccountUserIdSchema } from './bot-identities';
import { UTS_SIGNIN_CHOICE_PARAM } from './signin';
import { UTS_SIGNIN_ADMISSIONS_SETTLED, type UtsSignInAdmission } from './signin-admission';
import { UTS_SIGNIN_MODE_PARAM } from './signin-methods';
import {
  OrgRoleSchema,
  SourceVersionSchema,
  SsoEnforcementSchema,
  UtsOrganizationNameSchema,
} from './subjects';

/**
 * The organizations a Web account may act in, read live by Web for UTS (Option 1). A third-party
 * consent names the organization it is granted for, so UTS needs the list a person picks from;
 * it holds no membership mirror and asks here.
 */

export const UTS_ORGS_LIST_SCOPE = STS_WEB_UTS_ORGS_LIST.scope;
export const UTS_ORGS_LIST_PATH = '/api/internal/uts/orgs/list';
export const UTS_ORG_SERVICE_ACCOUNT_CREATE_PATH = '/api/internal/uts/orgs/service-accounts/create';

/**
 * Zero-downtime idempotency key for inline Service Account creation during Third-Party OAuth 2.1
 * consent approval. UTS sends it in this header while keeping the JSON body strictly
 * `{ appUserId, organizationId, name }`, so an un-updated Web route with its strict body schema
 * still accepts the request; a new Web reads the header or the optional body field.
 */
export const UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER = 'x-uts-idempotency-key';

/**
 * The zero-downtime opt-in for the authority-version fields on the `ok` answers of the orgs-list
 * and SSO-resolve reads: a caller that understands `authority_version` (orgs list) and
 * `organization_authority_version` (SSO resolve) sends this header with value `1`, and only then
 * does Web emit the field. Without it the answer is the exact legacy shape, so an un-updated or
 * rolled-back `strictObject` UTS Worker never rejects Web during a Vercel-before-Workers rollout.
 */
export const UTS_AUTHORITY_VERSION_HEADER = 'x-uts-authority-version';

/** The organization-scoping request header read by the Web API and Cloud Agent middleware. */
export const ORGANIZATION_ID_HEADER = 'x-kilocode-organizationid';

/**
 * Zero-downtime opt-in header for returning active org Service Accounts on owner/admin org items
 * in `/api/internal/uts/orgs/list` for the OAuth 2.1 consent screen picker.
 */
export const UTS_SERVICE_ACCOUNTS_HEADER = 'x-uts-service-accounts';

/** The most organizations one answer carries; a picker beyond this lists the first names. */
export const UTS_ORGS_LIST_MAX = 500;

export const UTS_ORG_SERVICE_ACCOUNTS_MAX = 100;

export const UtsOrgServiceAccountSchema = z.strictObject({
  kiloUserId: StoredServiceAccountUserIdSchema,
  name: z.string().min(1).max(100),
});
export type UtsOrgServiceAccount = z.output<typeof UtsOrgServiceAccountSchema>;

export const UtsOrgServiceAccountIdempotencyKeySchema = z
  .uuid()
  .transform(value => value.toLowerCase());

export const UtsOrgServiceAccountCreateRequestSchema = z.strictObject({
  appUserId: z.string().min(1).max(128),
  organizationId: z.uuid(),
  name: z.string().trim().min(1).max(100),
  idempotencyKey: UtsOrgServiceAccountIdempotencyKeySchema.optional(),
});
export type UtsOrgServiceAccountCreateRequest = z.output<
  typeof UtsOrgServiceAccountCreateRequestSchema
>;

export const UtsOrgServiceAccountCreateResponseSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('created'),
    serviceAccount: UtsOrgServiceAccountSchema,
  }),
  z.strictObject({ outcome: z.literal('forbidden') }),
  z.strictObject({ outcome: z.literal('limit_reached') }),
  z.strictObject({ outcome: z.literal('invalid_name') }),
  z.strictObject({ outcome: z.literal('retry') }),
]);
export type UtsOrgServiceAccountCreateResponse = z.output<
  typeof UtsOrgServiceAccountCreateResponseSchema
>;

/** Retry-only and sign-in hint or selection parameters that never distinguish a consent request. */
const CONSENT_SERVICE_ACCOUNT_NON_IDENTITY_PARAMS = new Set<string>([
  'prompt',
  'retry_org',
  'retry_sa',
  'login_hint',
  'sso',
  'domain',
  'provider',
  'connection_id',
  UTS_SIGNIN_CHOICE_PARAM,
  UTS_SIGNIN_MODE_PARAM,
]);

/**
 * The authorization request URL reduced to the parameters that distinguish one request: retry-only
 * `prompt`/`retry_org`/`retry_sa` and sign-in hint or selection params are dropped, and the
 * remaining parameters are sorted by name then value.
 */
function canonicalConsentAuthorizationRequestUrl(requestUrl: string): string {
  const url = new URL(requestUrl);
  const entries = [...url.searchParams.entries()]
    .filter(([name]) => !CONSENT_SERVICE_ACCOUNT_NON_IDENTITY_PARAMS.has(name))
    .sort(([leftName, leftValue], [rightName, rightValue]) => {
      if (leftName !== rightName) return leftName < rightName ? -1 : 1;
      if (leftValue === rightValue) return 0;
      return leftValue < rightValue ? -1 : 1;
    });
  const query = new URLSearchParams(entries).toString();
  const path = `${url.origin}${url.pathname}`;
  return query.length === 0 ? path : `${path}?${query}`;
}

/**
 * The deterministic Service Account id used as the idempotency key for an inline consent creation.
 * It is an RFC 4122 version 5-shaped UUID derived from the consenting account, client, normalized
 * organization id, trimmed Service Account name and the canonical authorization request URL, so
 * duplicate or concurrent submits and post-commit retries of the same request name the same row.
 */
export async function deriveConsentServiceAccountId(input: {
  accountId: string;
  clientId: string;
  organizationId: string;
  name: string;
  requestUrl: string;
}): Promise<string> {
  const canonical = JSON.stringify([
    'kilo:uts:consent-service-account:v1',
    input.accountId,
    input.clientId,
    input.organizationId.trim().toLowerCase(),
    input.name.trim(),
    canonicalConsentAuthorizationRequestUrl(input.requestUrl),
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * The account whose organizations the answer lists: a Web user id, which UTS passes through.
 * `appOrganizationId` narrows the answer to that one organization, which is read by its own key
 * rather than from the capped list, so a membership check never depends on a picker's page size.
 */
export const UtsOrgsListRequestSchema = z.strictObject({
  appUserId: z.string().min(1).max(255),
  appOrganizationId: z.uuid().optional(),
});
export type UtsOrgsListRequest = z.output<typeof UtsOrgsListRequestSchema>;

/**
 * One organization the account effectively belongs to, with the role that membership confers and
 * the SSO enforcement the organization's live policy imposes. `ssoEnforcement` is read from
 * Postgres only: `off` is a policy that does not require SSO, and an unresolvable policy reports
 * `required`, so a picker never offers a weaker sign-in than the organization demands.
 */
export const UtsOrgsListItemSchema = z.strictObject({
  id: z.uuid(),
  name: UtsOrganizationNameSchema,
  role: OrgRoleSchema,
  ssoEnforcement: SsoEnforcementSchema,
  serviceAccounts: z.array(UtsOrgServiceAccountSchema).max(UTS_ORG_SERVICE_ACCOUNTS_MAX).optional(),
});
export type UtsOrgsListItem = z.output<typeof UtsOrgsListItemSchema>;

/**
 * The answer. `ok` carries the sorted list, which is empty for an account in no organization.
 * Its `authority_version` is present only when the caller opted in with
 * {@link UTS_AUTHORITY_VERSION_HEADER}: it is the account's user-stream authority version read in
 * the same snapshot as the memberships (`0` when the account has no version row), so UTS can
 * fence a cached copy of this answer against a later membership write. Without the opt-in the
 * field is omitted entirely and the answer keeps its legacy shape. `not_found` is an account that
 * does not exist or is blocked, which is never an error. `retry` means the live read failed and
 * the same question may succeed later.
 *
 * `signInAdmission` is the explicit sign-in verdict for the one organization the request named.
 * It is present only on a sign-in read whose reader negotiated the explicit contract (see
 * `signin-admission.ts`): `member` only on an `ok` that lists that organization, `invited` and
 * `denied` only on an `ok` that does not, `denied` on `not_found`, and `unavailable` on
 * `retry`. A legacy answer omits the field entirely, so a reader holding the old strict schema
 * still parses it.
 */
export const UtsOrgsListResponseSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('ok'),
    organizations: z.array(UtsOrgsListItemSchema).max(UTS_ORGS_LIST_MAX),
    authority_version: SourceVersionSchema.optional(),
    signInAdmission: z.enum(UTS_SIGNIN_ADMISSIONS_SETTLED).optional(),
  }),
  z.strictObject({
    outcome: z.literal('not_found'),
    signInAdmission: z.literal('denied').optional(),
  }),
  z.strictObject({
    outcome: z.literal('retry'),
    signInAdmission: z.literal('unavailable').optional(),
  }),
]);
export type UtsOrgsListResponse = z.output<typeof UtsOrgsListResponseSchema>;

/**
 * The sign-in admission a reader acts on for `appOrganizationId`: the body's explicit verdict
 * when it carries one, re-checked against the list it arrived with, and otherwise the legacy
 * translation — a listed membership is `member`, the pending-invite header is `invited`,
 * anything else this answer settles is `denied`, and a `retry` is `unavailable`. An explicit
 * verdict that contradicts its own body (a `member` the list does not hold, an `invited` or
 * `denied` for an organization the list does hold) proves the writer cannot be told apart
 * from broken, so it answers `unavailable` and the caller refuses and retries, never admits.
 */
export function signInAdmissionOf(
  response: UtsOrgsListResponse,
  appOrganizationId: string,
  legacyPendingWorkosInvite: boolean
): UtsSignInAdmission {
  switch (response.outcome) {
    case 'retry':
      return 'unavailable';
    case 'not_found':
      return 'denied';
    case 'ok': {
      const isMember = response.organizations.some(
        item => item.id.toLowerCase() === appOrganizationId.toLowerCase()
      );
      if (response.signInAdmission !== undefined) {
        if (response.signInAdmission === 'member') return isMember ? 'member' : 'unavailable';
        return isMember ? 'unavailable' : response.signInAdmission;
      }
      if (isMember) return 'member';
      return legacyPendingWorkosInvite ? 'invited' : 'denied';
    }
  }
}
