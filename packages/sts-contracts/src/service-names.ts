import { z } from 'zod';

/**
 * Canonical audience/scope spellings and UTS verification wire names shared by the STS and UTS
 * contract packages. Leaf: imports only zod, so uts-contracts consumes it via the `service-names`
 * subpath without pulling the rest of the sts-contracts barrel into its program. Registration,
 * grants and receiver checks stay with their owners.
 */
export const UTS_SERVICE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
/** Audience of the runtime-credential-proxy handle JWT shared by UTS and Worker callers. */
export const RUNTIME_CREDENTIAL_PROXY_AUDIENCE = 'cloud-agent-next:runtime-credential-proxy';
/** Audience of the AI Attribution Worker, shared by STS, UTS contracts and BFF guards. */
export const AI_ATTRIBUTION_AUDIENCE = 'ai-attribution';
export const UTS_SCOPE_PATTERN = /^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9_.-]{0,62}$/;

/** RFC 9964 public key. ML-DSA-87 has a 2592-byte public key (3456 base64url characters). */
export const MlDsa87PublicJwkSchema = z.strictObject({
  kty: z.literal('AKP'),
  alg: z.literal('ML-DSA-87'),
  pub: z.string().regex(/^[A-Za-z0-9_-]{3456}$/),
  kid: z.string().min(1),
  use: z.literal('sig'),
});

/** Design 5.7: UTS signs in 16 signer objects, each with its own keys. */
export const UTS_SIGNER_COUNT = 16;

/** The `kid` prefix of every token signing key. */
export const UTS_TOKEN_KID_PREFIX = 'uts-token-';
/** Shape of a UTS token `kid`: `uts-token-<signer, two digits>-<thumbprint>`. */
export const UTS_TOKEN_KID_PATTERN = /^uts-token-(\d{2})-[A-Za-z0-9_-]{43}$/;

/**
 * The signer a token `kid` names (`uts-token-<signer, two digits>-<thumbprint>`), or null when the
 * value is not a UTS token `kid` or names a signer outside the key set.
 */
export function signerOfTokenKid(kid: string): number | null {
  const match = UTS_TOKEN_KID_PATTERN.exec(kid);
  if (match === null) return null;
  const signer = Number(match[1]);
  return signer < UTS_SIGNER_COUNT ? signer : null;
}

/** The `kid` prefix of every revocation-feed key in the UTS key set. */
export const UTS_FEED_KID_PREFIX = 'uts-feed-';

/**
 * Response header with the seconds since the oldest keys in the key set were read from their
 * signer object. `Age` counts from the newest read, which says when the set last got fresh keys,
 * and drives the 5-minute lifetime; this header drives only the verifier's 24-hour last-good limit,
 * so one failing signer neither expires every response nor keeps any key past 24 hours after its
 * last good read (design 5.7, 7, decision Q55).
 */
export const UTS_JWKS_OLDEST_AGE_HEADER = 'Kilo-Key-Set-Oldest-Age';

/**
 * Response header with the absolute time (integer epoch seconds) the oldest keys in the key set
 * were read from their signer object. Unlike the relative oldest age, it does not grow younger
 * while an HTTP cache holds the response, so a verifier can bound a removed key's last-good
 * hold to its true read time plus 24 hours even through a caching proxy.
 */
export const UTS_JWKS_OLDEST_READ_AT_HEADER = 'Kilo-Key-Set-Oldest-Read-At';

/**
 * Response header naming the signer objects whose keys in this key set are not this read's answer:
 * comma-separated signer indices, omitted when every signer answered. A verifier treats a `kid` of
 * one as unavailable (503) rather than unknown (401), so a transient signer failure never retires a
 * grant whose token key simply could not be read (design 5.7).
 */
export const UTS_JWKS_INCOMPLETE_SIGNERS_HEADER = 'Kilo-Key-Set-Incomplete-Signers';

/**
 * Parses the signer indices a `Kilo-Key-Set-Incomplete-Signers` header names: sorted, unique and
 * `null` when the header is absent. A value that is not comma-separated signer indices fails, so a
 * malformed answer never replaces a good held key set.
 */
