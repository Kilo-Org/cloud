import {
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  TOKEN_CLOCK_SKEW_SECONDS,
  TOKEN_SIGNER_DEADLINE_MS,
  type StsEnvironment,
} from '@kilocode/sts-contracts';

/** Refresher cadence: one read of each manager folder every four minutes (design 4.4). */
export const REFRESH_INTERVAL_MS = 4 * 60 * 1000;

/** A bundle older than two refresh intervals is served marked stale, whatever its flag says. */
export const STALE_AFTER_MS = 2 * REFRESH_INTERVAL_MS;

/** A retained last-good value stops serving after this long; its name is served missing instead. */
export const RETAINED_LAST_GOOD_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * A stored manager read this young fills an empty bundle object without a new read. One minute
 * above the cadence covers an alarm that runs a little late.
 */
export const SNAPSHOT_FILL_MAX_AGE_MS = REFRESH_INTERVAL_MS + 60 * 1000;

/** Webhooks in one window merge into one refresh at the window's end (design 4.2). */
export const WEBHOOK_MERGE_WINDOW_MS = 30 * 1000;

/** A webhook whose signed timestamp is further than this from now is refused (design 4.2). */
export const WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000;

/** A webhook body above this size is refused before any signature work. */
export const WEBHOOK_MAX_BODY_BYTES = 64 * 1024;

/**
 * Bound on one RefresherDO RPC made while handling a manager webhook. A stalled refresher fails
 * the delivery with a retryable 503 instead of holding the request open indefinitely.
 */
export const WEBHOOK_REFRESHER_DEADLINE_MS = 5_000;

/** A bundle request body is `{ ifNoneMatch }`; anything above this is refused unread. */
export const BUNDLE_REQUEST_MAX_BODY_BYTES = 4 * 1024;

/**
 * A Worker isolate reloads the webhook secret from the refresher at most this often, after a
 * signature that fails or a load that failed, so a forged flood costs at most one refresher hop
 * per isolate per minute once the secret is loaded. After a failed first load, one request per
 * minute retries and the others answer 503 meanwhile.
 */
export const WEBHOOK_KEY_RELOAD_MS = 60 * 1000;

/** First retry after a failed manager read; each further failure doubles it, up to the cap. */
export const BACKOFF_BASE_MS = 15 * 1000;
export const BACKOFF_CAP_MS = REFRESH_INTERVAL_MS;

/**
 * Bound on one manager request. A fill attempt makes at most a login and one parallel pair of
 * reads, so it takes at most 2 x 8 = 16 seconds and finishes inside the secrets client's 25-second
 * first-load window.
 */
export const MANAGER_FETCH_TIMEOUT_MS = 8_000;

/**
 * STS stops waiting for a bundle object after this long and answers `unavailable`. 20 s covers a
 * fill attempt's 16 s (MANAGER_FETCH_TIMEOUT_MS) plus the object hops. The secrets client counts an
 * attempt as failed after 5 s, but the attempt keeps running while the request that started it
 * lives and readers wait inside the client's 25-second first-load window, so a fill that succeeds
 * within this deadline still lands; an `unavailable` answer to an attempt the client already
 * counted as failed changes nothing. Bundle delivery itself is not replayed.
 */
export const BUNDLE_OBJECT_DEADLINE_MS = 20_000;

/** Bound on one provider discovery or key-set fetch while verifying a workload token. */
export const PROVIDER_FETCH_TIMEOUT_MS = 5_000;

/** Fly machine tokens name their Org in the issuer: `https://oidc.fly.io/<org>`. */
export const FLY_OIDC_ISSUER_PREFIX = 'https://oidc.fly.io/';

/** GitHub Actions job tokens use one fixed issuer. */
export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';

/** Google service-account ID tokens use one fixed issuer and key set. */
export const GCP_OIDC_ISSUER = 'https://accounts.google.com';
export const GCP_OIDC_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GCP_OIDC_MAX_LIFETIME_SECONDS = 3600;

/** A policy change after a deploy refreshes this soon, so new grants arrive without waiting. */
export const POLICY_CHANGE_REFRESH_DELAY_MS = 5_000;

/**
 * A bundle object asks the refresher to confirm its alarm at most this often. One refresh
 * interval plus a minute: a push from the refresher itself (which stamps the check in
 * `BundleDO.#putBundle`/`touchBundleV2`) proves the alarm loop alive between the checks, so
 * the periodic RPC only covers a refresher that stopped pushing altogether.
 */
export const REFRESHER_CHECK_INTERVAL_MS = REFRESH_INTERVAL_MS + 60 * 1000;

/**
 * An audit row is relayed this long after the append, and an object with unsent rows relays
 * again this often; every audit-writing object (bundle, token signer, denial, refresher, lease,
 * deploy token) uses it. 30 s, not 5 s: each object sends fewer, larger queue messages, so the
 * audit relay's main consumer, one active delivery at a time, keeps up. Each message still holds
 * at most 500 events and 60 KB: `relayAudit` reads at most 20 batches of 500 rows per alarm
 * (10,000 rows, about 330 rows a second per object) and splits a batch over 60 KB into more
 * sends. A row reaches the queue within about 30 s of its append (about 90 s when that relay
 * fails), then the archive and Axiom once the consumer takes it. Must not return to 5 s while the
 * relay's `max_concurrency` is 1: roll back the relay's concurrency first
 * (services/audit-relay/README.md, "Rollback").
 */
