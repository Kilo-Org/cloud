import { z } from 'zod';
import { SubjectSchema } from './subjects';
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
 * Ending the grant (session end, termination, account block) puts its id on the revocation feed as
 * a `sandbox_grant` entry and ends every token the broker minted from it. The broker never forwards
 * a token for a scope the request did not select.
 */

/** The issue route of the mint Worker. */
export const UTS_SANDBOX_GRANT_PATH = '/internal/sandbox-grants';
/** The broker mint route of the mint Worker. */
export const UTS_SANDBOX_TOKEN_PATH = '/internal/sandbox-tokens';

/** The STS scope (audience `uts`) the issue route requires. */
export const UTS_SANDBOX_GRANT_ISSUE_SCOPE = 'uts:sandbox-grant.issue';
/** The STS scope (audience `uts`) the broker mint route requires. */
export const UTS_SANDBOX_TOKEN_MINT_SCOPE = 'uts:sandbox-token.mint';

/** The one workload the routes admit, as the STS token names it. */
export const UTS_SANDBOX_WORKLOAD = 'cloud-agent-next';

/** A grant lives at most 24 hours, the runtime authorization's own maximum. */
export const UTS_SANDBOX_GRANT_MAX_TTL_SECONDS = 24 * 60 * 60;
export const UTS_SANDBOX_GRANT_MIN_TTL_SECONDS = 60;

/** A broker token lives at most 5 minutes; renewal mints again from the same grant. */
export const UTS_SANDBOX_TOKEN_MAX_LIFETIME_SECONDS = 300;

/** An opaque service-object id: the session, authorization or allocation it binds. */
const ResourceIdSchema = z.string().min(1).max(256);

export const SandboxGrantRequestSchema = z.strictObject({
  /** The account the sandbox acts for. */
  sub: SubjectSchema,
  session_id: ResourceIdSchema,
  authorization_id: ResourceIdSchema,
  allocation_id: ResourceIdSchema,
  org: z.uuid().optional(),
  scopes: z.array(UtsScopeSchema).min(1).max(64),
  ttl: z
    .number()
    .int()
    .min(UTS_SANDBOX_GRANT_MIN_TTL_SECONDS)
    .max(UTS_SANDBOX_GRANT_MAX_TTL_SECONDS),
});
export type SandboxGrantRequest = z.infer<typeof SandboxGrantRequestSchema>;

export const SandboxGrantResponseSchema = z.strictObject({ grant_id: z.uuid() });
export type SandboxGrantResponse = z.infer<typeof SandboxGrantResponseSchema>;

export const SandboxTokenRequestSchema = z.strictObject({
  grant_id: z.uuid(),
  scope: UtsScopeSchema,
});
export type SandboxTokenRequest = z.infer<typeof SandboxTokenRequestSchema>;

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
 * * `session_conflict`: the session already holds a grant with another binding, so a retry can
 *   never rewrite the authority one launch recorded.
 */
export const SANDBOX_GRANT_DENIALS = [
  'account_inactive',
  'membership_denied',
  'session_conflict',
] as const;
export type SandboxGrantDenial = (typeof SANDBOX_GRANT_DENIALS)[number];

/**
 * The broker mint's refusals with `403 access_denied` and the reason in `error_description`:
 *
 * * `unknown_grant`: no grant names the id.
 * * `grant_ended`: the grant is ended or expired.
 * * `scope_not_granted`: the scope is not one the grant allows.
 * * `account_inactive`: the grant's account is missing or blocked.
 */
export const SANDBOX_TOKEN_DENIALS = [
  'unknown_grant',
  'grant_ended',
  'scope_not_granted',
  'account_inactive',
] as const;
export type SandboxTokenDenial = (typeof SANDBOX_TOKEN_DENIALS)[number];