export function parseIncompleteSignersHeader(headers: Headers): number[] | null {
  const value = headers.get(UTS_JWKS_INCOMPLETE_SIGNERS_HEADER);
  if (value === null) return null;
  const parts = value.split(',').map(part => part.trim());
  if (parts.some(part => !/^[0-9]{1,2}$/.test(part) || Number(part) >= UTS_SIGNER_COUNT)) {
    throw new Error('key set answered a malformed incomplete-signers header');
  }
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

/** JWS `typ` of a signed revocation-feed head. */
export const FEED_HEAD_TYPE = 'kilo-feed-head+jwt';

/**
 * The fixed number of shards the whole revocation list is also served as: each entry belongs to
 * one shard, a signed head names every shard's hash beside the whole list's, and a verifier that
 * understands shards fetches only the shards that changed.
 */
export const FEED_SHARD_COUNT = 16;

/** The most list text one combined `head({ list: true })` answer carries inline. */
export const FEED_INLINE_LIST_MAX_BYTES = 512 * 1024;

/** The clock skew allowance for a revocation-feed head issued slightly in the future. */
export const FEED_MAX_FUTURE_MS = 5_000;

/**
 * The org bot key lookup (design 5.3, 7): a `kilo_bot_` credential belongs to an organization
 * instead of a person, so its record carries the organization and no subject. The verifier parses
 * the format offline, asks UTS by the SHA-256 of the whole value, then applies the revocation feed
 * and the same audience/scope/organization rules as a PAT.
 */
export const BotKeyRecordSchema = z.strictObject({
  botKeyId: z.string().min(1),
  org: z.string().min(1),
  botUserId: z.string().min(1).nullable().optional(),
  audience: z.string().regex(UTS_SERVICE_NAME_PATTERN),
  scope: z.string().regex(UTS_SCOPE_PATTERN),
  /** Unix seconds: the earlier of the key's expiry and a flagged key's cutoff. */
  validUntil: z.number().int().nonnegative(),
});
export type BotKeyRecord = z.infer<typeof BotKeyRecordSchema>;

/**
 * What UTS holds for a live PAT (`expiresAt` in seconds). `scopes` and `ssoOrg` are optional so
 * deployed readers accept both legacy single-scope answers and expanded multi-scope / SSO-proven
 * answers during expand-and-contract rollouts.
 */
export const PatRecordSchema = z
  .strictObject({
    patId: z.string().min(1),
    subject: z.string().min(1),
    audience: z.string().regex(UTS_SERVICE_NAME_PATTERN),
    scope: z.string().regex(UTS_SCOPE_PATTERN),
    scopes: z.array(z.string().regex(UTS_SCOPE_PATTERN)).min(1).optional(),
    org: z.string().min(1).nullable(),
    ssoOrg: z.string().min(1).nullable().optional(),
    expiresAt: z.number().int().nonnegative(),
  })
  .refine(
    record =>
      record.scope.startsWith(`${record.audience}:`) &&
      (record.scopes === undefined || record.scopes.includes(record.scope)),
    { message: 'PAT scope must match audience and be included in scopes when scopes is present' }
  );
export type PatRecord = z.infer<typeof PatRecordSchema>;

/** Effective scopes carried by a PAT record, returning a fresh copy so callers cannot mutate cached entries. */
export function patRecordScopes(record: {
  readonly scope: string;
  readonly scopes?: readonly string[];
}): readonly string[] {
  return record.scopes === undefined ? [record.scope] : [...record.scopes];
}

/** The two lookup failures that carry a retry wait. */
const RateLimitedLookupSchema = z.strictObject({
  status: z.literal('rate_limited'),
  retryAfterSeconds: z.number().int().positive(),
});
const UnavailableLookupSchema = z.strictObject({
  status: z.literal('unavailable'),
  retryAfterSeconds: z.number().int().positive(),
});

/** The canonical UTS wire answer to a PAT lookup by full hash. */
export const PatLookupResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('found'), record: PatRecordSchema }),
  z.strictObject({ status: z.literal('not_found') }),
  RateLimitedLookupSchema,
  UnavailableLookupSchema,
]);
export type PatLookupResult = z.infer<typeof PatLookupResultSchema>;

/** The canonical UTS wire answer to an org bot-key lookup by full hash. */
export const BotKeyLookupResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('found'), record: BotKeyRecordSchema }),
  z.strictObject({ status: z.literal('not_found') }),
  RateLimitedLookupSchema,
  UnavailableLookupSchema,
]);
export type BotKeyLookupResult = z.infer<typeof BotKeyLookupResultSchema>;

/** The two ages of a UTS key set in whole seconds, with `newest <= oldest`. */
export const KeySetAgesSchema = z
  .strictObject({
    newest: z.number().int().nonnegative(),
    oldest: z.number().int().nonnegative(),
  })
  .refine(ages => ages.newest <= ages.oldest, 'newest age above oldest age');
export type KeySetAges = z.infer<typeof KeySetAgesSchema>;

/** The canonical key-set source port shared by `@kilocode/verify` and `@kilocode/uts-contracts`. */
export type JwksSource = (signal: AbortSignal) => Promise<{
  body: unknown;
  age: number | null;
  oldestAge: number | null;
  oldestReadAtSeconds?: number | null;
  incompleteSigners?: readonly number[] | null;
}>;

/** One revocation-feed head answer: the compact JWS alone, or with the changed list beside it. */
export type RevocationFeedHeadAnswer = string | { head: string; list?: Uint8Array<ArrayBuffer> };