export const RELAY_DELAY_MS = 30_000;

/** Retry delay after a failed relay. */
export const RELAY_RETRY_MS = 60 * 1000;

/** Relayed audit rows stay this long, so a lost queue message can be sent again (design 8.5). */
export const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** A Durable Object deletes rows past retention at most this often. */
export const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** A failed audit append refuses the read; the caller retries after this many seconds. */
export const AUDIT_RETRY_AFTER_SECONDS = 30;

/**
 * Bound on one DenialDO.record RPC, including minting its capability token. A stalled object
 * must not hold the background waitUntil hop open or silence later denial reporting.
 */
export const DENIAL_OBJECT_DEADLINE_MS = 5_000;

/**
 * How long an isolate waits for a denial dispatch to settle before reclaiming an abandoned hop
 * (for example after Workers cancels a waitUntil context without running its finally block).
 */
export const DENIAL_DISPATCH_LEASE_MS = DENIAL_OBJECT_DEADLINE_MS + 1_000;

/** No bundle and no manager: the caller keeps its last copy and retries after this. */
export const MANAGER_RETRY_AFTER_SECONDS = 60;

/** An interrupted cold fill can be followed by a new read within the client's first-load window. */
export const COLD_FILL_RETRY_AFTER_SECONDS = 1;

/** A provider key set or discovery document is unreachable: the caller retries after this. */
export const VERIFIER_RETRY_AFTER_SECONDS = 30;

/** A bundle object call failed (an error, a reset or the deadline): the caller retries after this. */
export const BUNDLE_OBJECT_RETRY_AFTER_SECONDS = 30;

/**
 * A bundle object call whose connection dropped outright: the isolation the platform lost is
 * reconnectable at once, so an unconditional Worker RPC read retries after this instead of 30 s.
 * The secrets client's own first backoff is also 5 s, so this hint never makes a cold isolate
 * retry sooner than its backoff already allows; repeated failures keep doubling past it.
 */
export const BUNDLE_OBJECT_NETWORK_LOSS_RETRY_AFTER_SECONDS = 5;

/** A mint request is at most 8 audience and scope pairs; anything above this is refused unread. */
export const TOKEN_REQUEST_MAX_BODY_BYTES = 4 * 1024;

/**
 * A failed mint (signer error, deadline, failed audit append): the caller retries after this. A
 * client renews at 80 % of a 5-minute token, so its current token still has 60 s left.
 */
export const TOKEN_SIGNER_RETRY_AFTER_SECONDS = 10;

/**
 * STS stops waiting for the secret-CRUD ledger's challenge lookup after this long and answers null.
 * The lookup reads two rows with no call out of the object, like a mint's signer hop.
 */
export const SECRET_CRUD_CHALLENGE_DEADLINE_MS = 5_000;

/**
 * STS stops waiting for one approval-ledger Durable Object RPC after this long; a wedged cached
 * stub rejects instead of hanging the Worker or stretching a delete gate past its budget.
 */
export const SECRET_CRUD_LEDGER_DEADLINE_MS = 5_000;

/**
 * A signer hop that takes at least this long is logged with its workload, shard, elapsed and
 * outcome. The signer's p99.9 was 442 ms over 2026-11-30 to 2026-12-04, so 1 s sits above ordinary
 * calls and the record holds only the rare slow one.
 */
export const TOKEN_SIGNER_SLOW_MS = 1_000;

/** A mint whose lifetime, capped at the attestation's `exp`, is below this is refused. */
export const MIN_TOKEN_LIFETIME_SECONDS = 60;

/** A manager-login signing key signs for 30 days before rotating to `next`. */
export const MANAGER_KEY_CURRENT_MS = 30 * 24 * 60 * 60 * 1000;

/** The next manager-login key is published 7 days ahead of activation. */
export const MANAGER_KEY_PUBLISH_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

/** A retired manager-login key stays published for 7 minutes past retirement. */
export const MANAGER_KEY_RETIRED_GRACE_MS = 7 * 60 * 1000;

/** A token-signing key signs for 30 days (design 5.7). */
export const TOKEN_KEY_CURRENT_MS = 30 * 24 * 60 * 60 * 1000;

/** The next key is published this long before it signs, so every verifier holds it first. */
export const TOKEN_KEY_PUBLISH_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A retired key stays published this long after the last token it signed expires: the verifier
 * clock skew, past which no legitimate token verifies under it.
 */
export const TOKEN_KEY_RETIRED_GRACE_MS = TOKEN_CLOCK_SKEW_SECONDS * 1000;

/**
 * The token key set is at most this old when STS serves it, counted from the shard reads that
 * built it: the key-set object's document and each isolate's copy of it both expire this long after
 * those reads, so the two layers never add up. The response itself is no-store.
 */
export const TOKEN_JWKS_CACHE_MS = 5 * 60 * 1000;

/**
 * The key-set object reuses its last signed JWKS snapshot this long. 60 s leaves at least 220 s
 * of the snapshot JWS's 280 s lifetime valid, and `TokenKeySetDO.invalidate` clears the object's
 * copy synchronously on ring rotation while `revokedTokenKids` keys the cache for emergency kid
 * removal.
 */
