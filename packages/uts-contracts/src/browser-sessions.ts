import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import {
  InternalReadProxyMintBindingTargetSchema,
  type InternalReadProxyMintBindingTarget,
} from '@kilocode/sts-contracts';
import { EdDsaPublicJwkSchema, Es384PublicJwkSchema } from '@kilocode/sts-contracts/assertion-keys';
import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  INTERNAL_READ_PROXY_MINT_ACTION,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  SECRET_CRUD_VALUE_SHA256_PATTERN,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { KILO_WEB_CLIENT_ID } from './client-ids';
import { PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS } from './scopes';
import { UTS_MAX_TOKENS_PER_CALL, UtsScopeSchema, type UtsAccessTokenClaims } from './token';
import { IssuedTokenSchema, UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER } from './oauth';
import { TicketResponseSchema } from './signin';
import { SubjectSchema } from './subjects';

/**
 * The web BFF's browser-session API (design 5.1, 5.3 and 5.5). The BFF is the confidential
 * first-party client `kilo-web`: every call authenticates with a private-key JWT (RFC 7523,
 * `private_key_jwt`) signed with Ed25519 or P-384 under one of up to two keys in the UTS var
 * `KILO_WEB_CLIENT_JWKS`, and names the browser session by the opaque `session_handle` the code
 * exchange returned. The app keeps the handle in an HTTP-only cookie; UTS keeps only its SHA-256.
 * A stolen handle is useless without the client key, and the key is useless without a handle.
 *
 * Every request is a form POST (`application/x-www-form-urlencoded`) with `client_assertion_type`
 * and `client_assertion`; the assertion carries `typ: 'client-authentication+jwt'`, its `aud` is
 * the UTS issuer identifier (RFC 7523 / RFC 10070 section 4), its `iss` and `sub` are `kilo-web`,
 * it lives at most 300 seconds and its `jti` is accepted once.
 * Every response is `Cache-Control: no-store`. Errors use the RFC 6749 JSON shape, and only 429
 * and 503 carry `Retry-After`; a client retries only those.
 *
 * A live session whose active account a prepared authority hold masks answers HTTP 503 with
 * error `account_held` and `Retry-After`. The hold is temporary: a retry after it aborts succeeds
 * with a fresh client assertion (new `jti`), so clients keep the session handle and retry rather
 * than treating the session as ended.
 */

/** `POST <issuer>/account/browser-sessions/read`: the live session a handle names. */
export const UTS_BROWSER_SESSION_READ_PATH = '/account/browser-sessions/read';
/**
 * `POST <issuer>/account/browser-sessions/token`: one access token for one `scope` and its exact
 * `resource` origin, from the session. An optional `org` (one organization id) binds the token to
 * that organization (design 5.8); a scope that needs the `org` claim requires it. UTS mints it only
 * while the session's subject is an active member there, in a role the scope allows, whose sign-in
 * meets the organization's SSO rule, all read in the minting statement; otherwise 403
 * `access_denied`. The token's `sub` is always the session's subject. An optional JSON-encoded
 * `inherited_membership` (`BrowserInheritedMembership`) is accepted only with `org` on an
 * organization resource scope for the `kilo-web` BFF; the live membership, role and SSO checks
 * still decide, and the issuance audit records the inherited source.
 */
export const UTS_BROWSER_SESSION_TOKEN_PATH = '/account/browser-sessions/token';
/**
 * `POST <issuer>/account/browser-sessions/tickets`: one 60-second single-use ticket for the one
 * purpose and audience the scope's mapping fixes (contract C3).
 */
export const UTS_BROWSER_SESSION_TICKET_PATH = '/account/browser-sessions/tickets';
/** `tickets` (200): the ticket and the purpose and audience it opens. */
export const BrowserSessionTicketSchema = TicketResponseSchema;
export type BrowserSessionTicket = z.infer<typeof BrowserSessionTicketSchema>;

