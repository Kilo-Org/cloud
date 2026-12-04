import { z } from 'zod';
import { UtsAudienceSchema, UtsScopeSchema } from './token';
import { KILO_WEB_CLIENT_ID } from './clients';
import {
  BFF_RESOURCE_SCOPES,
  UTS_ACCOUNT_AUDIENCE,
  UTS_CREDENTIAL_SCOPES,
  type UtsScopeEntry,
} from './scopes';
import { UtsWorkGrantTargetSchema } from './work-grants';

/**
 * Durable workflow grants (design 5.3): the authority behind an automation that runs after its
 * user's browser session is gone. The user enables the automation in the browser and consents
 * once; UTS stores a grant naming the user, the automation's workload, the exact scopes and the
 * organization. Only that workload can turn the grant into short-lived access tokens, and only
 * for scopes the grant holds.
 *
 * Create (consent): `POST <issuer>/account/workflow-grants`, an `application/x-www-form-urlencoded`
 * POST like the browser-session API, with the `kilo-web` client assertion for that exact URL, the
 * caller's `session_handle`, one `purpose`, one or more `scope` parameters and an optional `org`.
 * The answer is `{grant_id}`; the web app stores it on the automation's configuration row and
 * revokes it through `POST /account/devices/revoke` with `sid` = the grant id.
 *
 * Mint (unattended): `POST <issuer>/internal/workflow-tokens` with `Authorization: Bearer <STS
 * token>` for audience `uts` and the one STS scope `uts:workflow-token.mint`, and a JSON body
 * `{grant_id, scope}`. The mint Worker's `WORKFLOW_TOKEN_POLICIES` says which purposes and scopes
 * each calling workload may mint; the grant's `requesting_workload` must be the caller.
 *
 * The token's `sub` is usually the consenting user; Bitbucket Code Reviewer operations use the
 * grant organization's Code Reviewer bot. `sid` is the grant, `client_id` is `kilo-web`, and
 * `act.sub` and `req` name the requesting workload. It lives at most 5 minutes and has no refresh
 * token: the workload mints again. Revoking the grant puts its id on the revocation feed, so every
 * verifier refuses the tokens already issued.
 */

/** The BFF create route, and the STS mint route. */
export const UTS_WORKFLOW_GRANTS_PATH = '/account/workflow-grants';
export const UTS_WORKFLOW_TOKENS_PATH = '/internal/workflow-tokens';
/**
 * Ends the exact `git-forge` grant the web app created for one organization's Bitbucket
 * workspace access token. The caller presents the STS mint scope, as it does to mint, and the
 * grant must be that scope's alone for the named organization; a missing grant answers 204 as
 * an already-ended one does.
 */
export const UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH =
  '/internal/bitbucket-workspace-access-token-grants/revoke';

export const BitbucketWorkspaceAccessTokenGrantRevokeRequestSchema = z.strictObject({
  grant_id: z.uuid(),
  org: z.uuid(),
});
export const UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH =
  '/internal/bitbucket-code-review-grants/revoke';

export const BitbucketCodeReviewGrantRevokeRequestSchema = z.strictObject({
  grant_id: z.uuid(),
  org: z.uuid(),
});

export const CODE_REVIEWER_SUBJECT_PREFIX = 'bot-code-review';

export function bitbucketCodeReviewerSubject(organizationId: string): string {
  return `${CODE_REVIEWER_SUBJECT_PREFIX}-${organizationId}`;
}

/** The STS scope (audience `uts`) a caller's service token must carry to mint. */
export const UTS_WORKFLOW_TOKEN_MINT_SCOPE = 'uts:workflow-token.mint';

/** A workflow access token lives at most 5 minutes; the workload mints again. */
export const UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS = 300;

/** Whether a scope can be held by a durable grant, independent of its org binding. */
export function workflowScopeEligible(scope: string, entry: UtsScopeEntry): boolean {
  return (
    !UTS_CREDENTIAL_SCOPES.includes(scope) &&
    !entry.stepUp &&
    !entry.privileged &&
    entry.subjects.kind !== 'staff' &&
    entry.audience !== UTS_ACCOUNT_AUDIENCE &&
    // A runtime-lease scope is minted only from its live parent lease, never from a grant.
    entry.issuance !== 'runtime_lease' &&
    // The BFF's browser-session resource scopes are minted from a live session, never from a
    // durable grant: naming `kilo-web` in the registry does not widen grant eligibility.
    !BFF_RESOURCE_SCOPES.has(scope) &&
    (entry.delegable ||
      (entry.issuance === 'grant' && entry.allowedClients.includes(KILO_WEB_CLIENT_ID)))
  );
}