export const JWKS_SNAPSHOT_CACHE_MS = 60_000;

/**
 * Each HTTP isolate reuses a signed JWKS snapshot at most this long before consulting the
 * key-set object again. Keeping this at 5 s preserves the pre-existing mixed-rollout revocation
 * bound even when an isolate still carries an older `TOKEN_SIGNING_KIDS_REVOKED` config and
 * cannot observe `TokenKeySetDO.invalidate` directly.
 */
export const JWKS_SNAPSHOT_HTTP_CACHE_MS = 5_000;

/** While reads arrive, the key-set object rebuilds its document this long before it expires. */
export const TOKEN_KEY_SET_REFRESH_AHEAD_MS = 60 * 1000;

/** After a failed background rebuild, the key-set object tries again after this long. */
export const TOKEN_KEY_SET_RETRY_MS = 5_000;

/**
 * STS stops waiting for the key-set object after this long: past the object's own bound on a
 * rebuild (`TOKEN_SIGNER_DEADLINE_MS` per shard, in parallel).
 */
export const TOKEN_KEY_SET_DEADLINE_MS = TOKEN_SIGNER_DEADLINE_MS + 1_000;

/**
 * A token signer waits this long for the key-set object to take note of a ring change before it
 * goes on; a missed note leaves the document to expire on its own (`TOKEN_JWKS_CACHE_MS`).
 */
export const TOKEN_KEY_SET_NOTIFY_DEADLINE_MS = 2_000;

/**
 * Token signer objects per environment. STS picks one at random per mint call, so the instances
 * of one workload spread over all of them, and the key set lists the keys of all of them. One
 * object has a soft limit of 1,000 requests per second
 * (https://developers.cloudflare.com/durable-objects/platform/limits/). At 200,000 caller
 * instances plus about 2,200 Vercel instances, each minting once per 4 minutes, STS makes about
 * 843 mint calls per second. The largest single workload may be the whole fleet; because the shard
 * is chosen per call, that still puts about 843 / 4 = 211 calls per second on each object, about
 * a fifth of the limit, whatever the split between workloads.
 */
export const TOKEN_SIGNER_SHARDS = 4;

/**
 * Signer identity of STS's own relay service token. Only STS objects call the signer with it, and
 * the signer lets it mint the GitHub App relay scope alone.
 */
export const STS_INTERNAL_IDENTITY = 'sts-internal';

/**
 * A token signer deletes a relayed audit row after this long. The audit queue is the record once
 * the relay sent a row; the short window keeps a busy shard's table near 211 rows/s x 1 h, about
 * 0.8 M rows, far below the 10 GB a Durable Object holds. An unrelayed row is never deleted.
 */
export const TOKEN_AUDIT_RETENTION_MS = 60 * 60 * 1000;

/** How often a token signer prunes; a prune that hits its batch bound runs again next alarm. */
export const TOKEN_AUDIT_PRUNE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The manager folder that holds token-minting credentials. Only the mint paths read it
 * directly; the refresher drops it from its `/ci` copy, and no
 * policy may name a secret in `MINTING_SECRET_NAMES`, so no bundle can carry one.
 */
export { MINTING_FOLDER_PATH as MINTING_FOLDER } from '@kilocode/sts-contracts';

/**
 * The account-owned Cloudflare API token that creates deploy tokens (`sts-minting-<environment>`,
 * created by a Super Administrator): `Account API Tokens Write` plus exactly the deploy permission
 * groups (README "Cloudflare deploy tokens").
 */
export const CLOUDFLARE_MINTING_TOKEN_SECRET = 'CLOUDFLARE_MINTING_TOKEN';

/**
 * The Kilo Maintainer App's private key, PEM-encoded, in `MINTING_FOLDER`. STS signs the App JWT
 * itself with it; no bundle carries it. It replaces the `KILOCODE_MAINTAINER_APP_KEY` bundle
 * secret one caller at a time (README "GitHub App installation tokens").
 */
export const GITHUB_APP_PRIVATE_KEY_SECRET = 'KILOCODE_MAINTAINER_APP_PRIVATE_KEY';

/**
 * The read-only KWF App's private key, PEM-encoded, in `MINTING_FOLDER`. PKCS#1 RSA PEM as
 * provisioned; the App JWT signer accepts PKCS#1 and PKCS#8. Never grantable in any bundle.
 */
export const KWF_READONLY_APP_PRIVATE_KEY_SECRET = 'KWF_READONLY_APP_PRIVATE_KEY';

/**
 * The KWF publisher App's private key, PEM-encoded, in `MINTING_FOLDER`. Never grantable in any
 * bundle; STS signs the publisher App JWT with it alone.
 */
export const KWF_PUBLISHER_APP_PRIVATE_KEY_SECRET = 'KWF_PUBLISHER_APP_PRIVATE_KEY';

/**
 * The dedicated kilocode release-committer App's private key, PEM-encoded, in `MINTING_FOLDER`.
 * Never grantable in any bundle; STS signs the release-committer App JWT for `publish.yml` alone.
 */
export const KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY_SECRET =
  'KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY';

/**
 * The dedicated `kilo-env-sync` App's private key, PEM-encoded, in `MINTING_FOLDER`. Never
 * grantable in any bundle; STS signs `kilo-env-sync` App JWTs (`actions_variables` only) with it
 * alone.
 */
