/**
 * Central registry of all Redis keys used in apps/web.
 *
 * Keep every key string here so they are easy to audit and avoid accidental
 * collisions when adding new features.
 */

declare const redisKeyBrand: unique symbol;

export type RedisKey = string & {
  readonly [redisKeyBrand]: true;
};

const redisKey = <const Key extends string>(key: Key): Key & RedisKey => key as Key & RedisKey;

/** Legacy signup settings key; persistent values are cleaned up best-effort after an admin save. */
export const BLACKLIST_DOMAINS_SETTINGS_REDIS_KEY = redisKey('admin:blacklisted-domains:settings');
/** Legacy combined settings and domain-list keys; current signup settings reads ignore them. */
export const LEGACY_BLACKLIST_DOMAINS_REDIS_KEY = redisKey('admin:blacklisted-domains');
export const LEGACY_BLACKLIST_DOMAINS_UPDATED_AT_REDIS_KEY = redisKey(
  'admin:blacklisted-domains:updated-at'
);

export const codingPlanUsageRedisKey = (input: {
  userId: string;
  subscriptionId: string;
  planId: string;
  providerId: string;
  inventoryId: string;
}) =>
  redisKey(
    `coding-plan-usage:v1:${input.userId}:${input.subscriptionId}:${input.planId}:${input.providerId}:${input.inventoryId}`
  );

/** `digest` is a hex SHA-256 over the envelope and its KMS context; see `data-key-cache.ts`. */
export const byokDataKeyRedisKey = (digest: string) => redisKey(`byok-data-key:v1:${digest}`);

/** `digest` is a hex SHA-256 over the caller, partner and prompt cache key; see `partner-upstream-error-cache.ts`. */
export const partnerUpstreamErrorRedisKey = (digest: string) =>
  redisKey(`partner-upstream-error:v1:${digest}`);

/** `digest` is a hex SHA-256 over the model and gateway; see `free-model-upstream-error-cache.ts`. */
export const freeModelUpstreamErrorRedisKey = (digest: string) =>
  redisKey(`free-model-upstream-error:v1:${digest}`);

/** `digest` is a hex SHA-256 over the model and gateway; see `free-model-upstream-error-cache.ts`. */
export const freeModelUpstreamStrikeRedisKey = (digest: string) =>
  redisKey(`free-model-upstream-strike:v1:${digest}`);

/** Enkrypt guardrail calls started in one minute; `minute` counts minutes since the Unix epoch. */
export const enkryptCallsMinuteRedisKey = (minute: number) =>
  redisKey(`enkrypt:calls:v1:${minute}`);

/** `digest` is a hex SHA-256 over the session ID; see `auto-free-stickiness.ts`. */
export const autoFreeStickyModelRedisKey = (digest: string) =>
  redisKey(`auto-free:sticky-model:v1:${digest}`);

export const autoRoutingPreviewRedisKey = (userId: string, minute: number) =>
  redisKey(`auto-routing:preview:v1:${userId}:${minute}`);

/** Anonymized AI-adoption aggregates for an organization over one rounded date range. */
export const organizationAIAdoptionRedisKey = (input: {
  organizationId: string;
  startDate: string;
  endDate: string;
}) =>
  redisKey(
    `organization:ai-adoption:v2:${input.organizationId}:${input.startDate}:${input.endDate}`
  );

/** Single-flight lock coordinating computation of one organization's AI-adoption range. */
export const organizationAIAdoptionLockRedisKey = (input: {
  organizationId: string;
  startDate: string;
  endDate: string;
}) =>
  redisKey(
    `organization:ai-adoption-lock:v1:${input.organizationId}:${input.startDate}:${input.endDate}`
  );

export const botIdentityRedisKey = (platform: string, teamId: string, userId: string) =>
  redisKey(`identity:${platform}:${teamId}:${userId}`);

export const discordGatewayMessageRedisKey = (botUserId: string, messageId: string) =>
  redisKey(`discord:gateway-message:${botUserId}:${messageId}`);

export const gitLabOAuthCredentialsRedisKey = (credentialRef: string) =>
  redisKey(`auth-credentials:gitlab:${credentialRef}`);

export const githubUserAuthorizationPkceRedisKey = (verifierRef: string) =>
  redisKey(`auth-pkce:github-user:${verifierRef}`);

export const githubConnectionPkceRedisKey = (verifierRef: string) =>
  redisKey(`auth-pkce:github-connection:${verifierRef}`);

export const watchPrCiInboxRedisKey = (input: {
  installationId: string;
  appType: 'standard' | 'lite';
  repositoryId: string;
  headSha: string;
}) =>
  redisKey(
    `watch-pr-ci:v2:${input.installationId}:${input.appType}:${input.repositoryId}:${input.headSha.toLowerCase()}`
  );

/** Held while a run of the cron `name` is in progress; see `withCronRunLock`. */
export const cronRunLockRedisKey = (name: string) => redisKey(`cron-run-lock:v1:${name}`);

/**
 * UTC day (`YYYY-MM-DD`) on which the anonymous safety identifier backfill completed a full
 * historical scan. Expiring; see the backfill cron route.
 */
export const anonymousSafetyIdentifierFullScanDayRedisKey = (day: string) =>
  redisKey(`anonymous-safety-identifier:full-scan-day:v1:${day}`);

/** Bounded snapshot of upstream HTTP validators for stored metadata; see refresh-metadata-cache. */
export const METADATA_CACHE_VALIDATORS_REDIS_KEY = redisKey('metadata-cache:validators:v1');

/** Cooldown claim per monitored replication slot and risk state; see replication-health cron. */
export const replicationHealthSlotAlertRedisKey = (slotName: string, riskState: string) =>
  redisKey(`db-replication-health:slot-alert:v1:${slotName}:${riskState}`);

