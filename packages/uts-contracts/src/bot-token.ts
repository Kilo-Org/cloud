import {
  STS_UTS_BOT_TOKEN_MINT,
  STS_UTS_CI_BOT_ACCOUNT_PROVISION,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import {
  BOUNCER_WATCH_SLUG,
  DEFAULT_BENCHMARK_BOT_SLUG,
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  internalBotUserEmail,
  internalBotUserId,
  UTS_BOT_ACCOUNT_PATTERN,
} from './bot-identities';
import { GATEWAY_CI_BOTS, GATEWAY_CI_BOT_SLUGS, isGatewayCiBotAccountId } from './ci';
import {
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  UtsAudienceSchema,
  UtsScopeSchema,
  type UtsAccessTokenClaims,
} from './token';

/**
 * The bot-token mint (design 5.3, 6.5): a workload that runs as an internal bot account, such as
 * the bouncer watch or the auto-routing benchmark, gets one short-lived UTS access token for that
 * account. It replaces the retired Web bot-token mint and its shared mint secret.
 *
 * Request: `POST <issuer>/internal/bot-tokens` with `Authorization: Bearer <STS token>` for
 * audience `uts` and the one STS scope `uts:bot-token.mint`. Gateway CI bot workloads send
 * `CiBotTokenRequestSchema`, a JSON body that names only one audience and one scope of that
 * audience (omitting `account`); other workloads send `BotTokenRequestSchema`, which also names
 * the bot account. The mint Worker's `BOT_TOKEN_POLICIES`
 * says which bot accounts each calling workload may mint for, in which organization, which scopes
 * and how long; a workload without a policy is refused.
 *
 * The token is an ordinary UTS access token of the bot account: `sub` is the account, `client_id`
 * and `req` name the calling workload, `org` is the policy's organization, and `bot_user` is
 * `true`. It carries no `sid`, `auth_time`, `amr` or `act`, and no refresh token is issued: the
 * workload mints again. Blocking the bot account stops new tokens at once and puts the account on
 * the revocation feed, so verifiers refuse the tokens already issued.
 */

/** The `/internal/` route of the mint. */
export const UTS_BOT_TOKEN_PATH = '/internal/bot-tokens';

/** The STS mint (audience and scope) a caller's service token must carry. */
export const UTS_BOT_TOKEN_MINT = STS_UTS_BOT_TOKEN_MINT;

/** The STS scope (audience `uts`) a caller's service token must carry. */
export const UTS_BOT_TOKEN_MINT_SCOPE = UTS_BOT_TOKEN_MINT.scope;

export const UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE = STS_UTS_CI_BOT_ACCOUNT_PROVISION.scope;

/** The Watch issuer and both receivers bind this exact bot and payer. */
export const BOUNCER_WATCH_BOT = {
  workload: BOUNCER_WATCH_SLUG,
  userId: internalBotUserId(BOUNCER_WATCH_SLUG),
  organizationId: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
} as const;

/** The benchmark bot workload, account, payer organization and mint/verify lifetime. */
export const BENCHMARK_BOT = {
  workload: 'auto-routing-benchmark',
  userId: DEFAULT_BENCHMARK_USER_ID,
  organizationId: DEFAULT_BENCHMARK_ORG_ID,
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
} as const;

export const KWF_INTERNAL_BOT_SLUGS = ['kwf-scanner', 'kwf-fixer', 'kwf-publisher'] as const;

const fixedInternalBotSlugs = [
  BOUNCER_WATCH_SLUG,
  DEFAULT_BENCHMARK_BOT_SLUG,
  ...KWF_INTERNAL_BOT_SLUGS,
] as const;
export const FixedInternalBotInputSchema = z.strictObject({ bot: z.enum(fixedInternalBotSlugs) });

const KWF_INFERENCE_GRANT_LIFETIME_SECONDS = 900;

export const KWF_INFERENCE_GRANTS: readonly InternalBotGrant[] = [
  {
    workload: 'kwf-e2e-runner',
    organizationId: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    subjects: [internalBotUserId(KWF_INTERNAL_BOT_SLUGS[0])],
    maxLifetimeSeconds: KWF_INFERENCE_GRANT_LIFETIME_SECONDS,
  },
  ...KWF_INTERNAL_BOT_SLUGS.map(slug => ({
    workload: slug,
    organizationId: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    subjects: [internalBotUserId(slug)],
    maxLifetimeSeconds: KWF_INFERENCE_GRANT_LIFETIME_SECONDS,
  })),
];

/**
 * Gateway CI bot workloads whose STS mint policy is retired. The accounts stay in
 * `GATEWAY_CI_BOTS` for historical records, admin listings and provisioning, but they are
 * excluded from the active `uts:bot-token.mint` allowlist.
 */
export const RETIRED_GATEWAY_CI_BOT_WORKLOADS = ['ci-kilocode-docs-sync'] as const;

/**
 * The one canonical allowlist of workloads that may hold the STS `uts:bot-token.mint` scope.
 * STS policy validation and the UTS production bot-token policies both enforce this list.
 */
export const UTS_BOT_TOKEN_MINT_WORKLOADS: readonly string[] = [
  BENCHMARK_BOT.workload,
  BOUNCER_WATCH_BOT.workload,
  ...Object.keys(GATEWAY_CI_BOTS).filter(
    workload => !(RETIRED_GATEWAY_CI_BOT_WORKLOADS as readonly string[]).includes(workload)
  ),
  ...KWF_INFERENCE_GRANTS.map(grant => grant.workload),
].sort();

export function ensurableInternalBotAccount(bot: EnsurableInternalBot) {
  return {
    userId: internalBotUserId(bot),
    email: internalBotUserEmail(bot),
    organizationId: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  } as const;
}

const fixedInternalBotAccountIds = fixedInternalBotSlugs.map(
  slug => ensurableInternalBotAccount(slug).userId
);

export function isEnsurableInternalBotAccount(accountId: string): boolean {
  return (
    isGatewayCiBotAccountId(accountId) || fixedInternalBotAccountIds.some(id => id === accountId)
  );
}
export type InternalBotGrant = {
  readonly workload: string;
  readonly organizationId: string;
  readonly subjects: readonly string[];
  readonly maxLifetimeSeconds: number;
};

/** The Watch and benchmark grants derive from the canonical bot registries above. */
export const BOUNCER_WATCH_BOT_GRANT = {
  workload: BOUNCER_WATCH_BOT.workload,
  organizationId: BOUNCER_WATCH_BOT.organizationId,
  subjects: [BOUNCER_WATCH_BOT.userId],
  maxLifetimeSeconds: BOUNCER_WATCH_BOT.maxLifetimeSeconds,
} as const satisfies InternalBotGrant;

export const BENCHMARK_BOT_GRANT = {
  workload: BENCHMARK_BOT.workload,
  organizationId: BENCHMARK_BOT.organizationId,
  subjects: [BENCHMARK_BOT.userId],
  maxLifetimeSeconds: BENCHMARK_BOT.maxLifetimeSeconds,
} as const satisfies InternalBotGrant;

type InternalBotGrantClaims = Pick<
  UtsAccessTokenClaims,
  | 'bot_user'
  | 'client_id'
  | 'req'
  | 'sub'
  | 'org'
  | 'act'
  | 'sid'
  | 'auth_time'
  | 'amr'
  | 'exp'
  | 'iat'
>;

/** Match only already verified access-token claims. Callers still bind the scope and request. */
export function matchesInternalBotGrant(
  claims: InternalBotGrantClaims,
  grant: InternalBotGrant
): boolean {
  return (
    claims.bot_user === true &&
    claims.client_id === grant.workload &&
    claims.req === claims.client_id &&
    claims.org?.toLowerCase() === grant.organizationId &&
    grant.subjects.some(subject => subject === claims.sub) &&
    claims.act === undefined &&
    claims.sid === undefined &&
    claims.auth_time === undefined &&
    claims.amr === undefined &&
    claims.exp - claims.iat <= grant.maxLifetimeSeconds
  );
}

/**
 * The internal bots the admin ensure may provision, each a fixed account and payer organization.
 * A caller names only the key; the account, organization and `member` role are never inputs.
 * The per-job Gateway CI bots and KWF roster join the two original fixed bots.
 */
export const UTS_INTERNAL_BOT_ACCOUNT_PATH = '/internal/internal-bot-account';
export const InternalBotAccountInputSchema = z.strictObject({
  bot: z.enum([...fixedInternalBotSlugs, ...GATEWAY_CI_BOT_SLUGS]),
});
export type EnsurableInternalBot = z.infer<typeof InternalBotAccountInputSchema>['bot'];
export const InternalBotAccountResponseSchema = z.strictObject({
  outcome: z.literal('ensured'),
  accountCreated: z.boolean(),
  membershipCreated: z.boolean(),
});
export type InternalBotAccountResponse = z.infer<typeof InternalBotAccountResponseSchema>;

/**
 * A bot account id, in either shape the product makes: an internal bot as the web app makes it,
 * `bot-internal-` and a slug of 1 to 41 lower-case letters, digits and hyphens that starts with a
 * letter or digit; or a per-organization webhook or CI bot with the organization's lower-case UUID.
 * A policy names the whole account string, never a prefix.
 */
export const UtsBotAccountSchema = z.string().regex(UTS_BOT_ACCOUNT_PATTERN);

export const BotTokenRequestSchema = z.strictObject({
  account: UtsBotAccountSchema,
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
});
export type BotTokenRequest = z.infer<typeof BotTokenRequestSchema>;
/**
 * The request body of a Gateway CI bot workload: `audience` and `scope` only, omitting `account`.
 * Other workloads send `BotTokenRequestSchema` with `account`, `audience`, and `scope`.
 */
export const CiBotTokenRequestSchema = BotTokenRequestSchema.omit({ account: true });

/** The success answer. `expires_in` is the token's whole lifetime in seconds. */
export const BotTokenResponseSchema = z.strictObject({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS),
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
});
export type BotTokenResponse = z.infer<typeof BotTokenResponseSchema>;