export const UTS_BROWSER_SESSION_DEADLINE_PARAM = 'include_session_deadline';

/** The single-use secret-CRUD confirmation code a browser-session mint redeems. */
export const UTS_BROWSER_CONFIRMATION_CODE_PARAM = 'confirmation_code';

/** The signing-key kid a `uts:keys.revoke-kid` browser-session mint binds to. */
export const UTS_BROWSER_REVOKE_KID_PARAM = 'revoke_kid';

/**
 * The credential-recovery clear target a `uts:recovery.clear` browser-session mint binds to: one
 * subject and one operation id, JSON-encoded in the `recovery_clear` form field.
 */
export const UTS_BROWSER_RECOVERY_CLEAR_PARAM = 'recovery_clear';
export const BrowserRecoveryClearTargetSchema = z.strictObject({
  subject: SubjectSchema.refine(value => value.trim() === value, 'subject must be trimmed'),
  operation_id: z.uuid(),
});
export type BrowserRecoveryClearTarget = z.infer<typeof BrowserRecoveryClearTargetSchema>;

/**
 * The production blind-write target a `sts:secret-crud` browser-session mint binds to: one
 * request id and the lowercase hex SHA-256 digest of the secret value, JSON-encoded in the
 * `secret_crud_write` form field.
 */
export const UTS_BROWSER_SECRET_CRUD_WRITE_PARAM = 'secret_crud_write';
export const BrowserSecretCrudWriteTargetSchema = z.strictObject({
  request_id: z.uuid(),
  value_sha256: z.string().regex(SECRET_CRUD_VALUE_SHA256_PATTERN),
});
export type BrowserSecretCrudWriteTarget = z.infer<typeof BrowserSecretCrudWriteTargetSchema>;

/**
 * The internal-read-proxy mint target an `internal-read-proxy:staff.manage` browser-session mint
 * binds to: service, TTL days, and canonical SHA-256 hex digest of the mint parameters, JSON-
 * encoded in the `read_proxy_mint` form field.
 */
export const UTS_BROWSER_READ_PROXY_MINT_PARAM = 'read_proxy_mint';
export const BrowserReadProxyMintTargetSchema = InternalReadProxyMintBindingTargetSchema;
export type BrowserReadProxyMintTarget = InternalReadProxyMintBindingTarget;

/**
 * An effective membership in the organization named by the form's `org` field. The value is a
 * JSON-encoded `BrowserInheritedMembership`, accepted only with `org` on an organization resource
 * scope for the `kilo-web` BFF; the live membership, role and SSO proof still decide and the
 * issuance audit records the inherited source.
 */
export const UTS_BROWSER_INHERITED_MEMBERSHIP_PARAM = 'inherited_membership';
export const BrowserInheritedMembershipSchema = z.strictObject({
  source: z.literal('inherited'),
  role: z.enum(ORGANIZATION_MANAGE_ROLES),
});
export type BrowserInheritedMembership = z.infer<typeof BrowserInheritedMembershipSchema>;

/**
 * The approval-decision binding of one STS secret-CRUD decision (Step 14). The caller never
 * sends this binding: at the per-session mint of the step-up-gated
 * `sts:secret-crud.approve` scope it presents only the single-use confirmation code
 * (`UTS_BROWSER_CONFIRMATION_CODE_PARAM`), and UTS constructs the binding from the consumed
 * confirmation record and signs it into the token's `decision_binding` claim, so the approval
 * a fresh-passkey token authorizes is bound inside the token itself to one request, one
 * decision and the STS-issued single-use nonce.
 */
