import {
  STS_UTS_FACTORY_WORKFLOW_MANAGE,
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE,
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_WORKFLOW_TOKEN_MINT,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import type { UtsEnvironment } from './environment';
import {
  UtsAccessTokenClaimsSchema,
  UtsAudienceSchema,
  UtsScopeSchema,
  type UtsAccessTokenClaims,
} from './token';
import { KILO_WEB_CLIENT_ID } from './clients';
import { productBotUserId } from './bot-identities';
import {
  BFF_RESOURCE_SCOPES,
  BITBUCKET_CODE_REVIEW_SCOPES,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  GITHUB_USER_TOKEN_SCOPE,
  GITLAB_CREDENTIALS_READ_SCOPE,
  SANDBOX_V1_SCOPES,
  UTS_ACCOUNT_AUDIENCE,
  UTS_CREDENTIAL_SCOPES,
  type UtsScopeEntry,
} from './scopes';
import {
  BOT_RUNTIME_PURPOSES,
  type BotRuntimePurpose,
  UtsWorkGrantTargetSchema,
} from './work-grants';

/** Only the direct workflow mint profile, never a child, targeted or runtime grant. */
export const UTS_DIRECT_WORKFLOW_CLAIM_KEYS = [
  'iss',
  'exp',
  'aud',
  'sub',
  'client_id',
  'iat',
  'jti',
  'scope',
  'org',
  'act',
  'req',
  'sid',
  'env',
  'workflow_grant',
] as const satisfies readonly (keyof UtsAccessTokenClaims)[];

const directWorkflowClaimKeySet = new Set<string>(UTS_DIRECT_WORKFLOW_CLAIM_KEYS);

/** Whether every own key of the claims object is a direct workflow mint claim key. */
export function hasOnlyDirectWorkflowClaims(claims: object): boolean {
  return Object.keys(claims).every(key => directWorkflowClaimKeySet.has(key));
}

/** The direct workflow mint profile: the shared access-token claims restricted to its keys. */
export const UtsDirectWorkflowTokenClaimsSchema = UtsAccessTokenClaimsSchema.refine(
  hasOnlyDirectWorkflowClaims,
  'direct workflow tokens carry only direct workflow claim keys'
);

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
export const UTS_FACTORY_WORKFLOW_VERIFY_PATH = '/internal/workflow-grants/verify-factory';
export const UTS_FACTORY_WORKFLOW_VERIFY_SCOPE = STS_UTS_WORKFLOW_GRANT_VERIFY.scope;
export const UTS_FACTORY_WORKFLOW_RECOVER_PATH = '/internal/workflow-grants/recover-factory';
export const UTS_FACTORY_WORKFLOW_REVOKE_PATH = '/internal/workflow-grants/revoke-factory';
export const UTS_FACTORY_WORKFLOW_INACTIVE_HEADER = 'X-Kilo-Factory-Grant-Inactive';
export const UTS_FACTORY_WORKFLOW_MANAGE_SCOPE = STS_UTS_FACTORY_WORKFLOW_MANAGE.scope;

const canonicalUuid = z.uuid().transform(value => value.toLowerCase());

export const FactoryWorkflowBindingSchema = z.strictObject({
  workspaceId: canonicalUuid,
  workflowId: canonicalUuid,
  activationVersion: canonicalUuid,
  repository: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}$/)
    .refine(value => {
      const [owner] = value.split('/');
      return owner !== undefined && !owner.includes('--') && !/\/(?:\.|\.\.)$|\.git$/.test(value);
    }),
});
export type FactoryWorkflowBinding = z.infer<typeof FactoryWorkflowBindingSchema>;

export const FactoryWorkflowVerifyRequestSchema = z.strictObject({
  grant_id: z.uuid(),
  user_id: z.string().min(1).max(255),
  org: z.uuid(),
});
export const FactoryWorkflowVerifyResponseSchema = z.strictObject({
  factory: FactoryWorkflowBindingSchema,
});

export const FactoryWorkflowManageRequestSchema = z.strictObject({
  idempotency_key: canonicalUuid,
  user_id: z.string().min(1).max(255),
  org: canonicalUuid,
  factory: FactoryWorkflowBindingSchema,
});
/**
 * The audited server-side migration mint the web app's checkpointed backfill calls: an existing
 * forge connection that predates the `git-forge` cutover gains the grant a fresh connection gets
 * from its browser consent, with no user action. The route is Web-only and production-only, and it
 * writes the same creation audit event inside the grant's transaction.
 */
export const UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH =
  '/internal/workflow-grants/migrate-git-forge';