export const KILO_ENV_SYNC_APP_PRIVATE_KEY_SECRET = 'KILO_ENV_SYNC_APP_PRIVATE_KEY';

/**
 * The dedicated `kilo-kwf-gh-runner` App's private key, PEM-encoded, in `MINTING_FOLDER`. Never
 * grantable in any bundle; STS signs `kilo-kwf-gh-runner` App JWTs (`actions` and
 * `organization_self_hosted_runners` only, for `kwf-webhook` on `Kilo-Org/cloud`) with it alone.
 */
export const KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY_SECRET = 'KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY';

/**
 * Passwords of the dedicated `kilo_lease_issuer` database logins for direct-mode targets, stored
 * in `MINTING_FOLDER` and never grantable in any bundle policy.
 */
export const DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET = 'DB_MIGRATION_ISSUER_APP_PASSWORD';
export const DB_MIGRATION_ISSUER_UTS_PASSWORD_SECRET = 'DB_MIGRATION_ISSUER_UTS_PASSWORD';

export const MINTING_SECRET_NAMES: readonly string[] = [
  CLOUDFLARE_MINTING_TOKEN_SECRET,
  GITHUB_APP_PRIVATE_KEY_SECRET,
  KWF_READONLY_APP_PRIVATE_KEY_SECRET,
  KWF_PUBLISHER_APP_PRIVATE_KEY_SECRET,
  KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY_SECRET,
  KILO_ENV_SYNC_APP_PRIVATE_KEY_SECRET,
  KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY_SECRET,
  DB_MIGRATION_ISSUER_APP_PASSWORD_SECRET,
  DB_MIGRATION_ISSUER_UTS_PASSWORD_SECRET,
];

/**
 * The GitHub Apps STS signs installation tokens for, by the policy's name. `clientId` is the App's
 * public client id and the JWT's `iss`; `owner` and `slug` bind the resolved installation to this
 * App, so a key for another App cannot mint.
 */
export const GITHUB_APP_INSTALLATIONS = {
  'kilo-maintainer': {
    clientId: STS_GITHUB_APP_RELAY.clientId,
    owner: STS_GITHUB_APP_RELAY.owner,
    slug: STS_GITHUB_APP_RELAY.appSlug,
    privateKeySecret: GITHUB_APP_PRIVATE_KEY_SECRET,
  },
  'kwf-readonly': {
    clientId: STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly'].clientId,
    owner: STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly'].owner,
    slug: STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-readonly'].appSlug,
    privateKeySecret: KWF_READONLY_APP_PRIVATE_KEY_SECRET,
  },
  'kwf-publisher': {
    clientId: STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher'].clientId,
    owner: STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher'].owner,
    slug: STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher'].appSlug,
    privateKeySecret: KWF_PUBLISHER_APP_PRIVATE_KEY_SECRET,
  },
  'kilo-release-committer': {
    clientId: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer'].clientId,
    owner: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer'].owner,
    slug: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer'].appSlug,
    privateKeySecret: KILOCODE_RELEASE_COMMITTER_APP_PRIVATE_KEY_SECRET,
  },
  'kilo-env-sync': {
    clientId: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync'].clientId,
    owner: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync'].owner,
    slug: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync'].appSlug,
    privateKeySecret: KILO_ENV_SYNC_APP_PRIVATE_KEY_SECRET,
  },
  'kilo-kwf-gh-runner': {
    clientId: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-kwf-gh-runner'].clientId,
    owner: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-kwf-gh-runner'].owner,
    slug: STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-kwf-gh-runner'].appSlug,
    privateKeySecret: KILO_KWF_GH_RUNNER_APP_PRIVATE_KEY_SECRET,
  },
} as const;

export type GithubAppInstallationConfig =
  (typeof GITHUB_APP_INSTALLATIONS)[keyof typeof GITHUB_APP_INSTALLATIONS];

/** Bound on one GitHub API request. */
export const GITHUB_FETCH_TIMEOUT_MS = 8_000;

/**
 * The GitHub App token object gives up on a mint that took longer than this from the moment STS
 * called it: a key read and at most two GitHub calls, 8 seconds each.
 */
export const GITHUB_APP_TOKEN_MINT_BUDGET_MS = 25_000;

/** STS stops waiting for the GitHub App token object after this long, past its own budget. */
export const GITHUB_APP_TOKEN_OBJECT_DEADLINE_MS = 30_000;

/** A failed mint: the caller retries after this many seconds. */
export const GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS = 30;

/** A GitHub App token request body is a repository and permission subset; above this it is refused. */
export const GITHUB_APP_TOKEN_REQUEST_MAX_BODY_BYTES = 4 * 1024;

/** A mint row stays this long: the hourly limit is the only reader. */
export const GITHUB_APP_TOKEN_ROW_RETENTION_MS = 60 * 60 * 1000;

/** A Cloudflare permission group a deploy grant may list, its canonical name, and the resource it applies to. */
export type CloudflareDeployGroupPin = {
  id: string;
  name: string;
  scope: 'account' | 'zone';
};

/**
 * The permission-group catalog every Cloudflare deploy pin derives from: one canonical name for
 * each id Cloudflare lists, so policies, validation and mint checks cannot drift apart.
 */