export const UTS_BROWSER_DECISION_BINDING_PARAM = 'decision_binding';
export const STS_SECRET_CRUD_SCOPE = STS_SECRET_CRUD.scope;
export const STS_SECRET_CRUD_APPROVE_SCOPE = STS_SECRET_CRUD_APPROVE.scope;
export { INTERNAL_READ_PROXY_MINT_ACTION, SECRET_CRUD_EXECUTE_WRITE_ACTION };
/** The recent-sign-in window of the Tier B credential gate. */
export const UTS_BROWSER_REAUTH_MAX_AGE_SECONDS = 600;
/** The staff-mint step-up window: a passkey proof this recent, bound to the staff purpose. */
export const UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS = APPROVER_STEP_UP_MAX_AGE_SECONDS;
/** Design 5.3: a browser session's idle lifetime. */
export const UTS_BROWSER_SESSION_IDLE_SECONDS = 14 * 24 * 60 * 60;
/** Design 5.3: a browser session's absolute lifetime, and its cookie's. */
export const UTS_BROWSER_SESSION_ABSOLUTE_SECONDS = 30 * 24 * 60 * 60;
/** The `account_held` error of a live session masked by a prepared authority hold (503). */
export const UTS_BROWSER_ACCOUNT_HELD_ERROR = 'account_held';
/** The `invalid_session` error of a handle that names no live session (401). */
export const UTS_BROWSER_INVALID_SESSION_ERROR = 'invalid_session';
/** The lifetime of one browser-handoff proof. */
export const UTS_BROWSER_HANDOFF_PROOF_SECONDS = 120;
/** The most device sign-ins one client holds; the profile copy names the same cap. */
export const UTS_DEVICE_GRANTS_PER_CLIENT_MAX = 30;

export const UTS_BROWSER_RECOVERY_REQUEST_PARAM = 'recovery_request';
export const UTS_BROWSER_RECOVERY_GRANT_TYPE = 'urn:kilo:oauth:grant-type:web-recovery';
export const KILO_WEB_RECOVERY_REQUEST_TYP = 'kilo-web-recovery+jwt';

export const BrowserRecoveryBindingSchema = z.strictObject({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  subject: z.string().min(1).max(255),
});
export type BrowserRecoveryBinding = z.infer<typeof BrowserRecoveryBindingSchema>;

/** `POST <issuer>/account/browser-sessions/end`: ends this browser session only. */
export const UTS_BROWSER_SESSION_END_PATH = '/account/browser-sessions/end';
/** `POST <issuer>/account/browser-sessions/end-all`: ends every browser session of the subject. */
export const UTS_BROWSER_SESSION_END_ALL_PATH = '/account/browser-sessions/end-all';
/** `1` confirms that a previous end-all batch was published, without changing its JSON shape. */
export const UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER = 'x-uts-end-all-replayed';
/**
 * `POST <issuer>/account/devices/revoke`: ends one first-party refresh grant of the subject
 * (matched by its id, device session id, or parent grant id, across first-party clients rather
 * than only CLI or mobile) or one workflow grant (`revokeWebDevice`).
 */
export const UTS_DEVICE_REVOKE_PATH = '/account/devices/revoke';

/** RFC 7523 section 2.2: the `client_assertion_type` of a private-key JWT. */
export const UTS_CLIENT_ASSERTION_TYPE = UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER;

/** A `kilo-web` key id: the prefix and the RFC 7638 SHA-256 thumbprint of the public key. */
export const KILO_WEB_KID_PREFIX = 'kilo-web-';
/** UTS holds at most two `kilo-web` public keys, so a rotation has no gap. */
export const KILO_WEB_CLIENT_MAX_KEYS = 2;
/** A client assertion lives at most this long (`exp - iat`). */
export const KILO_WEB_ASSERTION_MAX_LIFETIME_SECONDS = 300;

/** The sign-in method of a session the removed legacy bridge created; never a fresh sign-in. */
export const LEGACY_SESSION_AMR = 'legacy_session';

const INTERACTIVE_BROWSER_AMR = {
  oauth: true,
  sso: true,
  email_link: true,
  email_code: true,
  passkey: true,
  access_code: true,
};

