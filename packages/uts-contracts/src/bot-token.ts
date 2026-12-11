import { z } from 'zod';
import { GATEWAY_CI_BOT_SLUGS, isGatewayCiBotAccountId } from './ci';
import { KILO_API_UTS_SCOPES, KILO_GATEWAY_INFERENCE_SCOPE } from './scopes';
import {
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UtsAudienceSchema,
  UtsScopeSchema,
  type UtsAccessTokenClaims,
} from './token';

/**
 * The bot-token mint (design 5.3, 6.5): a workload that runs as an internal bot account, such as
 * the bouncer watch or the auto-routing benchmark, gets one short-lived UTS access token for that
 * account. It replaces the web app's `/api/internal/bot-token` and its shared mint secret.
 *
 * Request: `POST <issuer>/internal/bot-tokens` with `Authorization: Bearer <STS token>` for
 * audience `uts` and the one STS scope `uts:bot-token.mint`, and a JSON body that names the bot
 * account, one audience and one scope of that audience. The mint Worker's `BOT_TOKEN_POLICIES`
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

/** The STS scope (audience `uts`) a caller's service token must carry. */
export const UTS_BOT_TOKEN_MINT_SCOPE = 'uts:bot-token.mint';

export const UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE = 'uts:ci-bot-account.provision';

/** Design 5.3: a bot token lives at most 1 hour; each policy sets its own lifetime up to it. */
export const UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS = 3600;

/** The Watch issuer and both receivers bind this exact bot and payer. */
export const BOUNCER_WATCH_BOT = {
  workload: 'bouncer-watch',
  userId: 'bot-internal-bouncer-watch',
  organizationId: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
} as const;

export const KWF_INTERNAL_BOT_SLUGS = [
  'kwf-security-janitors',
  'kwf-other-janitors',
  'kwf-endless-e2e',
  'kwf-factory-control',
  'kwf-factory-work-items',
  'kwf-experiment-a',
  'kwf-experiment-b',
  'kwf-igor-review',
] as const;

const fixedInternalBotSlugs = ['bouncer-watch', 'benchmark', ...KWF_INTERNAL_BOT_SLUGS] as const;
export const FixedInternalBotInputSchema = z.strictObject({ bot: z.enum(fixedInternalBotSlugs) });

const INTERNAL_BOT_PAYER_ORGANIZATION_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

export function ensurableInternalBotAccount(bot: EnsurableInternalBot) {
  return {
    userId: `bot-internal-${bot}`,
    email: `${bot}-internal-bot@kilocode.internal`,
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

export const KWF_FACTORY_CONTROL_ACCOUNT_ID =
  ensurableInternalBotAccount('kwf-factory-control').userId;

export type KwfBotPolicyEntry = {
  readonly workload: string;
  readonly account: string;
  readonly org: string;
  readonly scopes: readonly string[];
  readonly lifetimeSeconds: number;
};

const kwfAccount = (slug: (typeof KWF_INTERNAL_BOT_SLUGS)[number]) =>
  ensurableInternalBotAccount(slug).userId;

/**
 * Least-privilege per-workload KWF bot policies: each GCP workload mints directly from STS->UTS
 * only for the bot account(s) and scope(s) it consumes.
 */
export const KWF_BOT_POLICIES: readonly KwfBotPolicyEntry[] = [
  {
    workload: 'kwf-drain',
    account: kwfAccount('kwf-factory-control'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  },
  {
    workload: 'kwf-drain-webhook',
    account: kwfAccount('kwf-factory-control'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_API_UTS_SCOPES.codeReviewsDispatch],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  },
  {
    workload: 'kwf-dashboard',
    account: kwfAccount('kwf-factory-control'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_API_UTS_SCOPES.usageAnalyticsSelfRead],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  },
  ...KWF_INTERNAL_BOT_SLUGS.filter(slug => slug !== 'kwf-factory-control').map(slug => ({
    workload: 'kwf-dashboard',
    account: kwfAccount(slug),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_API_UTS_SCOPES.usageAnalyticsSelfRead],
    lifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  })),
  ...(
    [
      'kwf-factory-control',
      'kwf-factory-work-items',
      'kwf-experiment-a',
      'kwf-experiment-b',
    ] as const
  ).map(slug => ({
    workload: 'kwf-drain-work',
    account: kwfAccount(slug),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  })),
  {
    workload: 'kwf-planner-task',
    account: kwfAccount('kwf-endless-e2e'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  },
  ...(['kwf-janitor', 'kwf-janitor-sentry', 'kwf-janitor-parity'] as const).map(workload => ({
    workload,
    account: kwfAccount('kwf-other-janitors'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  })),
  {
    workload: 'kwf-janitor-exploit',
    account: kwfAccount('kwf-security-janitors'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  },
  ...(['kwf-review', 'kwf-review-work'] as const).map(workload => ({
    workload,
    account: kwfAccount('kwf-igor-review'),
    org: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
    lifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  })),
];

const kwfInferenceByWorkload = new Map<string, string[]>();
for (const policy of KWF_BOT_POLICIES) {
  if (!policy.scopes.includes(KILO_GATEWAY_INFERENCE_SCOPE)) continue;
  const subjects = kwfInferenceByWorkload.get(policy.workload) ?? [];
  subjects.push(policy.account);
  kwfInferenceByWorkload.set(policy.workload, subjects);
}

export const KWF_INFERENCE_GRANTS: readonly InternalBotGrant[] = Array.from(
  kwfInferenceByWorkload,
  ([workload, subjects]) => ({
    workload,
    organizationId: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
    subjects,
    maxLifetimeSeconds: UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  })
);

export const KWF_USAGE_GRANT: InternalBotGrant = {
  workload: 'kwf-dashboard',
  organizationId: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  subjects: KWF_INTERNAL_BOT_SLUGS.map(kwfAccount),
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
};

export const KWF_DISPATCH_GRANT: InternalBotGrant = {
  workload: 'kwf-drain-webhook',
  organizationId: INTERNAL_BOT_PAYER_ORGANIZATION_ID,
  subjects: [KWF_FACTORY_CONTROL_ACCOUNT_ID],
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
};
export type InternalBotGrant = {
  readonly workload: string;
  readonly organizationId: string;
  readonly subjects: readonly string[];
  readonly maxLifetimeSeconds: number;
};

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
export const UtsBotAccountSchema = z
  .string()
  .regex(
    /^(?:bot-internal-[a-z0-9][a-z0-9-]{0,40}|bot-(?:webhook|ci)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
  );

export const BotTokenRequestSchema = z.strictObject({
  account: UtsBotAccountSchema,
  audience: UtsAudienceSchema,
  scope: UtsScopeSchema,
});
export type BotTokenRequest = z.infer<typeof BotTokenRequestSchema>;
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
 * * 400 `invalid_request`: the body is not a `BotTokenRequest`.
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
 * * 503 `temporarily_unavailable` with `Retry-After`: the STS key set, the identity store or the
 *   signer did not answer; the only refusal worth a retry.
 * * 500 `server_error`.
 */
export const BOT_TOKEN_DENIALS = [
  'unknown_account',
  'account_inactive',
  'membership_denied',
] as const;
export type BotTokenDenial = (typeof BOT_TOKEN_DENIALS)[number];