export const CLOUDFLARE_DEPLOY_PERMISSION_GROUPS = {
  workersScriptsWrite: {
    id: 'e086da7e2179491d91ee5f35b3ca210a',
    name: 'Workers Scripts Write',
    scope: 'account',
  },
  workersContainersWrite: {
    id: 'bdbcd690c763475a985e8641dddc09f7',
    name: 'Workers Containers Write',
    scope: 'account',
  },
  workersRoutesWrite: {
    id: '28f4b596e7d643029c524985477ae49a',
    name: 'Workers Routes Write',
    scope: 'zone',
  },
  workersRoutesRead: {
    id: '2072033d694d415a936eaeb94e6405b8',
    name: 'Workers Routes Read',
    scope: 'zone',
  },
  zoneRead: {
    id: 'c8fed203ed3043cba015a93ad1616f1f',
    name: 'Zone Read',
    scope: 'zone',
  },
  // Kilo-Org/cloud's deploys (README "Cloudflare deploy tokens", cloud deploy policies). Taken
  // 2026-11-27 from Cloudflare's global permission-group list as published in
  // alchemy-run/alchemy packages/cloudflare/src/ApiToken/PermissionGroups.ts, which gives the
  // three ids above exactly; setup step 3 confirms them against this account's list, and the
  // first mint deletes a token whose returned name for an id differs.
  queuesWrite: {
    id: '366f57075ffc42689627bcf8242a1b6d',
    name: 'Queues Write',
    scope: 'account',
  },
  d1Write: {
    id: '09b2857d1c31407795e75e3fed8617a1',
    name: 'D1 Write',
    scope: 'account',
  },
  workersR2StorageWrite: {
    id: 'bf7481a1826f439697cb59a20b22293e',
    name: 'Workers R2 Storage Write',
    scope: 'account',
  },
  vectorizeWrite: {
    id: '64156ba5be47441096c83c7fc17c488b',
    name: 'Vectorize Write',
    scope: 'account',
  },
  vectorizeRead: {
    id: '1799edaae5db489294430e20d9b519e0',
    name: 'Vectorize Read',
    scope: 'account',
  },
  workersAiRead: {
    id: 'a92d2450e05d4e7bb7d0a64968f83d11',
    name: 'Workers AI Read',
    scope: 'account',
  },
  workersAiWrite: {
    id: 'bacc64e0f6c34fc0883a1223f938a104',
    name: 'Workers AI Write',
    scope: 'account',
  },
  // Read-only Cloudflare groups for OpenTofu infra plan & state import (ci-infra-* policies).
  accessAppsAndPoliciesRead: {
    id: '7ea222f6d5064cfa89ea366d7c1fee89',
    name: 'Access: Apps and Policies Read',
    scope: 'account',
  },
  d1Read: {
    id: '192192df92ee43ac90f2aeeffce67e35',
    name: 'D1 Read',
    scope: 'account',
  },
  hyperdriveRead: {
    id: '4d62ccf834df44808bc9283d65c4e4e9',
    name: 'Hyperdrive Read',
    scope: 'account',
  },
  queuesRead: {
    id: '84a7755d54c646ca87cd50682a34bf7c',
    name: 'Queues Read',
    scope: 'account',
  },
  workersKvStorageRead: {
    id: '8b47d2786a534c08a1f94ee8f9f599ef',
    name: 'Workers KV Storage Read',
    scope: 'account',
  },
  workersR2StorageRead: {
    id: 'b4992e1108244f5d8bfbd5744320c2e1',
    name: 'Workers R2 Storage Read',
    scope: 'account',
  },
  // Cloudflare account/zone reads for the bouncer cloudflare-private OpenTofu plan
  // (ci-infra-bouncer-apply). Logs Write is required for all Logpush API reads.
  accessIdentityProvidersRead: {
    id: '9c35051ed89842839a637f81448d8c7c',
    name: 'Access: Identity Providers Read',
    scope: 'account',
  },
  turnstileSitesRead: {
    id: '5d78fd7895974fd0bdbbbb079482721b',
    name: 'Turnstile Sites Read',
    scope: 'account',
  },
  logsWrite: {
    id: '96163bd1b0784f62b3e44ed8c2ab1eb6',
    name: 'Logs Write',
    scope: 'account',
  },
  dnsRead: {
    id: '82e64a83756745bbbb1c9c2701bf816b',
    name: 'DNS Read',
    scope: 'zone',
  },
  zoneSettingsRead: {
    id: '517b21aee92c4d89936c976ba6e4be55',
    name: 'Zone Settings Read',
    scope: 'zone',
  },
  zoneWafRead: {
    id: 'dbc512b354774852af2b5a5f4ba3d470',
    name: 'Zone WAF Read',
    scope: 'zone',
  },
  dynamicUrlRedirectsRead: {
    id: 'd8e12db741544d1586ec1d6f5d3c7786',
    name: 'Dynamic URL Redirects Read',
    scope: 'zone',
  },
} as const satisfies Record<string, CloudflareDeployGroupPin>;

export const CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID =
  CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.workersRoutesWrite.id;

/**
 * The production zones a Cloudflare deploy grant may list, keyed by canonical zone name. Both
 * `allowedZones.production` and `namedZones` derive from this one table so a zone id cannot drift
 * between the allowlist and the named-zone checks (`kiloapps.io` Custom Domains, `kilo-sts.dev`).
 */