export function hasInteractiveBrowserSignIn(amr: readonly string[] | undefined): boolean {
  return (
    amr !== undefined &&
    !amr.includes(LEGACY_SESSION_AMR) &&
    amr.some(method => Object.hasOwn(INTERACTIVE_BROWSER_AMR, method))
  );
}

export type PersonalRuntimeControlAdmissionInput = {
  clientId: string;
  org: string | null | undefined;
  actor: unknown;
  claims: Pick<UtsAccessTokenClaims, 'req' | 'bot_user' | 'cloud_session' | 'exp' | 'iat' | 'amr'>;
  expectedCloudSession?: string;
  hasOrganizationHeader: boolean;
};

/** One canonical admission predicate for a personal-runtime-control token. */
export function isPersonalRuntimeControlAdmitted(
  input: PersonalRuntimeControlAdmissionInput
): boolean {
  const { clientId, org, actor, claims, expectedCloudSession, hasOrganizationHeader } = input;
  return (
    clientId === KILO_WEB_CLIENT_ID &&
    org == null &&
    actor == null &&
    claims.req === undefined &&
    claims.bot_user === undefined &&
    typeof claims.cloud_session === 'string' &&
    claims.cloud_session.length > 0 &&
    (expectedCloudSession === undefined || claims.cloud_session === expectedCloudSession) &&
    claims.exp > claims.iat &&
    claims.exp - claims.iat <= PERSONAL_RUNTIME_CONTROL_LIFETIME_SECONDS &&
    hasInteractiveBrowserSignIn(claims.amr) &&
    !hasOrganizationHeader
  );
}

const Base64urlKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const webKeyMetadata = {
  use: z.literal('sig'),
  kid: z.string().regex(/^kilo-web-[A-Za-z0-9_-]{43}$/),
};

/** One public half of a `kilo-web` signing key, as `KILO_WEB_CLIENT_JWKS` lists it. */
export const KiloWebPublicJwkSchema = z.discriminatedUnion('alg', [
  EdDsaPublicJwkSchema.extend(webKeyMetadata),
  Es384PublicJwkSchema.extend(webKeyMetadata),
]);

/** The value of the UTS var `KILO_WEB_CLIENT_JWKS`: one or two public keys, distinct kids. */
export const KiloWebClientJwksSchema = z
  .strictObject({ keys: z.array(KiloWebPublicJwkSchema).min(1).max(KILO_WEB_CLIENT_MAX_KEYS) })
  .refine(
    jwks => new Set(jwks.keys.map(key => key.kid)).size === jwks.keys.length,
    'each kid appears once'
  );

/** The opaque browser-session handle: 32 bytes in base64url. */
export const SessionHandleSchema = Base64urlKey;

const EpochSeconds = z.number().int().positive();
const LowercaseUuid = z.uuid().regex(/^[0-9a-f-]{36}$/);

/**
 * The session fields of a code exchange and a `read`. `subject` is the account id and every access
 * token's `sub`. `auth_time` is the last sign-in or step-up; `issued_at` is when the current
 * handle was issued, at the code exchange that minted it, and never moves on `read` or `token`.
 * An in-place step-up (passkey or secret-CRUD confirmation) advances `auth_time` without rotating
 * the handle, so `auth_time` may be after `issued_at`; `issued_at` remains the handle's issuance
 * time and the subject-revocation fence.
 * `sso_connection` and `sso_organization` are the WorkOS ids of a verified SSO profile, present
 * only when `amr` includes `sso`.
 */
const SessionShape = {
  session_id: LowercaseUuid,
  subject: z.string().min(1).max(255),
  auth_time: EpochSeconds,
  amr: z.array(z.string().min(1)).min(1).max(8),
  sso_connection: z.string().min(1).max(255).optional(),
  sso_organization: z.string().min(1).max(255).optional(),
  issued_at: EpochSeconds,
  idle_expires_at: EpochSeconds,
  expires_at: EpochSeconds,
};

