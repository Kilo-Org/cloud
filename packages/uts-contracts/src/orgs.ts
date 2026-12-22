import { STS_WEB_UTS_ORGS_LIST } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UTS_SIGNIN_ADMISSIONS_SETTLED, type UtsSignInAdmission } from './signin-admission';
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
 * Header UTS sends with an inline Service Account creation so Web can reconcile a retry to the
 * account the first attempt committed. Older Web ignores it; older UTS omits it.
 */
export const UTS_SERVICE_ACCOUNT_IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/** A bounded ASCII token: opaque to Web, stable for one consent attempt across its retries. */
export const UtsIdempotencyKeySchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._~:-]+$/);
export type UtsIdempotencyKey = z.output<typeof UtsIdempotencyKeySchema>;

/** Domain label whose digest is the RFC 4122 namespace for deterministic Service Account ids. */
const SERVICE_ACCOUNT_ID_NAMESPACE_LABEL = 'kilo:organization-service-account:namespace:v1';
const SERVICE_ACCOUNT_ID_LABEL = 'kilo:organization-service-account:v1:';

function sha1Bytes(bytes: Uint8Array): Uint8Array {
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const paddedLength = (((bytes.length + 8) >> 6) + 1) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = bytes.length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  const words = new Uint32Array(80);
  // Typed-array reads may be checked under noUncheckedIndexedAccess in consuming apps;
  // every index here is in bounds, so default a missing slot to zero instead of asserting.
  const wordAt = (index: number): number => words[index] ?? 0;
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      words[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      const value = wordAt(i - 3) ^ wordAt(i - 8) ^ wordAt(i - 14) ^ wordAt(i - 16);
      words[i] = (value << 1) | (value >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + wordAt(i)) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

function serviceAccountIdNamespace(): Uint8Array {
  const digest = sha1Bytes(new TextEncoder().encode(SERVICE_ACCOUNT_ID_NAMESPACE_LABEL));
  return digest.slice(0, 16);
}

function uuidV5(namespace: Uint8Array, name: string): string {
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(namespace.length + nameBytes.length);
  input.set(namespace);
  input.set(nameBytes, namespace.length);
  const digest = sha1Bytes(input);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * The deterministic organization Service Account id for one `(organizationId, idempotencyKey)`.
 * The key is scoped to the canonical organization id, so retries within one organization find
 * the committed row under the same primary key instead of allocating a second account.
 */
export function deriveOrganizationServiceAccountId(
  organizationId: string,
  idempotencyKey: string
): string {
  return uuidV5(
    serviceAccountIdNamespace(),
    `${SERVICE_ACCOUNT_ID_LABEL}${organizationId.toLowerCase()}:${idempotencyKey}`
  );
}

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
  kiloUserId: z.string().min(1).max(128),
  name: z.string().min(1).max(100),
});
export type UtsOrgServiceAccount = z.output<typeof UtsOrgServiceAccountSchema>;

export const UtsOrgServiceAccountCreateRequestSchema = z.strictObject({
  appUserId: z.string().min(1).max(128),
  organizationId: z.uuid(),
  name: z.string().trim().min(1).max(100),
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