export const USAGE_BACKFILL_HEALTH_KEY = redisKey('microdollar-usage-backfill:ingest:v1');

/** Held while one Kilo Pass checkout request reconciles Stripe sessions for a user. */
export const kiloPassCheckoutLockRedisKey = (userId: string) =>
  redisKey(`kilo-pass:checkout-lock:v1:${userId}`);

/** Held while organization seat quantities for one Stripe subscription are being updated. */
export const stripeSeatUpdateLockRedisKey = (subscriptionStripeId: string) =>
  redisKey(`stripe:seat-update-lock:v1:${subscriptionStripeId}`);

/**
 * Retry state of one Auto routing usage hour that a scheduled build failed to write; `hour` is
 * its canonical ISO start. Expiring; see `buildScheduledAutoRoutingUsageHours`.
 */
export const autoRoutingUsageHourRetryRedisKey = (hour: string) =>
  redisKey(`auto-routing-usage-rollup:retry:v1:${hour}`);

/**
 * One admin's rapid repeated content view of one stored session; see
 * `recordSessionContentView` in `admin-router.ts`.
 */
export const adminSessionViewAuditRedisKey = (input: {
  adminUserId: string;
  action: 'cloud_agent_session.messages.view' | 'cloud_agent_session.api_history.view';
  sessionId: string;
}) =>
  redisKey(`admin:session-view-audit:v1:${input.adminUserId}:${input.action}:${input.sessionId}`);

/**
 * One admin's repeated Slack bot stats view of the same window; see the stats
 * route's audit coalescing.
 */
export const adminSlackBotStatsViewAuditRedisKey = (input: {
  adminUserId: string;
  days: number;
  limit: number;
}) =>
  redisKey(`admin:slack-bot-stats-view-audit:v1:${input.adminUserId}:${input.days}:${input.limit}`);

/**
 * One admin's repeated code review export of the same filter window, including
 * subsequent cursor pages; see the export audit coalescing.
 */
export const adminCodeReviewExportAuditRedisKey = (input: {
  adminUserId: string;
  startDate: string;
  endDate: string;
  userId: string | undefined;
  organizationId: string | undefined;
  ownershipType: string;
  retryAccountingMode: string;
}) =>
  redisKey(
    `admin:code-review-export-audit:v1:${input.adminUserId}:${input.ownershipType}:${input.retryAccountingMode}:${input.startDate}:${input.endDate}:${input.userId ?? ''}:${input.organizationId ?? ''}`
  );

/** Per-user fixed-window counter for self-serve profile avatar uploads. */
export const avatarUploadRateLimitRedisKey = (userId: string, bucket: number) =>
  redisKey(`user:avatar-upload:v1:${userId}:${bucket}`);

/** Fixed-window counter for one limited tRPC procedure; `digest` is a hex SHA-256 of the subject. */
export const procedureRateLimitRedisKey = (operation: string, digest: string, bucket: number) =>
  redisKey(`procedure-rate-limit:v1:${operation}:${digest}:${bucket}`);

/** One fixed-window counter; `digest` is a hex SHA-256 over the subject. See `fixed-window-rate-limit.ts`. */
export const fixedWindowRateLimitRedisKey = (name: string, digest: string, bucket: number) =>
  redisKey(`rate-limit:v1:${name}:${digest}:${bucket}`);
/** Per-user fixed-window counter for GitHub signing-key generation (AWS KMS CreateKey). */
export const githubUserSigningKeyGenerationRateLimitRedisKey = (userId: string, bucket: number) =>
  redisKey(`user:github-signing-key-generation:v1:${userId}:${bucket}`);

/** Held while one user's GitHub signing-key generation provisions and stores a KMS key. */
export const githubUserSigningKeyGenerationLockRedisKey = (userId: string) =>
  redisKey(`user:github-signing-key-generation-lock:v1:${userId}`);

/**
 * Serializes a paid benchmark start against risky custom-router edits and deletes on one router;
 * see `withRouterBenchmarkFence` in `auto-routing-custom-routers.ts`.
 */
export const autoRoutingCustomRouterBenchmarkLockRedisKey = (routerId: string) =>
  redisKey(`auto-routing:custom-router-benchmark-lock:v1:${routerId}`);

/**
 * Single-use consumption of a `turnstile_jwt` guid in one scope (`discovery` or `auth`);
 * an `auth` consumption also marks `discovery` spent. See `verify-turnstile-jwt.ts`.
 */
export const turnstileJwtConsumptionRedisKey = (guid: string, scope: 'discovery' | 'auth') =>
  redisKey(`turnstile:used:v1:${guid}:${scope}`);

/**
 * Per-caller fixed-window counter for Play Integrity decodes; `digest` is a
 * hex SHA-256 over the normalized caller address. See `native-admission.ts`.
 */
export const playIntegrityCallerDecodeRedisKey = (digest: string, bucket: number) =>
  redisKey(`play-integrity:caller-decode:v1:${digest}:${bucket}`);

/**
 * Cross-instance invalidation marker for one hashed Claude payer cache owner key;
 * see `claude-billing/payer-state-invalidation.ts`.
 */
export const claudeBillingPayerStateInvalidatedRedisKey = (digest: string) =>
  redisKey(`claude-billing:payer-state-invalidated:v1:${digest}`);

/** Cross-instance invalidation marker for every Claude payer cache entry. */
export const CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY = redisKey(
  'claude-billing:payer-state-invalidated:v1:all'
);

/** Monotonic sequence shared by every instance when publishing Claude payer invalidation markers. */
export const CLAUDE_BILLING_PAYER_STATE_INVALIDATION_SEQUENCE_REDIS_KEY = redisKey(
  'claude-billing:payer-state-invalidation:v1:sequence'
);