/**
 * The refusals with a JSON body `{ error, error_description? }`:
 *
 * * 400 `invalid_request`: the body does not match the request schema for the caller: Gateway CI
 *   bot workloads send `CiBotTokenRequestSchema` (audience and scope only, omitting account),
 *   while other workloads send `BotTokenRequestSchema` (account, audience, and scope).
 * * 400 `invalid_target`: `audience` is not the audience of `scope`.
 * * 400 `invalid_scope`: the caller's policy for the account does not grant the scope.
 * * 401 `invalid_token`: no STS token, or not a valid one for audience `uts`.
 * * 403 `insufficient_scope`: a valid STS token for another scope (with `WWW-Authenticate`), or a
 *   workload that has no policy (without it).
 * * 403 `access_denied`: no policy of the caller names the account (`unknown_account`), the
 *   account is missing or blocked (`account_inactive`), or it is not an active owner or member
 *   of the policy's organization in a role the scope allows (`membership_denied`); the reason is
 *   the `error_description`.
 * * 404 `not_found`: the environment configures no policy, so the mint is off.
 * * 429 `slow_down` with `{ error: 'slow_down', limit: 'caller' }` and `Retry-After`: the calling
 *   workload exceeded its per-workload rate limit; retry after the indicated delay.
 * * 503 `temporarily_unavailable` with `Retry-After`: the STS key set, the identity store or the
 *   signer did not answer; retry after the indicated delay.
 * * 500 `server_error`.
 */
export const BOT_TOKEN_DENIALS = [
  'unknown_account',
  'account_inactive',
  'membership_denied',
] as const;
export type BotTokenDenial = (typeof BOT_TOKEN_DENIALS)[number];