type SsoFields = {
  amr: string[];
  sso_connection?: string | undefined;
  sso_organization?: string | undefined;
};
const ssoOnlyWithSso = (fields: SsoFields) =>
  fields.amr.includes('sso') ||
  (fields.sso_connection === undefined && fields.sso_organization === undefined);
const SSO_RULE = 'sso_connection and sso_organization appear only when amr includes sso';

/**
 * The `kilo-web` code exchange's answer: the token response (no refresh members; `issued_tokens`
 * lists every token and the RFC 6749 members describe the first) plus the browser session. A retry
 * with the same code, redirect URI and PKCE verifier inside the code's lifetime gets the same
 * `session_id` and `session_handle` and new access tokens. A prepared authority hold that masks the
 * account answers 503 `account_held` with `Retry-After` without consuming the code, so the same
 * callback completes once the hold aborts.
 */
export const BrowserSessionGrantSchema = z
  .strictObject({
    access_token: z.string().min(1),
    token_type: z.literal('Bearer'),
    expires_in: z.number().int().positive(),
    scope: UtsScopeSchema,
    issued_tokens: z.array(IssuedTokenSchema).min(1).max(UTS_MAX_TOKENS_PER_CALL),
    session_handle: SessionHandleSchema,
    ...SessionShape,
  })
  .refine(ssoOnlyWithSso, SSO_RULE)
  .refine(
    grant => grant.issued_tokens.every(token => token.token_type === grant.token_type),
    'browser session issued tokens must match the Bearer token_type'
  );

/** `read` (200): only a live session; any other handle answers 401 `invalid_session`. */
export const BrowserSessionReadSchema = z
  .strictObject({ status: z.literal('active'), ...SessionShape })
  .refine(ssoOnlyWithSso, SSO_RULE);
export type BrowserSessionRead = z.infer<typeof BrowserSessionReadSchema>;

/** `token` (200) when `include_session_deadline=true`: the effective deadline is in Unix seconds. */
export const BrowserSessionTokenSchema = z.strictObject({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
  session_deadline: EpochSeconds,
  scope: UtsScopeSchema,
});

/**
 * `end` (200): `session_id` only on the call that ended the session; a repeat, or the stored handle
 * of a session that already ended, answers without it. Both are authoritative. A handle that names
 * no stored session (never issued, or replaced by a later code exchange such as a step-up) answers
 * 401 `invalid_session`, so a stale handle never reports a live session as ended.
 */
export const BrowserSessionEndSchema = z.strictObject({
  status: z.literal('ended'),
  session_id: LowercaseUuid.optional(),
});

/** `end-all` (200): how many browser sessions this call ended. */
export const BrowserSessionEndAllSchema = z.strictObject({
  status: z.literal('ended'),
  ended: z.number().int().nonnegative(),
});

/** `devices/revoke` (200): the same answer whether or not the `sid` was the caller's own. */
export const DeviceRevokeSchema = z.strictObject({ status: z.literal('ended') });

/**
 * `POST <issuer>/account/browser-sessions/method-add`: opens a Tier A `method_add` gate pass for
 * the live session the handle names and answers a 120-second sealed link-start URL on the issuer
 * for one OAuth provider. `kilo-web` calls it only after it verified the emailed change code.
 */
export const UTS_BROWSER_SESSION_METHOD_ADD_PATH = '/account/browser-sessions/method-add';
/** The form field naming the provider the link starts for. */
export const UTS_BROWSER_METHOD_ADD_PROVIDER_PARAM = 'provider';
/** The form field naming the app page the finished link returns to. */
export const UTS_BROWSER_METHOD_ADD_RETURN_PATH_PARAM = 'return_path';
/** Where a finished link returns when the caller names no page. */
export const UTS_BROWSER_METHOD_ADD_DEFAULT_RETURN_PATH = '/connected-accounts';
/** The lifetime of one sealed link-start handoff. */
export const UTS_BROWSER_METHOD_ADD_HANDOFF_SECONDS = 120;
/** The query parameter of the provider start that carries the sealed handoff. */
export const UTS_LINK_HANDOFF_PARAM = 'handoff';