export const CLOUDFLARE_PRODUCTION_ZONES = {
  'kiloapps.io': '9f7103cbcadbe93a052c120f231e8507',
  'kiloapps.ai': '1417bcc629d528e478b1da6615ea3799', // cloud-agent-next's zone route; Igor, 2026-11-27
  'kiloclaw.ai': '3edc43fcb932d0f7678af035a2dc1faf',
  'kilosessions.ai': '947a49e543b03ac79e48ac4d37159165',
  'kilousercontent.com': 'c37507f74abf24160449831e998a03cc',
  'kilo-sts.dev': '9015982a6cbafaed20fc9ed84b5fdaca', // dedicated STS zone; ci-deploy-sts deploy and pinned infra plan read only
  'pinchbench.com': '8db00ed640f6e40ff82a16a44fe664e6',
} as const;

/**
 * What every Cloudflare deploy grant is checked against, by id, copied from `GET
 * /accounts/<account>/tokens/permission_groups` and the dashboard in setup step 3 (README
 * "Cloudflare deploy tokens"). The loader refuses a policy outside them, and the deploy-token
 * object refuses to mint outside them.
 * - `forbiddenGroupIds`: the groups that create or edit API tokens or manage members, roles or
 *   account settings, whose holder could make a credential that outlives the 1-hour bound.
 * - `allowedGroups`: the only groups a grant may list, each with its scope (the deploy groups:
 *   Workers Scripts Write and Containers Write on the account, Workers Routes Write and Zone Read
 *   on a zone; for Kilo-Org/cloud's deploys also Queues, D1, R2 Storage, Vectorize Write and
 *   Workers AI Read and Write on the account; for Kilo-Org/factory's also Queues, D1 and R2
 *   Storage Write).
 * - `allowedZones`: per STS environment, the only zones a grant of that environment may list.
 *   A local run lists none.
 * - `namedZones`: canonical zone names to their pinned ids, for the Custom Domain and reserved
 *   `kilo-sts.dev` checks. A missing binding fails those checks closed.
 * - `scriptsWriteGroupId`: the account-wide `Workers Scripts Write` group. A scoped mint omits
 *   this group and uses `perWorkerScriptsGroup` on the selected script tags instead.
 * - `perWorkerScriptsGroup`: Cloudflare's `Individual Workers Editor` group, whose resource is
 *   `{"com.cloudflare.api.account.<account>": {"com.cloudflare.edge.worker.script.<tag>": "*"}}`.
 *   A policy declares tags, not this group, so only the mint adds it.
 * - `reservedScriptTags`: immutable script tags owned by one dedicated `ci-deploy-*` workload
 *   each, keyed by tag. The loader refuses a grant that maps a reserved tag under any other
 *   workload or script name, and the deploy-token object refuses (and the reaper withdraws)
 * a mint that selects one outside its owner, so a policy or a direct stub call cannot deploy
 * STS, UTS, UTS-Feed, audit-relay, internal-read-proxy or cloud-agent-next from another workload's scoped token.
 * The object also refuses and withdraws any account-wide Workers Scripts Write grant
 * (`scriptsWriteGroupId` with no `scriptTags`, or with no tags selected) for every workload.
 * While `forbiddenGroupIds`, `allowedGroups` or `reservedScriptTags` is empty the deploy-token
 * object mints nothing once `CF_DEPLOY_ACCOUNT_ID` is set, so setup step 5 cannot take effect
 * before step 3.
 */
export type CloudflareDeployPins = {
  forbiddenGroupIds: readonly string[];
  allowedGroups: readonly CloudflareDeployGroupPin[];
  allowedZones: Readonly<Record<StsEnvironment, readonly string[]>>;
  namedZones: Readonly<Record<string, string>>;
  scriptsWriteGroupId: string;
  perWorkerScriptsGroup: { id: string; name: string };
  reservedScriptTags: Readonly<
    Record<string, { readonly script: string; readonly ownerWorkload: string }>
  >;
};