/** The canonical revocation feed source port shared by verify and UTS. */
export type RevocationFeedSource = {
  head(signal: AbortSignal, heldListHash?: string): Promise<RevocationFeedHeadAnswer>;
  list(listHash: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  lists(
    listHashes: readonly string[],
    signal: AbortSignal
  ): Promise<readonly Uint8Array<ArrayBuffer>[]>;
};

/** The canonical UTS bootstrap answer port shared by verify and UTS. */
export type UtsBootstrapAnswer = {
  jwks: unknown;
  keyAges: KeySetAges;
  head: string;
  list: Uint8Array<ArrayBuffer>;
  incompleteSigners?: readonly number[] | null;
};

/** The canonical UTS bootstrap source port shared by verify and UTS. */
export type UtsBootstrapSource = (signal: AbortSignal) => Promise<UtsBootstrapAnswer>;

export function stsScope<A extends string, S extends string>(
  audience: A,
  name: S
): { readonly audience: A; readonly scope: `${A}:${S}` } {
  return { audience, scope: `${audience}:${name}` };
}

export const STS_UTS_AUTHORITY_SYNC = stsScope('uts', 'authority.sync');
export const STS_UTS_SUBJECTS_REVOKE = stsScope('uts', 'subjects.revoke');
export const STS_UTS_BROWSER_SESSIONS_END = stsScope('uts', 'browser-sessions.end');
export const STS_UTS_DEVICE_SESSIONS_END = stsScope('uts', 'device-sessions.end');
export const STS_UTS_API_CREDENTIALS_REVOKE = stsScope('uts', 'api-credentials.revoke');
export const STS_UTS_TOKEN_EXCHANGE = stsScope('uts', 'token-exchange');
export const STS_UTS_DELEGATION_RENEW = stsScope('uts', 'delegation-renew');
export const STS_UTS_BOT_TOKEN_MINT = stsScope('uts', 'bot-token.mint');
export const STS_UTS_CI_BOT_ACCOUNT_PROVISION = stsScope('uts', 'ci-bot-account.provision');
export const STS_UTS_WORKFLOW_TOKEN_MINT = stsScope('uts', 'workflow-token.mint');
export const STS_UTS_WORKFLOW_GRANT_VERIFY = stsScope('uts', 'workflow-grant.verify');
export const STS_UTS_FACTORY_WORKFLOW_MANAGE = stsScope('uts', 'workflow-grant.factory-manage');
export const STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE = stsScope(
  'uts',
  'workflow-grant.migrate-git-forge'
);
export const STS_UTS_KEYS_REVOKE_KID = stsScope('uts', 'keys.revoke-kid');
export const STS_UTS_RECOVERY_CLEAR = stsScope('uts', 'recovery.clear');
export const STS_UTS_WORK_GRANT_REVOKE = stsScope('uts', 'work-grant.revoke');
export const STS_UTS_WORK_GRANT_DERIVE = stsScope('uts', 'work-grant.derive');
export const STS_UTS_WORK_GRANT_RUNTIME = stsScope('uts', 'work-grant.runtime');
export const STS_UTS_DISCORD_STREAM_REGISTER = stsScope('uts', 'discord-stream.register');
export const STS_UTS_DISCORD_STREAM_ISSUE = stsScope('uts', 'discord-stream.issue');
export const STS_UTS_DISCORD_STREAM_REDEEM = stsScope('uts', 'discord-stream.redeem');
export const STS_UTS_ACCOUNTS_IMPORT = stsScope('uts', 'accounts.import');
export const STS_UTS_ACCOUNTS_READ = stsScope('uts', 'accounts.read');
export const STS_UTS_GRANTS_LIVE_READ = stsScope('uts', 'grants.live.read');
export const STS_UTS_SANDBOX_GRANT_ISSUE = stsScope('uts', 'sandbox-grant.issue');
export const STS_UTS_SANDBOX_TOKEN_MINT = stsScope('uts', 'sandbox-token.mint');
export const STS_UTS_RUNTIME_HANDLE_ISSUE = stsScope('uts', 'runtime-handle.issue');
export const STS_UTS_RUNTIME_HANDLE_VERIFY = stsScope('uts', 'runtime-handle.verify');
export const STS_UTS_PREVIEW_SESSION_ISSUE = stsScope('uts', 'preview-session.issue');
export const STS_UTS_PREVIEW_SESSION_VERIFY = stsScope('uts', 'preview-session.verify');
export const STS_UTS_PAT_LOOKUP = stsScope('uts', 'pats.lookup');
export const STS_UTS_BOT_KEY_LOOKUP = stsScope('uts', 'bot-keys.lookup');
export const STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT = stsScope(
  'uts',
  'selected-organization-grants.current'
);
export const STS_UTS_SIGNUP_JA4_WRITE = stsScope('uts', 'signup-ja4.write');
export const STS_UTS_TICKETS_REDEEM = stsScope('uts', 'tickets.redeem');

export const WEB_CANARY_TOKEN = stsScope('web', 'sts.canary');
export const USAGE_INGEST_CANARY_TOKEN = stsScope('usage-ingest', 'sts.canary');

export const STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE = stsScope(
  'web',
  'security-analysis.principal.resolve'
);
export const STS_WEB_WORK_GRANT_LINK_VALIDATE = stsScope('web', 'work-grant-link.validate');
export const STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE = stsScope(
  'web',
  'cloud-agent-automation.authorize'
);
export const STS_WEB_BOT_LINK_VALIDATE = stsScope('web', 'bot-link.validate');
export const STS_WEB_UTS_SIGN_IN_RESOLVE = stsScope('web', 'uts-sign-in.resolve');
export const STS_WEB_UTS_SIGN_IN_CREATE = stsScope('web', 'uts-sign-in.create');
export const STS_WEB_UTS_SIGN_IN_LINK = stsScope('web', 'uts-sign-in.link');
export const STS_WEB_UTS_SSO_RESOLVE = stsScope('web', 'uts-sso.resolve');
export const STS_WEB_UTS_ORGS_LIST = stsScope('web', 'uts-orgs.list');

/** The web app dispatches a user data export; the user assertion is verified separately. */
export const STS_USER_DATA_EXPORT_DISPATCH = stsScope('user-data-export', 'internal.dispatch');

/** The web app requests a download URL for a user data export. */
export const STS_USER_DATA_EXPORT_DOWNLOAD = stsScope('user-data-export', 'internal.download');
export const STS_UTS_FEED_REVOCATION_READ = stsScope('uts-feed', 'revocation.read');
/** FeedReader.widgetRevocations; workload grants are separate from registration. */
export const STS_UTS_FEED_WIDGET_READ = stsScope('uts-feed', 'widget-revocations.read');

export const STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ = stsScope(
  'git-token-service',
  'rpc.tokens.read'
);
export const STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT = stsScope(
  'git-token-service',
  'rpc.cloud-agent'
);
export const STS_SESSION_INGEST_RPC_CLOUD_AGENT = stsScope('session-ingest', 'rpc.cloud-agent');
export const STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION = stsScope(
  'webhook-agent-ingest',
  'runtime-admission.authorize'
);
export const STS_KILO_CHAT_SANDBOX_DESTROY = stsScope('kilo-chat', 'sandbox.destroy');

export const STS_GITHUB_EGRESS_REST_AUDIENCE = 'github-egress-rest' as const;
export const STS_GITHUB_EGRESS_GIT_AUDIENCE = 'github-egress-git' as const;
export const STS_GITHUB_EGRESS_REST_SCOPES = [
  'git-token-service',
  'cloud-agent-next',
  'web',
  'cloudflare-security-sync',
  'security-auto-analysis',
].map(caller => stsScope(STS_GITHUB_EGRESS_REST_AUDIENCE, caller));
export const STS_GITHUB_EGRESS_GIT_SCOPES = [
  'git-token-service',
  'web',
  'cloudflare-security-sync',
  'security-auto-analysis',
].map(caller => stsScope(STS_GITHUB_EGRESS_GIT_AUDIENCE, caller));

export const INTERNAL_READ_PROXY_AUDIENCE = 'internal-read-proxy' as const;
export const STS_INTERNAL_READ_PROXY_TOKENS_MANAGE = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'tokens.manage'
);
export const STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'subjects.revoke'
);
export const STS_INTERNAL_READ_PROXY_SENTRY_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'sentry.read'
);
export const STS_INTERNAL_READ_PROXY_AXIOM_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'axiom.read'
);
export const STS_INTERNAL_READ_PROXY_DB_EXPLAIN = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'db.explain'
);
export const STS_INTERNAL_READ_PROXY_BILLING_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'billing.read'
);
export const STS_INTERNAL_READ_PROXY_POSTHOG_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'posthog.read'
);
export const STS_INTERNAL_READ_PROXY_PYLON_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'pylon.read'
);
export const STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'perf-profile.read'
);

export const STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ = stsScope(
  'web',
  'internal-read-proxy.eligibility.read'
);
export const INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE = stsScope(
  INTERNAL_READ_PROXY_AUDIENCE,
  'staff.manage'
).scope;

export const STS_SECRET_CRUD = stsScope('sts', 'secret-crud');
export const STS_SECRET_CRUD_APPROVE = stsScope('sts', 'secret-crud.approve');
export const SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH = 32;
export const SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH = 128;
export const SECRET_CRUD_APPROVAL_ACTIONS = ['secret_crud_approve', 'secret_crud_reject'] as const;
export const SECRET_CRUD_DECISIONS = ['approve', 'reject'] as const;
