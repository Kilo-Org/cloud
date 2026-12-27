import {
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_TOKEN_MINT,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UTS_RUNTIME_DELEGATION_MAX_SECONDS } from './exchange';
import { SubjectSchema } from './subjects';
import { SANDBOX_DESTINATION_SCOPES, utsScopeEntry } from './scopes';
import { UtsAudienceSchema, UtsScopeSchema } from './token';

/**
 * The sandbox grant (design 5.10; contract C5). A Cloud Agent run reaches its destinations
 * through a broker that holds no user credential: UTS records one grant per sandbox session, and
 * the broker mints one short-lived access token from it per destination scope.
 *
 * Issue: `POST <issuer>/internal/sandbox-grants` with an STS token for audience `uts` and the one
 * scope `uts:sandbox-grant.issue`, from the `cloud-agent-next` workload. The body binds the grant
 * to the account, the sandbox session, the runtime authorization and the allocation, names the
 * scopes the sandbox may reach, its organization when it acts in one, and its `ttl` in seconds.
 * The launch step that writes the runtime authorization writes this grant too, so a failed write
 * fails the launch.
 *
 * Mint: `POST <issuer>/internal/sandbox-tokens` with an STS token for audience `uts` and the one
 * scope `uts:sandbox-token.mint`, from the same workload. The body names a live grant and one
 * scope of it. The answer is an ordinary access token with `sub` = the grant's account, `sid` =
 * the grant, `org` = the grant's organization, `client_id` and `req` = the workload, and
 * `act: { sub: "cloud-agent-next" }`; at most 5 minutes, renewed by minting again.
 *
 * The issue answer names the grant and its persisted expiry; a repeated issue with the same binding
 * answers both unchanged.
 *
 * End: `DELETE <issuer>/internal/sandbox-grants` with the issue scope and the reserved session key
 * with its authorization and allocation. UTS retires the key whether or not a grant was issued for
 * it, so an issue for a retired key is refused; a repeat with the same binding answers the same.
 *
 * Ending the grant (session end, termination, account block) puts its id on the revocation feed as
 * a `sandbox_grant` entry and ends every token the broker minted from it. The broker never forwards
 * a token for a scope the request did not select.
 */

/** The issue route of the mint Worker. */
export const UTS_SANDBOX_GRANT_PATH = '/internal/sandbox-grants';
/** The broker mint route of the mint Worker. */
export const UTS_SANDBOX_TOKEN_PATH = '/internal/sandbox-tokens';

/** The STS scope (audience `uts`) the issue route requires. */
export const UTS_SANDBOX_GRANT_ISSUE_SCOPE = STS_UTS_SANDBOX_GRANT_ISSUE.scope;
/** The STS scope (audience `uts`) the broker mint route requires. */
export const UTS_SANDBOX_TOKEN_MINT_SCOPE = STS_UTS_SANDBOX_TOKEN_MINT.scope;

/**
 * Whether the sandbox broker may mint `scope` for an account acting in `role`'s organization
 * membership (or no organization when `role` is null). Both the destination allowlist and the
 * organization-role admission come from the canonical UTS scope registry.
 */
export function sandboxDestinationScopeAllowed(scope: string, role: string | null): boolean {
  if (!SANDBOX_DESTINATION_SCOPES.has(scope)) return false;
  const entry = utsScopeEntry(scope);
  if (entry === null) return false;
  if (entry.subjects.kind === 'any_user') return true;
  if (entry.subjects.kind !== 'org_member' || role === null) return false;
  return entry.subjects.roles === 'any' || entry.subjects.roles.some(allowed => allowed === role);
}

/** The one workload the routes admit, as the STS token names it. */
export const UTS_SANDBOX_WORKLOAD = 'cloud-agent-next';

/** A grant lives at most 24 hours, the runtime authorization's own maximum. */
export const UTS_SANDBOX_GRANT_MAX_TTL_SECONDS = UTS_RUNTIME_DELEGATION_MAX_SECONDS;
export const UTS_SANDBOX_GRANT_MIN_TTL_SECONDS = 60;
export const UTS_SANDBOX_GRANT_MAX_SCOPES = 64;

/** A broker token lives at most 5 minutes; renewal mints again from the same grant. */
export const UTS_SANDBOX_TOKEN_MAX_LIFETIME_SECONDS = 300;

/** An opaque service-object id: the session, authorization or allocation it binds. */
const SANDBOX_RESOURCE_ID_MAX_CODE_POINTS = 256;
export const SandboxResourceIdSchema = z
  .string()
  .min(1)
  // A service-object id is capped at 256 Unicode code points, as the store's checks and the
  // PostgreSQL `length` constraints count them. Counting UTF-16 code units would refuse a
  // SQL-valid id containing non-BMP characters, so allow up to twice the code units and refine
  // only when the short-circuit cannot prove the bound.
  .max(SANDBOX_RESOURCE_ID_MAX_CODE_POINTS * 2)
  .refine(
    value =>
      value.length <= SANDBOX_RESOURCE_ID_MAX_CODE_POINTS ||
      Array.from(value).length <= SANDBOX_RESOURCE_ID_MAX_CODE_POINTS,
    `exceeds ${SANDBOX_RESOURCE_ID_MAX_CODE_POINTS} code points`
  );

/** A sandbox scope pattern; the registry decides which destinations it may name. */
export const SandboxScopeSchema = UtsScopeSchema;