/** The most scopes one grant names. */
export const UTS_WORKFLOW_GRANT_MAX_SCOPES = 8;

/**
 * Every automation the web app can create a grant for, and the STS workload that requests its
 * tokens. The purpose names the consent the user gives; UTS derives the workload from it, so a
 * browser can never create a grant another workload would hold. The bot automations run inside
 * the web app today, so their workload is `web`.
 */
export const UTS_WORKFLOW_PURPOSES = {
  'code-review': 'web',
  'security-auto-analysis': 'security-auto-analysis',
  'webhook-trigger': 'webhook-agent-ingest',
  'slack-bot': 'web',
  'discord-bot': 'web',
  'git-forge': 'web',
  'github-bot': 'web',
  'kiloclaw-instance': 'kiloclaw',
} as const;
export type UtsWorkflowPurpose = keyof typeof UTS_WORKFLOW_PURPOSES;

export const UtsWorkflowPurposeSchema = z.enum(
  Object.keys(UTS_WORKFLOW_PURPOSES) as [UtsWorkflowPurpose, ...UtsWorkflowPurpose[]]
);

/** The grant the BFF asks for: the automation's purpose, its exact scopes and its organization. */
export const WorkflowGrantRequestSchema = z.strictObject({
  purpose: UtsWorkflowPurposeSchema,
  scopes: z.array(UtsScopeSchema).min(1).max(UTS_WORKFLOW_GRANT_MAX_SCOPES),
  org: z.uuid().optional(),
  target: UtsWorkGrantTargetSchema.optional(),
});
export type WorkflowGrantRequest = z.infer<typeof WorkflowGrantRequestSchema>;

export const WorkflowGrantResponseSchema = z.strictObject({ grant_id: z.uuid() });
export type WorkflowGrantResponse = z.infer<typeof WorkflowGrantResponseSchema>;

/** The mint request: one live grant and one scope the grant holds. */
export const WorkflowTokenRequestSchema = z.strictObject({
  grant_id: z.uuid(),
  scope: UtsScopeSchema,
});
export type WorkflowTokenRequest = z.infer<typeof WorkflowTokenRequestSchema>;

/** The success answer. `expires_in` is the token's whole lifetime in seconds. */
export const WorkflowTokenResponseSchema = z.strictObject({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS),
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
});
export type WorkflowTokenResponse = z.infer<typeof WorkflowTokenResponseSchema>;

/**
 * The mint refusals with a JSON body `{ error, error_description? }`:
 *
 * * 400 `invalid_request`: the body is not a `WorkflowTokenRequest`.
 * * 400 `invalid_scope`: the caller's policy for the grant's purpose does not grant the scope, or
 *   the grant does not hold it.
 * * 401 `invalid_token`: no STS token, or not a valid one for audience `uts`.
 * * 403 `insufficient_scope`: a valid STS token for another scope (with `WWW-Authenticate`), or a
 *   workload whose policies name no purpose (without it).
 * * 403 `access_denied`: the grant is missing, revoked or ended by a subject-wide revocation
 *   (`grant_inactive`), its `requesting_workload` is another workload (`wrong_workload`), the
 *   account is blocked (`account_inactive`), or its organization membership no longer allows the
 *   scope (`membership_denied`).
 * * 404 `not_found`: the environment configures no policy, so the mint is off.
 * * 503 `temporarily_unavailable` with `Retry-After`: the STS key set, the identity store or the
 *   signer did not answer; the only refusal worth a retry.
 * * 500 `server_error`.
 */
export const WORKFLOW_TOKEN_DENIALS = [
  'grant_inactive',
  'wrong_workload',
  'account_inactive',
  'membership_denied',
] as const;
export type WorkflowTokenDenial = (typeof WORKFLOW_TOKEN_DENIALS)[number];

/** The create refusals: `{ error, error_description? }` with the browser-session API's statuses. */
export const WORKFLOW_GRANT_CREATE_DENIALS = [
  'invalid_session',
  'org_denied',
  'assertion_replay',
] as const;
export type WorkflowGrantCreateDenial = (typeof WORKFLOW_GRANT_CREATE_DENIALS)[number];