/**
 * Ends the one migration grant the Web backfill created for an abandoned connection. The caller
 * presents the migration scope and must be the production Web workload, so only a
 * `server_migration` grant can ever be ended here.
 */
export const UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH =
  '/internal/workflow-grants/migrate-git-forge/revoke';
/** The STS scope the Web migration caller presents. Production Web only. */
export const UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE =
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE.scope;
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

export function bitbucketCodeReviewerSubject(organizationId: string): string {
  return productBotUserId(organizationId, 'code-review');
}

/** The STS scope (audience `uts`) a caller's service token must carry to mint. */
export const UTS_WORKFLOW_TOKEN_MINT_SCOPE = STS_UTS_WORKFLOW_TOKEN_MINT.scope;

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

/** The connection identity fields shared by migration mint and derived revoke requests. */
const MigratedGitForgeConnectionIdentitySchema = z.strictObject({
  user_id: z.string().min(1).max(255),
  scopes: z.array(UtsScopeSchema).min(1).max(UTS_WORKFLOW_GRANT_MAX_SCOPES),
  org: canonicalUuid.nullable().optional(),
  /**
   * The backfill checkpoint's key for this connection: the grant id is derived from it, so a
   * replay of the same request mints the same grant instead of a second one.
   */
  idempotency_key: z.string().min(1).max(255),
});
/** The Web migration request: one existing forge connection's owner and its exact grant scopes. */
export const WorkflowGrantMigrateGitForgeRequestSchema =
  MigratedGitForgeConnectionIdentitySchema.extend({
    /** When the connection's owner last authorized it; the grant dies with a later revocation. */
    authorized_at: z.iso.datetime(),
  });
export const WorkflowGrantMigrateGitForgeResponseSchema = z.strictObject({ grant_id: z.uuid() });

/**
 * The Web migration retirement request: the migration grant and the owner it was minted for, or
 * the same connection fields the mint used, from which the server derives the grant id.
 */
export const WorkflowGrantMigrateGitForgeRevokeRequestSchema = z.union([
  z.strictObject({
    grant_id: canonicalUuid,
    user_id: z.string().min(1).max(255),
  }),
  MigratedGitForgeConnectionIdentitySchema,
]);
export const WorkflowGrantMigrateGitForgeRevokeResponseSchema = z.strictObject({
  revoked: z.boolean(),
});

/**
 * The exact scopes one `git-forge` grant holds: the six the forge integrations mint. The audited
 * migration mints only these, so a pre-existing connection's backfilled grant can never hold a
 * scope its live code does not use.
 */
export const UTS_GIT_FORGE_GRANT_SCOPES: readonly string[] = [
  GITLAB_CREDENTIALS_READ_SCOPE,
  GITHUB_USER_TOKEN_SCOPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  ...Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
];

/**
 * The domain prefix of the migration grant id derivation. Changing it changes every grant id, so
 * the version suffix stays until the derivation itself changes.
 */
const MIGRATED_GIT_FORGE_GRANT_DOMAIN = 'kilo:uts:migrate-git-forge:v1';

/**
 * The grant id one migration request always mints: a v5-shaped UUID over the request's identity
 * fields, so a replayed backfill step addresses the same grant instead of creating a second one.
 * Web Crypto runs the same digest in a Worker, the web app and the test runner, so the caller and
 * the mint agree on the exact grant id before the mint is attempted.
 */
export async function deriveMigratedGitForgeGrantId(input: {
  environment: UtsEnvironment;
  accountId: string;
  org: string | null;
  scopes: readonly string[];
  idempotencyKey: string;
}): Promise<string> {
  const canonical = JSON.stringify([
    MIGRATED_GIT_FORGE_GRANT_DOMAIN,
    input.environment,
    input.accountId,
    input.org?.toLowerCase() ?? '',
    [...input.scopes].sort().join(','),
    input.idempotencyKey,
  ]);
  return workflowGrantId(canonical);
}

export function deriveFactoryWorkflowGrantId(input: {
  environment: UtsEnvironment;
  accountId: string;
  idempotencyKey: string;
}): Promise<string> {
  return workflowGrantId(
    JSON.stringify([
      'kilo:uts:factory-consent:v1',
      input.environment,
      input.accountId,
      input.idempotencyKey.toLowerCase(),
    ])
  );
}