// Copied on 2026-11-26 from `GET /accounts/e115e769bcdd4c3d66af59d3332cb394/tokens/permission_groups`,
// `GET /user/tokens/permission_groups` and `GET /zones?name=kiloapps.io` in a Super
// Administrator's dashboard session (setup step 3).
export const CLOUDFLARE_DEPLOY_PINS: CloudflareDeployPins = {
  forbiddenGroupIds: [
    'eb56a6953c034b9d97dd838155666f06', // Account API Tokens Read
    '5bc3f8b21c554832afc660159ab75fa4', // Account API Tokens Write
    'c1fde68c7bcc44588cbb6ddbc16d6480', // Account Settings Read
    '1af1fa2adc104452b74a9a3364202f20', // Account Settings Write (members and roles)
    '0cc3a61731504c89b99ec1be78b77aa0', // API Tokens Read (user)
    '686d18d5ac6c441c867cbf6771e58a0a', // API Tokens Write (user)
    '3518d0f75557482e952c6762d3e64903', // Memberships Read (user)
    '9201bc6f42d440968aaab0c6f17ebb1d', // Memberships Write (user)
  ],
  allowedGroups: Object.values(CLOUDFLARE_DEPLOY_PERMISSION_GROUPS),
  allowedZones: {
    development: [],
    production: Object.values(CLOUDFLARE_PRODUCTION_ZONES),
  },
  namedZones: CLOUDFLARE_PRODUCTION_ZONES,
  // Proved live on 2026-12-08 (Step 08 IMP-05, `exec-github-cf-live-proof.md` section 5): the
  // `/tokens/permission_groups` ids `POST /tokens` accepts, and the nested resource shape.
  scriptsWriteGroupId: CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.workersScriptsWrite.id,
  perWorkerScriptsGroup: {
    id: '7e79ec33834341f28dd431ab73884400', // Individual Workers Editor
    name: 'Individual Workers Editor',
  },
  // The immutable production script tags of the six dedicated deploy policies
  // (`policy/ci-deploy-{sts,uts,uts-feed,audit-relay,internal-read-proxy,cloud-agent-next}.yaml`). No staging deploy policies exist.
  reservedScriptTags: {
    '1c85818c62ee49379f27b2592db9330a': { script: 'sts', ownerWorkload: 'ci-deploy-sts' },
    b9f7077af4ae4addbe235d82385fe75f: { script: 'uts', ownerWorkload: 'ci-deploy-uts' },
    '944c7e786101476f93d024c78517d17b': {
      script: 'uts-feed',
      ownerWorkload: 'ci-deploy-uts-feed',
    },
    '154c59e51d944e0bbd17e07a3eb5e334': {
      script: 'audit-relay',
      ownerWorkload: 'ci-deploy-audit-relay',
    },
    cec5847b0e364a1389272729d561a5cf: {
      script: 'internal-read-proxy',
      ownerWorkload: 'ci-deploy-internal-read-proxy',
    },
    c9d11be997b14c28934f5ba5161bfa96: {
      script: 'cloud-agent-next',
      ownerWorkload: 'ci-deploy-cloud-agent-next',
    },
  },
};

/**
 * Per environment, at most this many Cloudflare tokens STS may hold at once against the account's
 * cap of 500 account tokens: unexpired ones, ones being made, ones whose deletion is owed, and ones
 * a lost creation may have made that the sweep has not cleared. Two environments then hold at most
 * 200, so the account keeps room for every other account token.
 */
export const DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING = 100;

/** A mint refused at that share is told to wait this long before it asks again. */
export const DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS = 300;

/**
 * The deploy-token object reuses a minting credential it read this long ago, and reads it again
 * after that (a rotation reaches it within 4 minutes) or at once after Cloudflare refused it.
 */
export const MINTING_CREDENTIAL_CACHE_MS = REFRESH_INTERVAL_MS;

/** Bound on one Cloudflare API request. */
export const CLOUDFLARE_FETCH_TIMEOUT_MS = 8_000;

/** A deploy-token request body is `{}` or a token id; anything above this is refused unread. */
export const DEPLOY_TOKEN_REQUEST_MAX_BODY_BYTES = 1024;

/**
 * The deploy-token object gives up on a token whose creation took longer than this, measured from
 * when STS called the object, and checked again after the `deploy_token.minted` row is written: it
 * deletes the token and answers `unavailable`, so no token outlives a caller that stopped waiting.
 * A creation is at most a manager login, one manager read and one Cloudflare create, 8 seconds
 * each.
 */
export const DEPLOY_TOKEN_MINT_BUDGET_MS = 30_000;

/**
 * At most one server-side retry inside `DeployTokenDO.mint` when Cloudflare answers 5xx or a
 * timeout/transport error to token creation: the failed slot stays recorded as `outcomeUnknown`
 * (counted against limits and swept),

 * and the retry runs in a fresh slot only if limits and remaining mint budget reserve enough time
 * for one Cloudflare create call (assuming a warm credential cache; `#create` re-checks `deadline`
 * after `#credential.get()` and releases the slot without calling Cloudflare if an uncached
 * credential refresh exhausts the budget).
 */
export const DEPLOY_TOKEN_CREATE_MAX_RETRIES = 1;
export const DEPLOY_TOKEN_CREATE_RETRY_DELAY_MS = 500;
export const DEPLOY_TOKEN_CREATE_RETRY_MIN_BUDGET_MS = CLOUDFLARE_FETCH_TIMEOUT_MS + 2_000;

/** STS stops waiting for the deploy-token object after this long, past the object's own budget. */
export const DEPLOY_TOKEN_OBJECT_DEADLINE_MS = 35_000;

/** A failed mint or revoke call: the caller retries after this many seconds. */
export const DEPLOY_TOKEN_RETRY_AFTER_SECONDS = 30;

/** Cloudflare's `expires_on` may differ from the requested one by this much; else it is deleted. */
export const DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS = 2 * 60 * 1000;

/**
 * An owed deletion Cloudflare could not take is retried no sooner than this after its last
 * attempt, doubling per failure up to `DEPLOY_TOKEN_DELETE_RETRY_CAP_MS`, or after Cloudflare's
 * `Retry-After` when longer. Unlike an Infisical lease, an expired Cloudflare token stays in the
 * account and counts against its 500-token cap, so a deletion stays owed until it succeeds.
 */
export const DEPLOY_TOKEN_DELETE_RETRY_MS = 30_000;
export const DEPLOY_TOKEN_DELETE_RETRY_CAP_MS = 60 * 60 * 1000;