/** A grant's TTL: an integer within the contract's 60-second to 24-hour bounds. */
export const SandboxGrantTtlSchema = z
  .number()
  .int()
  .min(UTS_SANDBOX_GRANT_MIN_TTL_SECONDS)
  .max(UTS_SANDBOX_GRANT_MAX_TTL_SECONDS);

/**
 * A reserved sandbox session key, `<sessionId>:<generation>`: the Cloud Agent routing session id
 * and the decimal generation of the reservation. Every grant is issued under one.
 */
export const SandboxSessionKeySchema = SandboxResourceIdSchema.regex(/^.+:(?:0|[1-9]\d*)$/).refine(
  key => Number.isSafeInteger(Number(key.slice(key.lastIndexOf(':') + 1)))
);

/** Formats the canonical `<sessionId>:<generation>` sandbox session key. */
export function formatSandboxSessionKey(sessionId: string, generation: number): string {
  return `${sessionId}:${generation}`;
}

/**
 * Parses a sandbox session key through {@link SandboxSessionKeySchema}, splitting on the last
 * colon so session ids may themselves contain colons. Returns null for any key the contract rejects.
 */
export function parseSandboxSessionKey(
  key: string
): { sessionId: string; generation: number } | null {
  if (!SandboxSessionKeySchema.safeParse(key).success) return null;
  const separator = key.lastIndexOf(':');
  return { sessionId: key.slice(0, separator), generation: Number(key.slice(separator + 1)) };
}

export const SandboxGrantRequestSchema = z.strictObject({
  /** The account the sandbox acts for. */
  sub: SubjectSchema,
  session_id: SandboxSessionKeySchema,
  authorization_id: SandboxResourceIdSchema,
  allocation_id: SandboxResourceIdSchema,
  org: z.uuid().optional(),
  scopes: z.array(SandboxScopeSchema).min(1).max(UTS_SANDBOX_GRANT_MAX_SCOPES),
  ttl: SandboxGrantTtlSchema,
});

/** `expires_at` is the grant's persisted expiry in epoch seconds. */
export const SandboxGrantResponseSchema = z.strictObject({
  grant_id: z.uuid(),
  expires_at: z.number().int().positive(),
});
export type SandboxGrantResponse = z.infer<typeof SandboxGrantResponseSchema>;

/** The end body: the reserved session key and the binding it was reserved for. */
export const SandboxGrantEndRequestSchema = SandboxGrantRequestSchema.pick({
  session_id: true,
  authorization_id: true,
  allocation_id: true,
});
export type SandboxGrantEndRequest = z.infer<typeof SandboxGrantEndRequestSchema>;

export const SandboxTokenRequestSchema = z.strictObject({
  grant_id: z.uuid(),
  scope: SandboxScopeSchema,
});

/** The success answer. `expires_in` is the token's whole lifetime in seconds. */
export const SandboxTokenResponseSchema = z.strictObject({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(UTS_SANDBOX_TOKEN_MAX_LIFETIME_SECONDS),
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
});
export type SandboxTokenResponse = z.infer<typeof SandboxTokenResponseSchema>;

/**
 * The issue route's refusals with `403 access_denied` and the reason in `error_description`:
 *
 * * `account_inactive`: the account is missing or blocked.
 * * `membership_denied`: the body names an organization the account is not an active member of.
 * * `session_conflict`: the session already holds a grant with another binding, or an ended or
 *   expired one, or its key was retired, so a retry can never rewrite or extend the authority one
 *   launch recorded.
 * * `subject_reset`: the account's tokens were reset after this request arrived, less a fixed
 *   10-second clock-skew bound; the launch it carries predates the reset. A launch within 10
 *   seconds after a reset is refused this way too, and a retry after the window succeeds.
 * * `sso_required`: the organization requires SSO; sandbox grants carry no SSO proof, so the
 *   request is unconditionally refused whenever the target organization requires SSO.
 *
 * A scope outside the sandbox destination allowlist, or one the organization role does not admit,
 * answers `400 invalid_scope`.
 */
export const SANDBOX_GRANT_DENIALS = [
  'account_inactive',
  'membership_denied',
  'session_conflict',
  'sso_required',
  'subject_reset',
] as const;
export type SandboxGrantDenial = (typeof SANDBOX_GRANT_DENIALS)[number];

/**
 * The broker mint's refusals with `403 access_denied` and the reason in `error_description`:
 *
 * * `unknown_grant`: no grant names the id.
 * * `grant_ended`: the grant is ended, or expired before the token could be answered.
 * * `scope_not_granted`: the grant does not list the scope, or the destination allowlist no longer
 *   admits it for the account's current organization role.
 * * `account_inactive`: the grant's account is missing or blocked.
 * * `membership_denied`: the account is no longer an active member of the grant's organization.
 * * `sso_required`: the grant's organization requires SSO; sandbox grants carry no SSO proof, so
 *   the mint is unconditionally refused whenever the organization requires SSO.
 *
 * A mint in the same second as an account reset answers `503 temporarily_unavailable`; a retry
 * after that second succeeds when the grant still holds.
 */
export const SANDBOX_TOKEN_DENIALS = [
  'unknown_grant',
  'grant_ended',
  'scope_not_granted',
  'account_inactive',
  'membership_denied',
  'sso_required',
] as const;
export type SandboxTokenDenial = (typeof SANDBOX_TOKEN_DENIALS)[number];