async function workflowGrantId(canonical: string): Promise<string> {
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

const GIT_FORGE_BITBUCKET_CODE_REVIEW_SCOPE_KEY = [...Object.values(BITBUCKET_CODE_REVIEW_SCOPES)]
  .sort()
  .join(' ');

/**
 * Whether one forge connection's live scopes are exactly the grant it would get from its browser
 * consent. GitHub user authorizations and GitLab credentials are account-wide; the Bitbucket
 * workspace token and the Code Reviewer scopes belong to one organization. A mixed set, a partial
 * Bitbucket Code Reviewer set and a duplicate all name no connection, so no grant is minted.
 */
export function isCanonicalGitForgeGrantScopeSet(
  scopes: readonly string[],
  org: string | null
): boolean {
  if (new Set(scopes).size !== scopes.length) return false;
  switch ([...scopes].sort().join(' ')) {
    case GITHUB_USER_TOKEN_SCOPE:
      return org === null;
    case GITLAB_CREDENTIALS_READ_SCOPE:
      return true;
    case BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE:
      return org !== null;
    case GIT_FORGE_BITBUCKET_CODE_REVIEW_SCOPE_KEY:
      return org !== null;
    default:
      return false;
  }
}

/** The bot automations run inside the web app today, so their workload is `web`. */
const BOT_WORKFLOW_PURPOSES = Object.fromEntries(
  BOT_RUNTIME_PURPOSES.map(purpose => [purpose, 'web' as const])
) as { [P in BotRuntimePurpose]: 'web' };

/**
 * Every automation the web app can create a grant for, and the STS workload that requests its
 * tokens. The purpose names the consent the user gives. By default UTS derives the grant's
 * requesting workload from this map entry, so a browser can never create a grant another workload
 * would hold. For a target-bound work-source grant, UTS instead derives `requestingWorkload` from
 * the actor of the matched work-source exchange policy binding (`UTS_EXCHANGE_POLICY`), because
 * the target and scopes select the policy rule that authorizes that actor.
 */
export const UTS_WORKFLOW_PURPOSES = {
  'code-review': 'web',
  'security-auto-analysis': 'security-auto-analysis',
  'webhook-trigger': 'webhook-agent-ingest',
  'factory-workflow': 'factory',
  'git-forge': 'web',
  'kiloclaw-instance': 'kiloclaw',
  ...BOT_WORKFLOW_PURPOSES,
} as const;
export type UtsWorkflowPurpose = keyof typeof UTS_WORKFLOW_PURPOSES;

/** Canonical purpose and workload constants derived from `UTS_WORKFLOW_PURPOSES`. */
export const UTS_FACTORY_WORKFLOW_PURPOSE = 'factory-workflow' as const;
export const UTS_FACTORY_WORKFLOW_WORKLOAD = UTS_WORKFLOW_PURPOSES[UTS_FACTORY_WORKFLOW_PURPOSE];
export const UTS_GIT_FORGE_PURPOSE = 'git-forge' as const;
export const UTS_GIT_FORGE_WORKLOAD = UTS_WORKFLOW_PURPOSES[UTS_GIT_FORGE_PURPOSE];

export const UtsWorkflowPurposeSchema = z.enum(
  Object.keys(UTS_WORKFLOW_PURPOSES) as [UtsWorkflowPurpose, ...UtsWorkflowPurpose[]]
);

/** The grant the BFF asks for: the automation's purpose, its exact scopes and its organization. */
export const WorkflowGrantRequestSchema = z.discriminatedUnion('purpose', [
  z.strictObject({
    purpose: UtsWorkflowPurposeSchema.exclude([UTS_FACTORY_WORKFLOW_PURPOSE]),
    scopes: z.array(UtsScopeSchema).min(1).max(UTS_WORKFLOW_GRANT_MAX_SCOPES),
    org: z.uuid().optional(),
    target: UtsWorkGrantTargetSchema.optional(),
    factory: z.never().optional(),
    idempotency_key: z.never().optional(),
  }),
  z.strictObject({
    purpose: z.literal(UTS_FACTORY_WORKFLOW_PURPOSE),
    scopes: z.tuple([z.literal(SANDBOX_V1_SCOPES.use)]),
    org: canonicalUuid,
    target: z.never().optional(),
    factory: FactoryWorkflowBindingSchema,
    idempotency_key: canonicalUuid,
  }),
]);
export type WorkflowGrantRequest = z.infer<typeof WorkflowGrantRequestSchema>;

export const WorkflowGrantResponseSchema = z.strictObject({ grant_id: z.uuid() });

/** The mint request: one live grant and one scope the grant holds. */
export const WorkflowTokenRequestSchema = z.strictObject({
  grant_id: z.uuid(),
  scope: UtsScopeSchema,
});

/** The success answer. `expires_in` is the token's whole lifetime in seconds. */
export const WorkflowTokenResponseSchema = z.strictObject({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS),
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
});