/** Owed deletions one alarm makes, least recently tried first; the next alarm takes the rest. */
export const DEPLOY_TOKEN_DELETES_PER_ALARM = 5;

/**
 * The sweep lists the account's tokens and deletes expired ones that STS named for this
 * environment but holds no row for (a creation whose answer was lost). It runs daily and once more
 * after each creation whose outcome STS does not know, at most this many list pages per alarm.
 */
export const DEPLOY_TOKEN_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEPLOY_TOKEN_SWEEP_PAGES_PER_ALARM = 2;
export const DEPLOY_TOKEN_SWEEP_PAGE_SIZE = 50;

/**
 * The window check runs once a handed-over token's live window closed (its deletion or expiry,
 * plus Cloudflare's clock tolerance). It lists the account's Worker scripts (one call: Cloudflare's
 * list has no pages) and writes `deploy_token.unexpected_script` for each script changed in the
 * window that none of the live tokens' `intendedScripts` names, at most this many rows per check
 * (each row carries the total).
 */
export const DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK = 20;

/**
 * The window check also lists the Workers routes of each zone the checked tokens could write
 * (`GET /zones/<zone>/workers/routes`, no pages), at most `DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK`
 * zones per check; windows with further zones wait for the next alarm. A zone that lists more than
 * `DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX` routes fails the check. It writes
 * `deploy_token.unexpected_route` for each route added or changed since the previous list of its
 * zone that points at a script no checked token intended, at most
 * `DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK` rows per check (each row carries the total).
 */
export const DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK = 8;
export const DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX = 1000;
export const DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK = 20;

/**
 * A failed window check is tried again after this long, doubling per failure. After
 * `DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS` failures the window gets a `deploy_token.script_check_failed`
 * row and is no longer held: its row may be pruned.
 */
export const DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS = 15 * 60 * 1000;
export const DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS = 3;

/**
 * After Cloudflare refused the minting credential (401 or 403), the alarm makes no Cloudflare call
 * and reads no credential for this long, doubling per refusal up to the cap; a call Cloudflare
 * accepts ends the hold. A mint or a revoke a caller asks for still reads the credential again.
 */
export const DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS = RELAY_RETRY_MS;
export const DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_CAP_MS = 60 * 60 * 1000;

/** A deploy-token row stays this long after its token was deleted, for revoke answers and limits. */
export const DEPLOY_TOKEN_ROW_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Row-expiry pruning coalesces onto this cadence, so a wave of same-age rows fires one alarm. */
export const DEPLOY_TOKEN_PRUNE_INTERVAL_MS = 15 * 60 * 1000;

/** While an active deploy token exists, the alarm re-checks revocation at most this long apart. */
export const DEPLOY_TOKEN_REVOKE_CHECK_MS = 60 * 1000;

/** Request body limit for DB migration lease issue/revoke endpoints. */
export const DB_MIGRATION_LEASE_REQUEST_MAX_BODY_BYTES = 1024;

/** One Postgres connect or statement step gives up after this long. */
export const DB_MIGRATION_LEASE_STEP_TIMEOUT_MS = 8_000;

/**
 * The DB migration lease object gives up on an issuance that took longer than this from when STS
 * called it: a minting secret read (at most 8 s) and one Postgres create call (at most 8 s).
 */
export const DB_MIGRATION_LEASE_ISSUE_BUDGET_MS = 20_000;

/** STS stops waiting for the DB migration lease object after this long, past its own budget. */
export const DB_MIGRATION_LEASE_OBJECT_DEADLINE_MS = 25_000;

/** Retry-After seconds returned on transient DB migration lease failures. */
export const DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS = 30;

/** Base retry delay for an owed role drop; doubles per failure up to the cap. */
export const DB_MIGRATION_LEASE_DROP_RETRY_MS = 30_000;
export const DB_MIGRATION_LEASE_DROP_RETRY_CAP_MS = 60 * 60 * 1000;

/** How long past expiry the alarm retries an owed drop before marking the lease `unconfirmed`. */
export const DB_MIGRATION_LEASE_DROP_CLEANUP_MS = 24 * 60 * 60 * 1000;

/** Maximum owed drops attempted per alarm invocation. */
export const DB_MIGRATION_LEASE_DROPS_PER_ALARM = 5;

/** How often the DB migration lease object rechecks active leases against the compiled policy. */
export const DB_MIGRATION_LEASE_REVOKE_CHECK_MS = 60_000;

/** How long ended DB migration lease rows stay in DO SQLite for revoke idempotency and limits. */
export const DB_MIGRATION_LEASE_ROW_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Failed DB migration lease attempts allowed per GitHub run attempt within an hour. */
export const DB_MIGRATION_LEASE_MAX_FAILURES_PER_RUN = 5;

/** Failed DB migration lease attempts allowed per workload within an hour. */
export const DB_MIGRATION_LEASE_MAX_FAILURES_PER_HOUR = 30;

/**
 * Denial windows one alarm writes, each an audit append and a queue send. A flood of varied
 * denials can close thousands in one minute; the rest stay in SQLite and the alarm keeps coming
 * back a second later (`DenialDO`), so one slow append cannot run the alarm past its budget.
 */
export const DENIAL_FLUSH_PER_ALARM = 500;