const APP_RETURN_PATH_MAX_LENGTH = 512;
/**
 * One `/`, then unencoded RFC 3986 path characters not starting with `/`, then an optional query
 * whose every `%` starts a valid escape. A backslash, `//`, a fragment, whitespace and a `%` in
 * the path are refused rather than decoded. This pattern does not enforce the separate
 * dot-segment and reserved `/api` namespace rules; `utsAppReturnPath` checks those explicitly.
 */
const APP_RETURN_PATH_PATTERN =
  /^\/(?:[\w\-.~!$&'()*+,;=:@][\w\-.~!$&'()*+,;=:@/]*)?(?:\?(?:[\w\-.~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?$/;

/**
 * `candidate` when it is a canonical relative page path on the app origin, else null.
 *
 * Beyond the `APP_RETURN_PATH_PATTERN` character-set rules, this validator enforces three
 * security invariants:
 * - Rejects `.` and `..` path segments.
 * - Rejects the reserved `/api` namespace (`/api` and every path under `/api/`), compared
 *   case-insensitively.
 * - Requires the candidate to round-trip canonically through `URL` on the app origin, rejecting
 *   anything whose parsed pathname and search differ from the input.
 */
export function utsAppReturnPath(candidate: string): string | null {
  if (candidate.length > APP_RETURN_PATH_MAX_LENGTH || !APP_RETURN_PATH_PATTERN.test(candidate)) {
    return null;
  }
  const queryStart = candidate.indexOf('?');
  const path = queryStart === -1 ? candidate : candidate.slice(0, queryStart);
  if (path.split('/').some(segment => segment === '.' || segment === '..')) return null;
  const lowerPath = path.toLowerCase();
  if (lowerPath === '/api' || lowerPath.startsWith('/api/')) return null;
  const base = 'https://return-path.invalid';
  const url = new URL(candidate, base);
  return url.origin === base && url.pathname + url.search === candidate ? candidate : null;
}

/** `method-add` (200): the opened gate pass, the link-start URL and its expiry in Unix seconds. */
export const BrowserSessionMethodAddSchema = z.strictObject({
  gate_pass: LowercaseUuid,
  link_start_url: z.url().max(4096),
  expires_at: EpochSeconds,
});
export type BrowserSessionMethodAdd = z.infer<typeof BrowserSessionMethodAddSchema>;

/** `POST <issuer>/account/devices/list`: the caller's live first-party device sign-ins. */
export const UTS_DEVICE_LIST_PATH = '/account/devices/list';
/** The most device sign-ins one list answers; the web client caps the body at 256 KiB. */
export const UTS_DEVICE_LIST_MAX = 100;
/** JS Date range upper bound in Unix seconds (8.64e12). */
const DeviceEpochSeconds = EpochSeconds.max(8_640_000_000_000);

/** One live root device grant of the caller, as `devices/list` names it. */
export const DeviceGrantSchema = z.strictObject({
  sid: LowercaseUuid,
  client_id: z.string().min(1).max(255),
  device_label: z.string().min(1).max(128),
  platform: z.string().min(1).max(64),
  org: LowercaseUuid.nullable(),
  signed_in_at: DeviceEpochSeconds,
  last_used_at: DeviceEpochSeconds,
  expires_at: DeviceEpochSeconds,
});
export type DeviceGrant = z.infer<typeof DeviceGrantSchema>;

/** `devices/list` (200): the caller's active root device grants, most recently used first. */
export const DeviceListSchema = z.strictObject({
  devices: z.array(DeviceGrantSchema).max(UTS_DEVICE_LIST_MAX),
});
