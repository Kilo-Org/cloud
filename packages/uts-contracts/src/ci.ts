import { z } from 'zod';
import { UTS_ACCESS_TOKEN_TYPE_URN } from './exchange';
import { KILO_GATEWAY_INFERENCE_SCOPE } from './scopes';
import { UTS_ACCESS_TOKEN_LIFETIME_SECONDS, UtsScopeSchema } from './token';

/**
 * The CI token exchange at the UTS token endpoint (design 5.3, 5.5 and 6.2; RFC 8693). A GitHub
 * Actions job presents its OIDC token as the `subject_token` and receives one UTS access token for
 * the one account its trust policy names, with one scope from the policy's list, for at most one
 * hour. It replaces a long-lived Kilo API key stored as a repository secret. The token is not
 * refreshable: the job runs the exchange again with a fresh OIDC token.
 *
 * Request (`application/x-www-form-urlencoded`, no `Authorization` header and no `client_id`):
 * `grant_type` is the RFC 8693 grant, `subject_token` the job's OIDC token, whose `aud` is the UTS
 * issuer URL of the environment, `subject_token_type` is `UTS_ID_TOKEN_TYPE_URN`, and exactly one
 * `scope` and one `resource` (RFC 8707: `urn:kilo:service:<audience>` or the audience's listed
 * origin). `requested_token_type` is optional and, when sent, the access-token type.
 */

/** RFC 8693 section 3: the token type of an OpenID Connect ID token, such as a GitHub OIDC token. */
export const UTS_ID_TOKEN_TYPE_URN = 'urn:ietf:params:oauth:token-type:id_token';

/** The issuer of GitHub Actions OIDC tokens on github.com. */
export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';

/** Design 5.3: a CI token lives at most 1 hour; each trust policy sets its own lifetime up to it. */
export const UTS_CI_TOKEN_MAX_LIFETIME_SECONDS = 3600;

/** The complete producer and receiver allowlist for the dedicated Gateway CI grant. */
export const GATEWAY_CI_INFERENCE = {
  repository: 'Kilo-Org/kilocode',
  repositoryId: '946087422',
  repositoryOwnerId: '201822503',
  environment: 'agent',
  ref: 'refs/heads/main',
  scope: KILO_GATEWAY_INFERENCE_SCOPE,
  lifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  policies: {
    'ci-kilocode-docs-sync': {
      workflowRef: 'Kilo-Org/kilocode/.github/workflows/docs-sync.yml@refs/heads/main',
      events: ['schedule', 'workflow_dispatch'],
    },
    'ci-kilocode-v2-port-tracker': {
      workflowRef: 'Kilo-Org/kilocode/.github/workflows/v2-port-tracker.yml@refs/heads/main',
      events: ['push', 'workflow_dispatch'],
    },
  },
} as const;

export type GatewayCiClientId = keyof typeof GATEWAY_CI_INFERENCE.policies;

export function isGatewayCiClientId(clientId: string): clientId is GatewayCiClientId {
  return Object.hasOwn(GATEWAY_CI_INFERENCE.policies, clientId);
}

/** The one fixed payer organization of every per-job Gateway CI bot: the Kilo organization. */
export const KILO_CI_BOT_PAYER_ORGANIZATION_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

function ciBot<Slug extends string, Lifetime extends number>(
  slug: Slug,
  lifetimeSeconds: Lifetime
) {
  return {
    slug,
    accountId: `bot-internal-${slug}`,
    email: `${slug}-internal-bot@kilocode.internal`,
    lifetimeSeconds,
  } as const;
}

/**
 * The one authoritative registry of per-job Gateway CI bots: each CI workload runs as its own
 * `bot-internal-<slug>` account in the Kilo organization, so each job's spend limit and
 * revocation are independent. Bench jobs may spend the CI token's full hour; every other CI job
 * keeps the Gateway's ten minutes.
 */
export const GATEWAY_CI_BOTS = {
  'ci-kilocode-docs-sync': ciBot('ci-kilocode-docs-sync', GATEWAY_CI_INFERENCE.lifetimeSeconds),
  'ci-kilocode-v2-port-tracker': ciBot(
    'ci-kilocode-v2-port-tracker',
    GATEWAY_CI_INFERENCE.lifetimeSeconds
  ),
  'ci-kilocode-landing-review-bot': ciBot(
    'ci-kilocode-landing-review',
    GATEWAY_CI_INFERENCE.lifetimeSeconds
  ),
  'ci-kilocode-publish-version': ciBot(
    'ci-kilocode-publish-version',
    GATEWAY_CI_INFERENCE.lifetimeSeconds
  ),
  'ci-kilo-bench-eval': ciBot('ci-kilo-bench-eval', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-kilo-bench-deepswe': ciBot('ci-kilo-bench-deepswe', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-kilo-bench-frontier': ciBot('ci-kilo-bench-frontier', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-kilo-bench-smoke': ciBot('ci-kilo-bench-smoke', UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  'ci-handbook-weekly-digest': ciBot(
    'ci-handbook-weekly-digest',
    GATEWAY_CI_INFERENCE.lifetimeSeconds
  ),
  'ci-handbook-kilo-review': ciBot('ci-handbook-kilo-review', GATEWAY_CI_INFERENCE.lifetimeSeconds),
} as const;

export type GatewayCiBotWorkload = keyof typeof GATEWAY_CI_BOTS;
export type GatewayCiBot = (typeof GATEWAY_CI_BOTS)[GatewayCiBotWorkload];

export const GATEWAY_CI_BOT_WORKLOADS = Object.keys(GATEWAY_CI_BOTS) as GatewayCiBotWorkload[];

/** The provisioning selectors of the per-job CI bots: their internal-bot slugs. */
export const GATEWAY_CI_BOT_SLUGS = Object.values(GATEWAY_CI_BOTS).map(bot => bot.slug);

export const GATEWAY_CI_BOT_ACCOUNT_IDS = Object.values(GATEWAY_CI_BOTS).map(bot => bot.accountId);

export function isGatewayCiBotWorkload(value: string): value is GatewayCiBotWorkload {
  return Object.hasOwn(GATEWAY_CI_BOTS, value);
}

export function gatewayCiBot(workload: string): GatewayCiBot | undefined {
  return isGatewayCiBotWorkload(workload) ? GATEWAY_CI_BOTS[workload] : undefined;
}

export function isGatewayCiBotAccountId(accountId: string): boolean {
  return GATEWAY_CI_BOT_ACCOUNT_IDS.some(id => id === accountId);
}

export function gatewayCiBotMaxLifetimeSeconds(workload: string): number {
  return gatewayCiBot(workload)?.lifetimeSeconds ?? 0;
}

/** The exact bot account of a CI workload, or undefined for any other workload. */
export function gatewayCiBotAccountId(workload: string): string | undefined {
  return gatewayCiBot(workload)?.accountId;
}

/** The success answer (RFC 8693 section 2.2.1). No refresh token is issued. */
export const CiTokenResponseSchema = z.strictObject({
  access_token: z.string().min(1),
  issued_token_type: z.literal(UTS_ACCESS_TOKEN_TYPE_URN),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(UTS_CI_TOKEN_MAX_LIFETIME_SECONDS),
  scope: UtsScopeSchema,
});
export type CiTokenResponse = z.infer<typeof CiTokenResponseSchema>;
