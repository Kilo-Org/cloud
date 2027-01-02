import {
  GITHUB_APP_JWT_LIFETIME_SECONDS,
  GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS,
  GITHUB_APP_TOKEN_MAX_TTL_SECONDS,
  GITHUB_APP_TOKEN_MAX_REPOSITORIES,
  GithubAppPermissionMapSchema,
  GithubAppTokenPermissionMetadataSchema,
  GithubRepositoryNameSchema,
  SERVICE_TOKEN_RENEW_FRACTION,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
  TOKEN_SIGNER_DEADLINE_MS,
  StsEnvironmentSchema,
  type GithubAppTokenLimitedReason,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, gt, isNotNull, isNull, lt } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.github-app-token/migrations';
import {
  githubAppTokenMintFailedEvent,
  githubAppTokenMintedEvent,
  type GithubAppTokenAuditCaller,
} from '../audit/events';
import { AuditLog, AlarmTracker } from '../audit/log';
import {
  GITHUB_APP_INSTALLATIONS,
  GITHUB_APP_TOKEN_MINT_BUDGET_MS,
  GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
  GITHUB_APP_TOKEN_ROW_RETENTION_MS,
  RELAY_DELAY_MS,
  STS_INTERNAL_IDENTITY,
  type GithubAppInstallationConfig,
} from '../constants';
import { createEncryptionKey, openJson, sealJson, type SealedPayload } from '../crypto/aes';
import * as schema from '../db/github-app-token-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { importAppPrivateKey, pkcs8Der, signAppJwt } from '../github/app-jwt';
import {
  GITHUB_API_BASE,
  GithubAppTokens,
  type GithubAppTokenFailureCause,
  type GithubInstallationToken,
  type GithubTokenRevocation,
} from '../github/app-tokens';
import {
  isGithubAppTokenGrantCovered,
  prepareGithubAppTokenGrants,
  selectGithubAppTokenGrant,
  type PreparedGithubAppTokenGrants,
} from '../github-app-tokens/grants';
import { InfisicalClient } from '../infisical/client';
import { MintingSecretCache } from '../infisical/minting-secret-cache';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { policyIndex } from '../policy';
import { runWithRpcTraceContext, type RpcTraceContext } from '../trace';
import { mintPolicyIdentityDigest, policyIdentityDigest, type PolicyIndex } from '../policy/load';
import {
  GithubAppTokenGrantSchema,
  githubAppTokenGrants,
  githubAppTokenProblems,
  type GithubAppInstallationName,
  type GithubAppTokenGrant,
  type Policy,
} from '../policy/schema';
import { callWithDeadline } from '../rpc';
import {
  consumeGithubOidcJti,
  ensureSchemaVersion,
  AlarmRuns,
  GithubAppTokenCallerSchema,
  errorName,
  retryAfterSeconds,
  runKey,
} from './common';
import { doCapabilityRefused, mintDoCapability } from './capability-auth';
import { getTokenSignerStub, pickTokenSignerShard, tokenSignerObjectName } from './stubs';

type GithubAppTokenDatabase = DrizzleSqliteDODatabase<typeof schema>;

const HOUR_MS = 60 * 60 * 1000;

/** What STS asks the GitHub App token object for, after its policy check allowed the grant. */
export type GithubAppTokenMintRequest = {
  environment: string;
  policyIdentityDigest?: string;
  caller: GithubAppTokenAuditCaller;
  /** The policy's grant, as loaded. */
  grant: GithubAppTokenGrant;
  /** The caller's subset of the grant, already checked and narrowed by STS. */
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
  /** Single-use OIDC `jti` from a verified GitHub token, when present. */
  attestationJti?: string;
  /** Verified OIDC token `exp` (epoch seconds), used to bound the replay tombstone lifetime. */
  attestationExp?: number;
  /** When STS called this object (epoch milliseconds): the mint budget runs from here. */
  requestedAt: number;
};

const GithubAppTokenMintRequestSchema = z.strictObject({
  environment: StsEnvironmentSchema,
  policyIdentityDigest: z.string().length(43).optional(),
  caller: GithubAppTokenCallerSchema,
  grant: GithubAppTokenGrantSchema,
  repositories: z.array(GithubRepositoryNameSchema).min(1).max(GITHUB_APP_TOKEN_MAX_REPOSITORIES),
  permissions: GithubAppPermissionMapSchema,
  attestationJti: z.string().min(1).max(256).optional(),
  attestationExp: z.number().positive().optional(),
  requestedAt: z.number().int().positive(),
});

export type GithubAppTokenMintResult =
  | { status: 'minted'; token: string; expiresAt: number }
  | { status: 'limited'; reason: GithubAppTokenLimitedReason; retryAfterSeconds: number }
  /**
   * The caller's request is not inside the policy's grant (a stub call can skip STS's check),
   * the installation does not cover a repository or permission the policy names, or a GitHub OIDC
   * `jti` was replayed.
   */
  | {
      status: 'denied';
      reason: 'request_exceeds_grant' | 'grant_not_allowed' | 'identity_rejected';
    }
  /** STS's App setup is incomplete: no key, a key for another App, or no installation. */
  | { status: 'refused'; reason: 'not_configured' }
  | { status: 'unavailable'; retryAfterSeconds: number };

/** KV prefix of the persisted (non-secret) installation record, one key per installation name. */
const INSTALLATION_KV_PREFIX = 'github-app-installation-v1:';
/** How long a persisted installation record is trusted without a fresh lookup. */
const INSTALLATION_TTL_MS = 24 * 60 * 60 * 1000;
const InstallationRecordSchema = z.strictObject({
  id: z.number().int().positive(),
  owner: z.string(),
  slug: z.string(),
  clientId: z.string(),
  keyThumbprint: z.string(),
  relayUrl: z.string().nullable(),
  readAt: z.number(),
});
type InstallationRecord = z.infer<typeof InstallationRecordSchema>;

/** KV key of the object-local key sealing outstanding-token revocation material. */
const TOKEN_SEAL_KEY = 'github-token-seal-key';
/** KV prefix of one legacy sealed outstanding installation token per minted slot (pre-deploy). */
const TOKEN_REVOKE_PREFIX = 'github-token-revoke:';
/** How often the alarm revalidates outstanding tokens against the compiled grants. */
const TOKEN_REVOKE_CHECK_MS = 60_000;
/** KV pages one revoke sweep scans per alarm; a full pass past this resumes on the next alarm. */
export const MAX_REVOKE_PAGES_PER_ALARM = 2;
/** Outbound token revocations one revoke sweep attempts per alarm, within Workers' connection cap. */
export const MAX_REVOKES_PER_ALARM = 5;
/** Maximum verified SQL revocation rows kept between sweeps. */
export const MAX_VERIFIED_REVOCATION_CACHE_ENTRIES = 2048;
/** Maximum lifetime of a verified revocation cache entry, also bounded by the row's expiry. */
export const VERIFIED_REVOCATION_CACHE_TTL_MS = 5 * 60_000;
/** KV key of the resumable `startAfter` cursor of an interrupted revoke sweep. */
const TOKEN_REVOKE_CURSOR_KEY = 'github-token-revoke-cursor';
/** KV key of the persisted revocation backoff (a rate limit or retryable revocation failure). */
const TOKEN_REVOKE_BACKOFF_KEY = 'github-token-revoke-backoff';
const TOKEN_REVOKE_BACKOFF_BASE_MS = 60_000;
const TOKEN_REVOKE_BACKOFF_MAX_MS = 15 * 60_000;
const RevocationBackoffSchema = z.strictObject({
  until: z.number().int().positive(),
  consecutiveFailures: z.number().int().positive(),
});
type RevocationBackoff = z.infer<typeof RevocationBackoffSchema>;
type UnavailableRevocation = Extract<GithubTokenRevocation, { status: 'unavailable' }>;

/** Log fields for a token revocation outcome; never includes token material. */
function revocationLogFields(outcome: GithubTokenRevocation): Record<string, unknown> {
  if (outcome.status === 'revoked') return { revoked: true };
  if (outcome.status === 'already_revoked') return { revoked: true, alreadyRevoked: true };
  return {
    revoked: false,
    httpStatus: outcome.httpStatus,
    cause: outcome.cause,
    retryAfterMs: outcome.retryAfterMs,
  };
}

/** Whether a failed revocation should be paced by persisted backoff rather than the next check. */
function isTransientRevocation(outcome: UnavailableRevocation): boolean {
  return (
    outcome.cause === 'rate_limit' ||
    outcome.cause === 'secondary_rate_limit' ||
    outcome.cause === 'transport' ||
    outcome.cause === 'relay_refused' ||
    (outcome.httpStatus !== null && outcome.httpStatus >= 500)
  );
}
const SealedPayloadSchema = z.strictObject({
  iv: z.string().min(1),
  ciphertext: z.string().min(1),
});
const RepositoriesSchema = z
  .array(GithubRepositoryNameSchema)
  .max(GITHUB_APP_TOKEN_MAX_REPOSITORIES);
const SealedRevocationSchema = z.strictObject({
  sealed: SealedPayloadSchema,
  workload: z.string().min(1),
  policyIdentityDigest: z.string().length(43).optional(),
  installation: z.string().min(1),
  repositories: RepositoriesSchema,
  permissions: GithubAppTokenPermissionMetadataSchema,
  expiresAt: z.number().int().positive(),
});
const LegacySealedRevocationEnvelopeSchema = z.object({
  sealed: SealedPayloadSchema,
  workload: z.string().optional(),
  expiresAt: z.number().int().positive().optional(),
});
type VerifiedRevocation = {
  workload: string;
  policyIdentityDigest: string | null;
  installation: string;
  repositories: string;
  permissions: string;
  expiresAt: number;
  sealedToken: string;
  cacheUntil: number;
};
type DueRevocation =
  | {
      source: 'sql';
      slot: number;
      workload: string;
      sealed: z.infer<typeof SealedPayloadSchema>;
    }
  | {
      source: 'kv';
      key: string;
      workload: string;
      sealed: z.infer<typeof SealedPayloadSchema>;
    };
const SQL_CURSOR_PREFIX = 'sql:';
const NO_PREPARED_GRANTS: PreparedGithubAppTokenGrants = new Map();

/**
 * One-way SHA-256 cache fingerprint of the normalized PKCS#8 DER key bytes, computed without
 * ever importing the private key as extractable or materializing JWK private components.
 */
async function publicKeyThumbprint(pem: string): Promise<string | null> {
  try {
    const normalized = pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem;
    const digest = await crypto.subtle.digest('SHA-256', pkcs8Der(normalized));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
} as const;

/** One installation resolution: the id, a setup fault, or a transient refusal. */
type InstallationLookupOutcome =
  | { status: 'ok'; installationId: number }
  | {
      status: 'not_configured';
      problem: string;
      httpStatus: number | null;
      cause: GithubAppTokenFailureCause;
    }
  | {
      status: 'unavailable';
      retryAfterMs: number | null;
      httpStatus: number | null;
      cause: GithubAppTokenFailureCause;
    };

/**
 * One object per environment (design 6.1 job 3, 4.4): it mints GitHub App installation tokens for
 * GitHub jobs and for a Vercel deployment's read-only grant, with the App's private key from
 * `MINTING_FOLDER`, signs the App JWT itself, enforces each workload's hourly and run-attempt
 * limits, and owns the `sts:<environment>:github-app-tokens` audit stream. A token is returned
 * only with its `github_app_token.minted` row committed. The App private key and its imported
 * CryptoKey live in memory only; no row or log ever holds them or the App JWT. A minted token is
 * kept sealed under an object-local key in `github_app_token.sealed_token` until it expires, solely
 * so the alarm can revoke it when its grant is withdrawn or narrowed; the plaintext token never
 * enters a row, a log or an audit event. A stub
 * can call every prototype method, so everything but `mint` and `alarm` is ECMAScript-private.
 */
export class GithubAppTokenDO extends DurableObject<Env> {
  /** Test-only policy index for synthetic workloads; production reads the compiled index. */
  static policyIndexOverride: PolicyIndex | null = null;
  readonly #config: StsConfig;
  readonly #db: GithubAppTokenDatabase;
  readonly #audit: AuditLog;
  readonly #stream: string;
  readonly #manager: InfisicalClient;
  readonly #github: GithubAppTokens;
  readonly #alarm: AlarmTracker;
  /**
   * Slots this instance is creating, mapped to the crash-recovery alarm each pre-armed before
   * `#create` (the mint budget deadline plus the relay delay, so a crash before the final
   * reschedule cannot relay a slow mint's audit row early).
   */
  readonly #creating = new Map<number, number>();
  /** True while `alarm()` runs, so cold-start and mint recovery leave rescheduling to it. */
  #servicingAlarm = false;
  /** True when a scheduling failure left work without a durable alarm to recover. */
  #alarmRecoveryNeeded = false;
  /**
   * The imported App key and its public thumbprint per installation, read through the manager at
   * most once per cache period each. The thumbprint names the key for cache validation; it holds
   * no key material. One cache per installation keeps `kilo-maintainer`, `kwf-readonly` and `kwf-publisher` from
   * ever cross-signing: each mint reads only its own installation's `privateKeySecret`.
   */
  readonly #privateKeys = new Map<
    string,
    MintingSecretCache<{ key: CryptoKey; thumbprint: string }>
  >();
  /** When the alarm next revalidates outstanding tokens; null while none are outstanding. */
  #nextRevokeCheckAt: number | null = null;
  /**
   * Memo of the last clean full revocation sweep: the single compiled-policy index and
   * fingerprint it covered, bounded to the earliest remaining sealed token expiry.
   */
  #revokeSweepMemo: {
    index: PolicyIndex;
    fingerprint: string;
    earliestExpiresAt: number | null;
  } | null = null;
  /** Bumped when a mint seals a token, so a sweep racing a mint never memoizes over it. */
  #revokeSweepGeneration = 0;
  /** Verified covered SQL rows, bounded FIFO and bounded by TTL and the row's expiry. */
  readonly #verifiedRevocations = new Map<number, VerifiedRevocation>();
  /** The policy index identity and fingerprint the verified cache belongs to. */
  #verifiedRevocationsScope: { index: PolicyIndex; fingerprint: string } | null = null;

  /** The key cache for one installation, created on first use. */
  #privateKeyFor(
    installation: GithubAppInstallationName
  ): MintingSecretCache<{ key: CryptoKey; thumbprint: string }> {
    let cache = this.#privateKeys.get(installation);
    if (cache !== undefined) return cache;
    const privateKeySecret = GITHUB_APP_INSTALLATIONS[installation].privateKeySecret;
    cache = new MintingSecretCache(async () => {
      const read = await this.#manager.readMintingSecret(privateKeySecret);
      if (read.status === 'missing') {
        return { status: 'missing', detail: `${privateKeySecret} is missing` };
      }
      if (read.status !== 'ok') return { status: 'unavailable', detail: read.detail };
      const key = await importAppPrivateKey(read.value);
      if (key === null)
        return { status: 'missing', detail: 'the app key is not an RSA private key' };
      const thumbprint = await publicKeyThumbprint(read.value);
      if (thumbprint === null) {
        return { status: 'missing', detail: 'the app key public half could not be read' };
      }
      return { status: 'ok', value: { key, thumbprint } };
    });
    this.#privateKeys.set(installation, cache);
    return cache;
  }
  /**
   * The installation id resolved from the App JWT, with the `(owner, slug, clientId,
   * keyThumbprint)` it was resolved under; memory only, mirrored in KV storage.
   */
  #installation: { name: string; record: InstallationRecord } | null = null;
  /** Cold installation lookups in flight, by name, fenced by `#installationGeneration`. */
  readonly #pendingInstallation = new Map<
    string,
    {
      generation: number;
      keyThumbprint: string;
      startedAt: number;
      promise: Promise<InstallationLookupOutcome>;
    }
  >();
  /** Bumped whenever installation caches are invalidated; older lookups never refill them. */
  #installationGeneration = 0;
  /** Bumped on 401 so an in-flight App JWT sign never resurrects a refused key. */
  #jwtGeneration = 0;
  /** The signed App JWT, cached per `(clientId, keyThumbprint)` until shortly before its `exp`. */
  #appJwt: { clientId: string; keyThumbprint: string; jwt: string; expiresAtMs: number } | null =
    null;
  /** Cached STS service token for `services/github-app-relay`; memory only. */
  #relayToken: { token: string; renewAt: number } | null = null;
  #pendingRelayToken: Promise<string | null> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#config = config;
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#stream = `sts:${config.environment}:github-app-tokens`;
    this.#alarm = new AlarmTracker(ctx.storage);
    this.#manager = new InfisicalClient(config.minting, () =>
      signManagerAssertion(env, config, 'minting')
    );
    this.#github = new GithubAppTokens(
      config.githubAppRelayUrl ?? GITHUB_API_BASE,
      (input, init) => fetch(input, init),
      config.githubAppRelayUrl === null
        ? undefined
        : {
            token: () => this.#relayTokenForGithub(),
            invalidate: token => {
              if (this.#relayToken?.token === token) this.#relayToken = null;
            },
          }
    );
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, () =>
        migrate(this.#db, migrations)
      );
      if (!this.#servicingAlarm) await this.#tryScheduleAlarm(Date.now(), false);
    });
  }

  /**
   * Mints one installation token. The budget runs from when STS called this object. The pending
   * row taken before the GitHub calls holds the caller's slot, so concurrent requests cannot pass
   * the limits together. Never retried by STS: a GitHub call whose answer was lost may have made a
   * token, which expires within the hour.
   */
  async mint(
    raw: GithubAppTokenMintRequest,
    capability?: string,
    traceContext?: RpcTraceContext
  ): Promise<GithubAppTokenMintResult> {
    if (
      await doCapabilityRefused(
        this.env,
        'GithubAppTokenDO',
        'mint',
        this.#config.environment,
        capability
      )
    ) {
      return UNAVAILABLE;
    }
    if (this.#alarmRecoveryNeeded && !this.#servicingAlarm) {
      await this.#tryScheduleAlarm(Date.now(), false);
    }
    return await runWithRpcTraceContext(traceContext, () => this.#mint(raw));
  }

  async #mint(raw: GithubAppTokenMintRequest): Promise<GithubAppTokenMintResult> {
    const input = GithubAppTokenMintRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) return UNAVAILABLE;
    const { caller } = input;
    // This object's own compiled policy is the only grant source: the caller-supplied grant
    // only selects (by installation) among the workload's compiled grants, and the requested
    // repositories/permissions are then checked against that compiled grant below. A workload
    // with no compiled grant, or no grant for the named installation, is refused.
    const index = (this.constructor as typeof GithubAppTokenDO).policyIndexOverride ?? policyIndex;
    const bundledPolicy = index.get(input.environment, caller.workload);
    if (bundledPolicy === null) return { status: 'denied', reason: 'grant_not_allowed' };
    const candidates = githubAppTokenGrants(bundledPolicy).filter(
      grant => grant.installation === input.grant.installation
    );
    if (candidates.length === 0) return { status: 'denied', reason: 'grant_not_allowed' };
    const currentPolicyIdentityDigest = await policyIdentityDigest(bundledPolicy);
    if (
      input.policyIdentityDigest !== undefined &&
      input.policyIdentityDigest !== (await mintPolicyIdentityDigest(bundledPolicy))
    ) {
      return UNAVAILABLE;
    }
    // The compiled grant that holds every asked repository and permission at its level, with
    // repositories canonicalized to the grant's spelling. Never unions across entries.
    const matched = selectGithubAppTokenGrant(candidates, {
      repositories: input.repositories,
      permissions: input.permissions,
    });
    if (matched === null) return { status: 'denied', reason: 'request_exceeds_grant' };
    const { grant, repositories: asked, permissions } = matched;
    const installationConfig: GithubAppInstallationConfig =
      GITHUB_APP_INSTALLATIONS[grant.installation];
    // The loader refuses a grant outside the installation's owner; this holds even for one that
    // did not pass it, and for a stub caller.
    if (
      asked.some(
        repository => repository.slice(0, repository.indexOf('/')) !== installationConfig.owner
      )
    ) {
      return { status: 'denied', reason: 'request_exceeds_grant' };
    }
    const callStartedAt = Date.now();
    // The policy loader enforces these too, and the object repeats them through the same canonical
    // validator the loader uses.
    const expectedIdentityKind =
      caller.identity === 'github'
        ? 'github-oidc'
        : caller.identity === 'vercel'
          ? 'vercel-oidc'
          : 'gcp-oidc';
    if (bundledPolicy.identity.kind !== expectedIdentityKind) {
      return { status: 'denied', reason: 'request_exceeds_grant' };
    }
    if (caller.run === null && grant.maxPerRun !== undefined) {
      return { status: 'denied', reason: 'request_exceeds_grant' };
    }
    // Check both the compiled grant and the narrowed request: a narrower request must not hide a
    // restriction the grant carries, and the request must not exceed what the grant allows.
    if (
      githubAppTokenProblems(bundledPolicy, grant).length > 0 ||
      githubAppTokenProblems(bundledPolicy, {
        ...grant,
        repositories: asked,
        permissions,
      }).length > 0
    ) {
      return { status: 'denied', reason: 'request_exceeds_grant' };
    }
    if (caller.identity === 'github') {
      if (
        input.attestationJti !== undefined &&
        !consumeGithubOidcJti(
          this.ctx.storage,
          input.attestationJti,
          input.attestationExp,
          callStartedAt
        )
      ) {
        return { status: 'denied', reason: 'identity_rejected' };
      }
    }
    const deadline = Math.min(input.requestedAt, callStartedAt) + GITHUB_APP_TOKEN_MINT_BUDGET_MS;
    if (callStartedAt >= deadline) {
      console.error('sts: github app token request reached the object after its budget', {
        workload: caller.workload,
      });
      return UNAVAILABLE;
    }
    const limited = this.#limitFor(caller, grant, callStartedAt);
    if (limited !== null) return limited;

    const { slot } = this.#db
      .insert(schema.githubAppToken)
      .values({
        workload: caller.workload,
        runId: caller.run?.runId ?? null,
        runAttempt: caller.run?.runAttempt ?? null,
        installation: grant.installation,
        repositories: JSON.stringify(asked),
        permissions: JSON.stringify(permissions),
        state: 'pending',
        createdAt: callStartedAt,
        expiresAt: deadline,
      })
      .returning({ slot: schema.githubAppToken.slot })
      .get();
    // The crash-recovery wake sits after the latest audit append a mint inside its budget can
    // make, plus the relay delay; the normal path reschedules earlier from the actual finish.
    const preArmAt = deadline + RELAY_DELAY_MS;
    this.#creating.set(slot, preArmAt);
    try {
      try {
        await this.#alarm.scheduleAt(preArmAt);
      } catch (error) {
        this.#alarmRecoveryNeeded = true;
        console.warn('sts: github app token alarm could not be pre-armed; no token is minted', {
          workload: caller.workload,
          reason: errorName(error),
        });
        this.#failSlot(slot, deadline);
        return UNAVAILABLE;
      }
      return await this.#create(
        slot,
        caller,
        grant,
        installationConfig,
        asked,
        permissions,
        deadline,
        currentPolicyIdentityDigest
      );
    } finally {
      this.#creating.delete(slot);
      await this.#tryScheduleAlarm(Date.now(), false);
    }
  }

  /** The mint behind `mint`, for the slot it took. */
  async #create(
    slot: number,
    caller: GithubAppTokenAuditCaller,
    grant: GithubAppTokenGrant,
    installationConfig: GithubAppInstallationConfig,
    repositories: string[],
    permissions: Record<string, 'read' | 'write'>,
    deadline: number,
    currentPolicyIdentityDigest: string
  ): Promise<GithubAppTokenMintResult> {
    // A relay mint runs beside the key read, so its latency hides under the manager read; a
    // failed warm-up only logs inside `#relayTokenForGithub` and the client asks again later.
    const relayWarm =
      this.#config.githubAppRelayUrl === null
        ? Promise.resolve(null)
        : this.#relayTokenForGithub().then(
            () => null,
            () => null
          );
    const [key] = await Promise.all([this.#privateKeyFor(grant.installation).get(), relayWarm]);
    if (key.status !== 'ok') {
      console.error('sts: github app token refused: no usable app key', {
        workload: caller.workload,
        detail: key.detail,
      });
      this.#failSlot(slot, deadline);
      return key.status === 'missing'
        ? { status: 'refused', reason: 'not_configured' }
        : UNAVAILABLE;
    }
    let jwt: string;
    try {
      jwt = await this.#jwtFor(key.value.key, installationConfig.clientId, key.value.thumbprint);
    } catch (error) {
      console.error('sts: github app token refused: the app JWT could not be signed', {
        workload: caller.workload,
        reason: errorName(error),
      });
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    const installation = await this.#installationFor(
      jwt,
      grant.installation,
      installationConfig,
      key.value.thumbprint
    );
    if (installation.status !== 'ok') {
      if (installation.status === 'not_configured') {
        console.error('sts: github app token refused: the app installation is not usable', {
          workload: caller.workload,
          status: installation.httpStatus,
          cause: installation.cause,
          problem: installation.problem,
        });
        await this.#auditFailed(
          caller,
          grant,
          'refused',
          installation.httpStatus,
          installation.cause === 'other' ? installation.problem : installation.cause
        );
        this.#failSlot(slot, deadline);
        return { status: 'refused', reason: 'not_configured' };
      }
      console.error('sts: github app installation lookup unavailable', {
        workload: caller.workload,
        status: installation.httpStatus,
        cause: installation.cause,
      });
      this.#failSlot(slot, deadline);
      return installation.retryAfterMs === null
        ? UNAVAILABLE
        : {
            status: 'unavailable',
            retryAfterSeconds: retryAfterSeconds(installation.retryAfterMs),
          };
    }
    if (Date.now() >= deadline) {
      // The key read and the installation lookup may have spent the budget: create no token.
      console.error('sts: github app token budget ran out before the token was created', {
        workload: caller.workload,
      });
      this.#failSlot(slot, deadline);
      return UNAVAILABLE;
    }
    const created = await this.#github.createInstallationToken(
      jwt,
      installation.installationId,
      repositories,
      permissions,
      Date.now(),
      deadline
    );
    if (created.status === 'refused') {
      this.#noteGithubRefusal(created.httpStatus, grant.installation);
      console.error('sts: github refused the github app installation token', {
        workload: caller.workload,
        status: created.httpStatus,
        reason: created.reason,
        cause: created.cause,
      });
      await this.#auditFailed(
        caller,
        grant,
        'refused',
        created.httpStatus,
        created.cause === 'other' ? null : created.cause
      );
      this.#failSlot(slot, deadline);
      return created.reason === 'not_configured'
        ? { status: 'refused', reason: 'not_configured' }
        : { status: 'denied', reason: 'grant_not_allowed' };
    }
    if (created.status === 'invalid_response') {
      // The client revokes any token it cannot verify before answering; nothing is handed over.
      console.error('sts: github app token answer cannot be verified; none is handed over', {
        workload: caller.workload,
        problem: created.problem,
        revoked: created.revoked,
        ...(created.revocation?.status === 'unavailable'
          ? { httpStatus: created.revocation.httpStatus, cause: created.revocation.cause }
          : {}),
      });
      if (created.revocation?.status === 'unavailable' && created.unverifiedToken !== undefined) {
        // The client's single revocation attempt failed: keep the token sealed for the durable
        // sweep instead of issuing a redundant DELETE now. Seal before audit so durability never
        // depends on the failure audit append succeeding.
        const expiresAt =
          Date.now() +
          (GITHUB_APP_TOKEN_MAX_TTL_SECONDS + GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000;
        await this.#retainFailedSlotToken(
          slot,
          created.unverifiedToken,
          expiresAt,
          created.revocation,
          deadline,
          caller.workload
        );
      } else {
        this.#failSlot(slot, deadline);
      }
      await this.#auditFailed(caller, grant, 'invalid_response', null, created.problem);
      return UNAVAILABLE;
    }
    if (created.status === 'unavailable') {
      // A 403 the relay could not prove came from GitHub may mean the relay pinned a different
      // installation than the one cached here: drop the cached installation so the next mint
      // re-resolves it through the current relay. A relay refusal (401 with the relay's error
      // header) says nothing about the App key: the relay's own token is evicted by the client.
      if (created.httpStatus === 403 && created.cause === 'relay_refused') {
        this.#invalidateInstallation(grant.installation);
      }
      console.error('sts: github app installation token creation unavailable', {
        workload: caller.workload,
        status: created.httpStatus,
        cause: created.cause,
      });
      this.#failSlot(slot, deadline);
      return created.retryAfterMs === null
        ? UNAVAILABLE
        : {
            status: 'unavailable',
            retryAfterSeconds: retryAfterSeconds(created.retryAfterMs),
          };
    }
    const finishedAt = Date.now();
    let sealedJson: string | undefined;
    try {
      sealedJson = await this.#sealInstallationToken(created.token.token);
      this.#db
        .update(schema.githubAppToken)
        .set({
          repositories: JSON.stringify(created.token.repositories),
          permissions: JSON.stringify(created.token.permissions),
          expiresAt: created.token.expiresAt,
          policyIdentityDigest: null,
          sealedToken: sealedJson,
        })
        .where(eq(schema.githubAppToken.slot, slot))
        .run();
      this.#invalidateRevokeSweepMemo();
    } catch (error) {
      const outcome = await this.#revokeOrRetainCreatedToken(
        slot,
        deadline,
        created.token,
        sealedJson,
        caller.workload
      );
      console.error('sts: github app token revocation material could not be persisted; revoking', {
        workload: caller.workload,
        reason: errorName(error),
        ...revocationLogFields(outcome),
      });
      await this.#auditFailed(
        caller,
        grant,
        'late',
        null,
        `revocation material persistence failed: ${errorName(error)}`
      );
      return UNAVAILABLE;
    }
    if (finishedAt > deadline) {
      const revocation = await this.#revokeOrRetainCreatedToken(
        slot,
        deadline,
        created.token,
        sealedJson,
        caller.workload
      );
      console.error('sts: github app token came after its budget; it is not handed over', {
        workload: caller.workload,
        ...revocationLogFields(revocation),
      });
      await this.#auditFailed(caller, grant, 'late', null, 'created after the mint budget');
      return UNAVAILABLE;
    }
    try {
      await this.#audit.append(
        this.#stream,
        githubAppTokenMintedEvent({
          environment: this.#config.environment,
          caller,
          installation: grant.installation,
          repositories: created.token.repositories,
          permissions: created.token.permissions,
          expiresAt: created.token.expiresAt,
        })
      );
    } catch (error) {
      const revocation = await this.#revokeOrRetainCreatedToken(
        slot,
        deadline,
        created.token,
        sealedJson,
        caller.workload
      );
      console.error('sts: github app token audit append failed; the token is not handed over', {
        workload: caller.workload,
        reason: errorName(error),
        ...revocationLogFields(revocation),
      });
      return UNAVAILABLE;
    }
    if (Date.now() > deadline) {
      // The audit row is written; the token still goes back only while STS is waiting for it.
      const revocation = await this.#revokeOrRetainCreatedToken(
        slot,
        deadline,
        created.token,
        sealedJson,
        caller.workload
      );
      console.error('sts: github app token minted but its budget ran out; it is not handed over', {
        workload: caller.workload,
        ...revocationLogFields(revocation),
      });
      await this.#auditFailed(caller, grant, 'late', null, 'aborted after the minted audit row');
      return UNAVAILABLE;
    }
    try {
      this.#db
        .update(schema.githubAppToken)
        .set({
          state: 'minted',
          policyIdentityDigest: currentPolicyIdentityDigest,
        })
        .where(eq(schema.githubAppToken.slot, slot))
        .run();
    } catch (error) {
      // Fail closed when revocation material cannot be persisted: revoke the live token, mark the
      // slot failed, and return UNAVAILABLE instead of delivering an unrevocable installation token.
      const outcome = await this.#revokeOrRetainCreatedToken(
        slot,
        deadline,
        created.token,
        sealedJson,
        caller.workload
      );
      console.error('sts: github app token revocation material could not be persisted; revoking', {
        workload: caller.workload,
        reason: errorName(error),
        ...revocationLogFields(outcome),
      });
      await this.#auditFailed(
        caller,
        grant,
        'late',
        null,
        `revocation material persistence failed: ${errorName(error)}`
      );
      return UNAVAILABLE;
    }
    this.#revokeSweepGeneration += 1;
    const memo = this.#revokeSweepMemo;
    let memoMatches = false;
    if (memo !== null) {
      const index =
        (this.constructor as typeof GithubAppTokenDO).policyIndexOverride ?? policyIndex;
      try {
        if (
          memo.index === index &&
          memo.fingerprint === (await index.hash(this.#config.environment)) &&
          // A concurrent alarm or mint may have replaced or cleared the memo while hashing.
          this.#revokeSweepMemo === memo
        ) {
          const earliest =
            memo.earliestExpiresAt === null
              ? created.token.expiresAt
              : Math.min(memo.earliestExpiresAt, created.token.expiresAt);
          memo.earliestExpiresAt = earliest;
          const checkAt = Math.min(Date.now() + TOKEN_REVOKE_CHECK_MS, earliest);
          if (this.#nextRevokeCheckAt === null || checkAt < this.#nextRevokeCheckAt) {
            this.#nextRevokeCheckAt = checkAt;
          }
          memoMatches = true;
        }
      } catch {
        memoMatches = false;
      }
    }
    if (!memoMatches) {
      if (this.#revokeSweepMemo === memo) this.#revokeSweepMemo = null;
      const checkAt = Date.now() + TOKEN_REVOKE_CHECK_MS;
      if (this.#nextRevokeCheckAt === null || checkAt < this.#nextRevokeCheckAt) {
        this.#nextRevokeCheckAt = checkAt;
      }
    }
    return {
      status: 'minted',
      token: created.token.token,
      expiresAt: created.token.expiresAt,
    };
  }

  /** Seals a created installation token's revocation material into its JSON envelope. */
  async #sealInstallationToken(token: string): Promise<string> {
    const sealed: SealedPayload = await sealJson(await this.#tokenSealKey(), { token });
    return JSON.stringify(sealed);
  }

  /** Invalidates the revocation sweep memo so a racing alarm never covers a new token. */
  #invalidateRevokeSweepMemo(): void {
    this.#revokeSweepGeneration += 1;
    this.#revokeSweepMemo = null;
  }

  /**
   * Keeps an unrevoked token sealed on its failed row, with no policy identity digest so the
   * durable sweep fails closed and retries revocation, paced by the shared backoff. When sealing
   * fails nothing plaintext is stored and the slot fails closed.
   */
  async #retainFailedSlotToken(
    slot: number,
    token: string,
    expiresAt: number,
    outcome: UnavailableRevocation,
    deadline: number,
    workload: string,
    existingSealedJson?: string,
    metadata?: { repositories: string[]; permissions: Record<string, string> }
  ): Promise<void> {
    let sealedJson = existingSealedJson;
    try {
      if (sealedJson === undefined) sealedJson = await this.#sealInstallationToken(token);
      this.#db
        .update(schema.githubAppToken)
        .set({
          state: 'failed',
          ...(metadata === undefined
            ? {}
            : {
                repositories: JSON.stringify(metadata.repositories),
                permissions: JSON.stringify(metadata.permissions),
              }),
          expiresAt,
          policyIdentityDigest: null,
          sealedToken: sealedJson,
        })
        .where(eq(schema.githubAppToken.slot, slot))
        .run();
    } catch (error) {
      console.error('sts: github app token revocation could not be tracked; failing closed', {
        workload,
        httpStatus: outcome.httpStatus,
        cause: outcome.cause,
        retryAfterMs: outcome.retryAfterMs,
        tracked: false,
        reason: errorName(error),
      });
      this.#failSlot(slot, deadline);
      return;
    }
    this.#invalidateRevokeSweepMemo();
    this.ctx.storage.kv.delete(TOKEN_REVOKE_CURSOR_KEY);
    this.#schedulePendingRevocation(Date.now(), outcome, expiresAt);
    console.warn('sts: github app token revocation unconfirmed; retained for the sweep', {
      workload,
      httpStatus: outcome.httpStatus,
      cause: outcome.cause,
      retryAfterMs: outcome.retryAfterMs,
      tracked: true,
    });
  }

  /** Ends a failed slot; the row still counts against the hourly limit. */
  #failSlot(slot: number, deadline: number): void {
    this.#db
      .update(schema.githubAppToken)
      .set({ state: 'failed', expiresAt: deadline, sealedToken: null })
      .where(eq(schema.githubAppToken.slot, slot))
      .run();
  }

  /**
   * Revokes a created token STS will not hand over. Clears the sealed material only once GitHub
   * confirms revocation; a retryable failure retains the sealed token so the alarm sweep retries.
   */
  async #revokeOrRetainCreatedToken(
    slot: number,
    deadline: number,
    token: GithubInstallationToken,
    existingSealedJson: string | undefined,
    workload: string
  ): Promise<GithubTokenRevocation> {
    const outcome = await this.#github.revokeInstallationTokenWithOutcome(token.token);
    if (outcome.status === 'revoked' || outcome.status === 'already_revoked') {
      this.#failSlot(slot, deadline);
      return outcome;
    }
    await this.#retainFailedSlotToken(
      slot,
      token.token,
      token.expiresAt,
      outcome,
      deadline,
      workload,
      existingSealedJson,
      { repositories: token.repositories, permissions: token.permissions }
    );
    return outcome;
  }

  /** Schedules a retry with backoff after a created token was retained for a later revocation. */
  #schedulePendingRevocation(now: number, outcome: GithubTokenRevocation, expiresAt: number): void {
    if (outcome.status !== 'unavailable') return;
    if (outcome.retryAfterMs !== null || isTransientRevocation(outcome)) {
      const storedBackoff = RevocationBackoffSchema.safeParse(
        this.ctx.storage.kv.get(TOKEN_REVOKE_BACKOFF_KEY)
      );
      this.#recordRevocationBackoff(
        now,
        storedBackoff.success ? storedBackoff.data : null,
        outcome.retryAfterMs
      );
      return;
    }
    // A non-transient refusal still retries on the normal sweep cadence, but must not delay
    // revocations of unrelated tokens through the shared DO-wide exponential backoff.
    this.ctx.storage.kv.delete(TOKEN_REVOKE_CURSOR_KEY);
    this.#invalidateRevokeSweepMemo();
    const storedBackoff = RevocationBackoffSchema.safeParse(
      this.ctx.storage.kv.get(TOKEN_REVOKE_BACKOFF_KEY)
    );
    const activeUntil =
      storedBackoff.success && storedBackoff.data.until > now ? storedBackoff.data.until : 0;
    const checkAt = Math.max(Math.min(now + TOKEN_REVOKE_CHECK_MS, expiresAt), activeUntil);
    if (this.#nextRevokeCheckAt === null || checkAt < this.#nextRevokeCheckAt) {
      this.#nextRevokeCheckAt = checkAt;
    }
  }

  /** Reads the shared revocation backoff currently persisted in DO storage. */
  #readRevocationBackoff(): RevocationBackoff | null {
    const parsed = RevocationBackoffSchema.safeParse(
      this.ctx.storage.kv.get(TOKEN_REVOKE_BACKOFF_KEY)
    );
    return parsed.success ? parsed.data : null;
  }

  /**
   * Clears the shared revocation backoff only when it is absent or expired at `now`, so a sweep
   * finishing after a concurrent mint retained a token cannot erase the fresh window.
   */
  #clearExpiredRevocationBackoff(now: number): void {
    const raw = this.ctx.storage.kv.get(TOKEN_REVOKE_BACKOFF_KEY);
    if (raw === undefined) return;
    const parsed = RevocationBackoffSchema.safeParse(raw);
    if (parsed.success && now < parsed.data.until) return;
    this.ctx.storage.kv.delete(TOKEN_REVOKE_BACKOFF_KEY);
  }

  /** Persists a revocation backoff window shared by sweep and post-creation retention failures. */
  #recordRevocationBackoff(
    now: number,
    existing: RevocationBackoff | null,
    maxRetryAfterMs: number | null
  ): number {
    const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
    const exponential = Math.min(
      TOKEN_REVOKE_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1),
      TOKEN_REVOKE_BACKOFF_MAX_MS
    );
    const delay = Math.max(exponential, maxRetryAfterMs ?? 0);
    const until = Math.max(existing?.until ?? 0, now + delay);
    this.ctx.storage.kv.put(TOKEN_REVOKE_BACKOFF_KEY, {
      until,
      consecutiveFailures,
    } satisfies RevocationBackoff);
    // Retry the failed token first once the backoff clears instead of resuming past it.
    this.ctx.storage.kv.delete(TOKEN_REVOKE_CURSOR_KEY);
    this.#invalidateRevokeSweepMemo();
    // The active backoff window defers every revocation attempt, so an earlier periodic check
    // seeded before it must move forward rather than wake the alarm before `until`.
    this.#nextRevokeCheckAt = until;
    return until;
  }

  /** Writes `github_app_token.mint_failed`; a failed append is logged only, the mint has ended. */
  async #auditFailed(
    caller: GithubAppTokenAuditCaller,
    grant: GithubAppTokenGrant,
    outcome: 'refused' | 'invalid_response' | 'late',
    httpStatus: number | null,
    problem: string | null
  ): Promise<void> {
    try {
      await this.#audit.append(
        this.#stream,
        githubAppTokenMintFailedEvent({
          environment: this.#config.environment,
          caller,
          installation: grant.installation,
          outcome,
          httpStatus,
          problem,
        })
      );
    } catch (error) {
      console.error('sts: github app token mint_failed audit append failed', {
        workload: caller.workload,
        reason: errorName(error),
      });
    }
  }

  /**
   * GitHub refused the App JWT (401) or no longer knows the installation (404): drop what was
   * cached, so the next mint reads a rotated key or resolves the installation again. A 401
   * also drops the App JWT signed with the refused key and any installation resolved under
   * it; a 404 drops the installation caches. Both bump the lookup generation, so a cold
   * lookup already in flight never refills a cache this refusal cleared.
   */
  #noteGithubRefusal(httpStatus: number | null, installationName: string): void {
    if (httpStatus === 401) {
      this.#jwtGeneration += 1;
      this.#privateKeys.get(installationName)?.invalidate();
      this.#appJwt = null;
      this.#invalidateInstallation(installationName);
    }
    if (httpStatus === 404) this.#invalidateInstallation(installationName);
  }

  /** Drops the memory and KV installation caches for one installation name. */
  #invalidateInstallation(installationName: string): void {
    this.#installationGeneration += 1;
    if (this.#installation?.name === installationName) this.#installation = null;
    this.#pendingInstallation.delete(installationName);
    this.ctx.storage.kv.delete(`${INSTALLATION_KV_PREFIX}${installationName}`);
  }

  /**
   * The signed App JWT for `(clientId, keyThumbprint)`, reused until 60 seconds before its
   * `exp`. `signAppJwt` back-dates `iat` by 60 seconds and sets `exp` to 9 minutes past
   * signing time (10 minutes past `iat`), so the cached expiry is the signing time plus that
   * lifetime.
   */
  async #jwtFor(key: CryptoKey, clientId: string, keyThumbprint: string): Promise<string> {
    const now = Date.now();
    const cached = this.#appJwt;
    if (
      cached !== null &&
      cached.clientId === clientId &&
      cached.keyThumbprint === keyThumbprint &&
      now < cached.expiresAtMs - 60_000
    ) {
      return cached.jwt;
    }
    const generation = this.#jwtGeneration;
    const jwt = await signAppJwt(key, clientId, now);
    if (this.#jwtGeneration === generation) {
      this.#appJwt = {
        clientId,
        keyThumbprint,
        jwt,
        expiresAtMs: Math.floor(now / 1000) * 1000 + GITHUB_APP_JWT_LIFETIME_SECONDS * 1000,
      };
    }
    return jwt;
  }

  /** Mints and caches STS's own short-lived service token for `services/github-app-relay`. */
  async #relayTokenForGithub(): Promise<string | null> {
    const cached = this.#relayToken;
    if (cached !== null && Date.now() < cached.renewAt) return cached.token;
    this.#pendingRelayToken ??= this.#mintRelayToken().finally(() => {
      this.#pendingRelayToken = null;
    });
    return await this.#pendingRelayToken;
  }

  async #mintRelayToken(): Promise<string | null> {
    const shard = pickTokenSignerShard();
    const outcome = await callWithDeadline(
      async () =>
        await getTokenSignerStub(this.env, this.#config, shard).mint(
          {
            environment: this.#config.environment,
            workload: STS_INTERNAL_WORKLOAD,
            identity: STS_INTERNAL_IDENTITY,
            attestationExp: null,
            request: {
              tokens: [
                {
                  audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
                  scope: STS_GITHUB_APP_RELAY_STS_MINT.scope,
                },
              ],
            },
          },
          await mintDoCapability(
            this.env,
            'TokenSignerDO',
            'mint',
            tokenSignerObjectName(this.#config, shard)
          )
        ),
      TOKEN_SIGNER_DEADLINE_MS
    );
    if (outcome.status !== 'answered' || outcome.value.status !== 'signed') {
      console.error('sts: github relay service token mint failed', {
        outcome: outcome.status === 'answered' ? outcome.value.status : outcome.status,
      });
      return null;
    }
    const issued = outcome.value.tokens[0];
    if (issued === undefined) return null;
    const nowMs = Date.now();
    const expiresAtMs = issued.expiresAt * 1000;
    const renewAt = nowMs + Math.floor((expiresAtMs - nowMs) * SERVICE_TOKEN_RENEW_FRACTION);
    this.#relayToken = { token: issued.token, renewAt };
    return issued.token;
  }

  /**
   * The installation id behind a policy's installation name. Memory and KV storage each serve a
   * record up to a day old resolved under the same `(owner, slug, clientId, keyThumbprint,
   * relayUrl)` tuple; concurrent cold lookups for one name coalesce onto a single GitHub call,
   * fenced by the invalidation generation, key thumbprint, and a 10 s staleness cap.
   */
  async #installationFor(
    jwt: string,
    name: string,
    installationConfig: GithubAppInstallationConfig,
    keyThumbprint: string
  ): Promise<InstallationLookupOutcome> {
    const matches = (record: InstallationRecord) =>
      record.owner === installationConfig.owner &&
      record.slug === installationConfig.slug &&
      record.clientId === installationConfig.clientId &&
      record.keyThumbprint === keyThumbprint &&
      record.relayUrl === this.#config.githubAppRelayUrl;
    const now = Date.now();
    const cached = this.#installation;
    if (
      cached !== null &&
      cached.name === name &&
      matches(cached.record) &&
      now - cached.record.readAt < INSTALLATION_TTL_MS
    ) {
      return { status: 'ok', installationId: cached.record.id };
    }
    const kvKey = `${INSTALLATION_KV_PREFIX}${name}`;
    const stored = InstallationRecordSchema.safeParse(this.ctx.storage.kv.get(kvKey));
    if (stored.success && matches(stored.data)) {
      if (now - stored.data.readAt < INSTALLATION_TTL_MS) {
        this.#installation = { name, record: stored.data };
        return { status: 'ok', installationId: stored.data.id };
      }
    } else if (stored.success) {
      // Resolved under another owner, slug, client, key, or relay: never served again.
      this.ctx.storage.kv.delete(kvKey);
      if (this.#installation?.name === name) this.#installation = null;
      this.#installationGeneration += 1;
    }
    const pending = this.#pendingInstallation.get(name);
    if (
      pending !== undefined &&
      pending.generation === this.#installationGeneration &&
      pending.keyThumbprint === keyThumbprint &&
      now - pending.startedAt < 10_000
    ) {
      return await pending.promise;
    }
    if (pending !== undefined) this.#pendingInstallation.delete(name);
    const generation = this.#installationGeneration;
    const promise = this.#resolveInstallation(
      jwt,
      name,
      installationConfig,
      keyThumbprint,
      generation
    ).finally(() => {
      if (this.#pendingInstallation.get(name)?.promise === promise) {
        this.#pendingInstallation.delete(name);
      }
    });
    this.#pendingInstallation.set(name, {
      generation,
      keyThumbprint,
      startedAt: now,
      promise,
    });
    return await promise;
  }

  /** One cold GitHub installation lookup; caches its answer only if no refusal intervened. */
  async #resolveInstallation(
    jwt: string,
    name: string,
    installationConfig: GithubAppInstallationConfig,
    keyThumbprint: string,
    generation: number
  ): Promise<InstallationLookupOutcome> {
    const lookup = await this.#github.installation(
      jwt,
      installationConfig.owner,
      installationConfig.slug
    );
    if (lookup.status !== 'ok') {
      // GitHub refusing the JWT or the installation is the App setup's fault; a relay refusal
      // only means the relay's own service token expired, which the client already evicted.
      if (lookup.status === 'not_configured' || lookup.cause !== 'relay_refused') {
        this.#noteGithubRefusal(lookup.httpStatus, name);
      }
      return lookup;
    }
    const record: InstallationRecord = {
      id: lookup.installation.installationId,
      owner: installationConfig.owner,
      slug: installationConfig.slug,
      clientId: installationConfig.clientId,
      keyThumbprint,
      relayUrl: this.#config.githubAppRelayUrl,
      readAt: Date.now(),
    };
    if (this.#installationGeneration === generation) {
      this.#installation = { name, record };
      this.ctx.storage.kv.put(`${INSTALLATION_KV_PREFIX}${name}`, record);
    }
    return { status: 'ok', installationId: record.id };
  }

  /**
   * The refusal for a workload at its limits. Without `maxPerRun`, all its mints in the last hour
   * count. Under `maxPerRun`, each other run attempt counts once against `maxPerHour`, so the
   * parallel jobs of one run never spend each other's slots, and the caller's own attempt may make
   * `maxPerRun` mints in the hour (`run_limit` beyond). A Vercel deployment names no run and
   * always counts hourly (`mint` refuses a run limit for it).
   */
  #limitFor(
    caller: GithubAppTokenAuditCaller,
    grant: GithubAppTokenGrant,
    now: number
  ): GithubAppTokenMintResult | null {
    const { run } = caller;
    const rows = this.#db
      .select({
        runId: schema.githubAppToken.runId,
        runAttempt: schema.githubAppToken.runAttempt,
        createdAt: schema.githubAppToken.createdAt,
      })
      .from(schema.githubAppToken)
      .where(
        and(
          eq(schema.githubAppToken.workload, caller.workload),
          gt(schema.githubAppToken.createdAt, now - HOUR_MS)
        )
      )
      .orderBy(asc(schema.githubAppToken.createdAt))
      .all();
    if (grant.maxPerRun === undefined || run === null) {
      if (rows.length >= grant.maxPerHour) {
        const freeing = rows[rows.length - grant.maxPerHour];
        return {
          status: 'limited',
          reason: 'rate_limited',
          retryAfterSeconds: retryAfterSeconds(freeing.createdAt + HOUR_MS - now),
        };
      }
      return null;
    }
    const ownKey = runKey(run.runId, run.runAttempt);
    const own = rows.filter(row => runKey(row.runId, row.runAttempt) === ownKey);
    if (own.length >= grant.maxPerRun) {
      const freeing = own[own.length - grant.maxPerRun];
      return {
        status: 'limited',
        reason: 'run_limit',
        retryAfterSeconds: retryAfterSeconds(freeing.createdAt + HOUR_MS - now),
      };
    }
    const others = new Map<string, number>();
    for (const row of rows) {
      const key = runKey(row.runId, row.runAttempt);
      if (key === ownKey) continue;
      others.set(key, row.createdAt);
    }
    if (own.length === 0 && others.size >= grant.maxPerHour) {
      const leaving = [...others.values()].sort((left, right) => left - right);
      const freeing = leaving[leaving.length - grant.maxPerHour];
      return {
        status: 'limited',
        reason: 'rate_limited',
        retryAfterSeconds: retryAfterSeconds(freeing + HOUR_MS - now),
      };
    }
    return null;
  }

  /** The object-local sealing key for outstanding-token revocation material, made on first use. */
  async #tokenSealKey(): Promise<string> {
    const stored = this.ctx.storage.kv.get<string>(TOKEN_SEAL_KEY);
    if (stored !== undefined) return stored;
    const created = createEncryptionKey();
    this.ctx.storage.kv.put(TOKEN_SEAL_KEY, created);
    return created;
  }

  /**
   * Revokes every outstanding installation token whose workload no longer holds a grant
   * covering its installation, repositories and permissions, and drops expired material.
   * Withdrawing or narrowing a grant stops new mints in `mint`; this closes the rest.
   */
  async #revokeWithdrawnTokens(now: number): Promise<number | null> {
    const backoff = this.#readRevocationBackoff();
    if (backoff !== null && now < backoff.until) return backoff.until;
    let nextCheck: number | null = null;
    const index = GithubAppTokenDO.policyIndexOverride ?? policyIndex;
    const fingerprint = await index.hash(this.#config.environment);
    if (
      this.#verifiedRevocationsScope?.index !== index ||
      this.#verifiedRevocationsScope.fingerprint !== fingerprint
    ) {
      this.#verifiedRevocations.clear();
      this.#verifiedRevocationsScope = { index, fingerprint };
    }
    const persistedCursor = this.ctx.storage.kv.get<string>(TOKEN_REVOKE_CURSOR_KEY);
    const memo = this.#revokeSweepMemo;
    if (
      memo !== null &&
      persistedCursor === undefined &&
      memo.index === index &&
      memo.fingerprint === fingerprint &&
      (memo.earliestExpiresAt === null || now < memo.earliestExpiresAt)
    ) {
      this.#clearExpiredRevocationBackoff(now);
      const activeBackoff = this.#readRevocationBackoff();
      if (activeBackoff !== null && now < activeBackoff.until) return activeBackoff.until;
      // Keep the persisted alarm within one check interval even while the memo is valid, so a
      // cold start after a policy deployment still revalidates promptly instead of sleeping
      // until the earliest token expires.
      return memo.earliestExpiresAt === null
        ? null
        : Math.min(now + TOKEN_REVOKE_CHECK_MS, memo.earliestExpiresAt);
    }
    this.#revokeSweepMemo = null;
    const sweepGeneration = this.#revokeSweepGeneration;
    const resumedFromCursor = persistedCursor !== undefined;
    const workloads = new Map<
      string,
      {
        policy: Policy | null;
        grants: PreparedGithubAppTokenGrants;
        digest: Promise<string> | null;
      }
    >();
    const workloadFor = (workload: string) => {
      let entry = workloads.get(workload);
      if (entry === undefined) {
        const policy = index.get(this.#config.environment, workload);
        entry = {
          policy,
          grants:
            policy === null
              ? NO_PREPARED_GRANTS
              : prepareGithubAppTokenGrants(githubAppTokenGrants(policy)),
          digest: null,
        };
        workloads.set(workload, entry);
      }
      return entry;
    };
    const covered = async (
      workload: string,
      sealedPolicyIdentityDigest: string | undefined,
      installation: string,
      repositories: string[],
      permissions: Record<string, 'read' | 'write'>
    ): Promise<boolean> => {
      const entry = workloadFor(workload);
      // Fail closed for pre-deploy rows or entries sealed without `policyIdentityDigest`:
      // a missing digest cannot prove the token was minted under the current identity, so
      // the first post-deploy sweep revokes it (bounded cost: one re-mint per workload).
      let identityMatches = false;
      if (entry.policy !== null && sealedPolicyIdentityDigest !== undefined) {
        const digest = (entry.digest ??= policyIdentityDigest(entry.policy));
        identityMatches = sealedPolicyIdentityDigest === (await digest);
      }
      return (
        identityMatches &&
        isGithubAppTokenGrantCovered(
          entry.grants.get(installation),
          repositories,
          permissions,
          true
        )
      );
    };
    const clearSqlSealedToken = (slot: number): void => {
      this.#verifiedRevocations.delete(slot);
      this.#db
        .update(schema.githubAppToken)
        .set({ sealedToken: null })
        .where(eq(schema.githubAppToken.slot, slot))
        .run();
    };
    // Canonical revoked metadata lives on `github_app_token`; legacy `github-token-revoke:*`
    // KV sidecars from before the deploy are scanned within the same shared budgets.
    let pages = 0;
    let hitBudget = false;
    let failedRevocations = 0;
    let skippedCreating = false;
    let earliestRemaining: number | null = null;
    let lastCursor: string | undefined;
    const due: DueRevocation[] = [];
    let phase: 'sql' | 'kv' =
      persistedCursor !== undefined && !persistedCursor.startsWith(SQL_CURSOR_PREFIX)
        ? 'kv'
        : 'sql';
    let sqlAfter = persistedCursor?.startsWith(SQL_CURSOR_PREFIX)
      ? Number(persistedCursor.slice(SQL_CURSOR_PREFIX.length))
      : 0;
    let kvAfter: string | undefined = phase === 'kv' ? persistedCursor : undefined;
    scan: for (;;) {
      if (phase === 'sql') {
        const rows = this.#db
          .select({
            slot: schema.githubAppToken.slot,
            workload: schema.githubAppToken.workload,
            state: schema.githubAppToken.state,
            policyIdentityDigest: schema.githubAppToken.policyIdentityDigest,
            installation: schema.githubAppToken.installation,
            repositories: schema.githubAppToken.repositories,
            permissions: schema.githubAppToken.permissions,
            expiresAt: schema.githubAppToken.expiresAt,
            sealedToken: schema.githubAppToken.sealedToken,
          })
          .from(schema.githubAppToken)
          .where(
            and(
              isNotNull(schema.githubAppToken.sealedToken),
              gt(schema.githubAppToken.slot, sqlAfter)
            )
          )
          .orderBy(asc(schema.githubAppToken.slot))
          .limit(1000)
          .all();
        if (rows.length > 0) pages += 1;
        let scanned = 0;
        for (const row of rows) {
          scanned += 1;
          sqlAfter = row.slot;
          lastCursor = `${SQL_CURSOR_PREFIX}${row.slot}`;
          if (row.state === 'pending' && this.#creating.has(row.slot)) {
            // The mint still owns this pending slot and may hand its token over; skip it now.
            skippedCreating = true;
            nextCheck =
              nextCheck === null
                ? Math.min(now + TOKEN_REVOKE_CHECK_MS, row.expiresAt)
                : Math.min(nextCheck, row.expiresAt);
            earliestRemaining =
              earliestRemaining === null
                ? row.expiresAt
                : Math.min(earliestRemaining, row.expiresAt);
            continue;
          }
          if (row.expiresAt <= now) {
            clearSqlSealedToken(row.slot);
            continue;
          }
          const sealedToken = row.sealedToken;
          if (sealedToken === null) {
            clearSqlSealedToken(row.slot);
            continue;
          }
          const cached = this.#verifiedRevocations.get(row.slot);
          if (
            cached !== undefined &&
            now < cached.cacheUntil &&
            cached.workload === row.workload &&
            cached.policyIdentityDigest === row.policyIdentityDigest &&
            cached.installation === row.installation &&
            cached.repositories === row.repositories &&
            cached.permissions === row.permissions &&
            cached.expiresAt === row.expiresAt &&
            cached.sealedToken === sealedToken
          ) {
            nextCheck =
              nextCheck === null ? now + TOKEN_REVOKE_CHECK_MS : Math.min(nextCheck, row.expiresAt);
            earliestRemaining =
              earliestRemaining === null
                ? row.expiresAt
                : Math.min(earliestRemaining, row.expiresAt);
            continue;
          }
          if (cached !== undefined) this.#verifiedRevocations.delete(row.slot);
          const sealedParsed = SealedPayloadSchema.safeParse(
            (() => {
              try {
                return JSON.parse(sealedToken) as unknown;
              } catch {
                return null;
              }
            })()
          );
          if (!sealedParsed.success) {
            clearSqlSealedToken(row.slot);
            continue;
          }
          nextCheck =
            nextCheck === null ? now + TOKEN_REVOKE_CHECK_MS : Math.min(nextCheck, row.expiresAt);
          let repositories: string[] = [];
          let permissions: Record<string, 'read' | 'write'> = {};
          let metadataValid = true;
          try {
            repositories = RepositoriesSchema.parse(JSON.parse(row.repositories));
            permissions = GithubAppTokenPermissionMetadataSchema.parse(JSON.parse(row.permissions));
          } catch {
            metadataValid = false;
          }
          const isCovered =
            metadataValid &&
            (await covered(
              row.workload,
              row.policyIdentityDigest ?? undefined,
              row.installation,
              repositories,
              permissions
            ));
          if (isCovered) {
            if (this.#verifiedRevocations.size >= MAX_VERIFIED_REVOCATION_CACHE_ENTRIES) {
              const oldest = this.#verifiedRevocations.keys().next().value;
              if (oldest !== undefined) this.#verifiedRevocations.delete(oldest);
            }
            this.#verifiedRevocations.set(row.slot, {
              workload: row.workload,
              policyIdentityDigest: row.policyIdentityDigest,
              installation: row.installation,
              repositories: row.repositories,
              permissions: row.permissions,
              expiresAt: row.expiresAt,
              sealedToken,
              cacheUntil: Math.min(now + VERIFIED_REVOCATION_CACHE_TTL_MS, row.expiresAt),
            });
            earliestRemaining =
              earliestRemaining === null
                ? row.expiresAt
                : Math.min(earliestRemaining, row.expiresAt);
            continue;
          }
          due.push({
            source: 'sql',
            slot: row.slot,
            workload: row.workload,
            sealed: sealedParsed.data,
          });
          if (due.length >= MAX_REVOKES_PER_ALARM) {
            hitBudget = true;
            break scan;
          }
        }
        if (scanned < 1000) {
          phase = 'kv';
          kvAfter = undefined;
          if (pages >= MAX_REVOKE_PAGES_PER_ALARM) {
            const hasLegacy =
              [...this.ctx.storage.kv.list({ prefix: TOKEN_REVOKE_PREFIX, limit: 1 })].length > 0;
            if (hasLegacy) {
              hitBudget = true;
              lastCursor = `${SQL_CURSOR_PREFIX}${sqlAfter}`;
              break;
            }
            break;
          }
          continue;
        }
        if (pages >= MAX_REVOKE_PAGES_PER_ALARM) {
          hitBudget = true;
          break;
        }
        continue;
      }
      pages += 1;
      const stored = this.ctx.storage.kv.list<unknown>({
        prefix: TOKEN_REVOKE_PREFIX,
        limit: 1000,
        ...(kvAfter === undefined ? {} : { startAfter: kvAfter }),
      });
      let scanned = 0;
      for (const [key, value] of stored) {
        scanned += 1;
        kvAfter = key;
        lastCursor = key;
        const envelope = LegacySealedRevocationEnvelopeSchema.safeParse(value);
        if (!envelope.success) {
          this.ctx.storage.kv.delete(key);
          continue;
        }
        if (envelope.data.expiresAt !== undefined && envelope.data.expiresAt <= now) {
          this.ctx.storage.kv.delete(key);
          continue;
        }
        const parsed = SealedRevocationSchema.safeParse(value);
        if (!parsed.success) {
          // A malformed legacy sidecar can still carry a usable sealed token: fail closed and
          // revoke it rather than deleting unverified revocation material.
          const malformedCheck = now + TOKEN_REVOKE_CHECK_MS;
          nextCheck = nextCheck === null ? malformedCheck : Math.min(nextCheck, malformedCheck);
          due.push({
            source: 'kv',
            key,
            workload: envelope.data.workload ?? 'unknown',
            sealed: envelope.data.sealed,
          });
          if (due.length >= MAX_REVOKES_PER_ALARM) {
            hitBudget = true;
            break scan;
          }
          continue;
        }
        const entry = parsed.data;
        nextCheck =
          nextCheck === null ? now + TOKEN_REVOKE_CHECK_MS : Math.min(nextCheck, entry.expiresAt);
        if (
          await covered(
            entry.workload,
            entry.policyIdentityDigest,
            entry.installation,
            entry.repositories,
            entry.permissions
          )
        ) {
          earliestRemaining =
            earliestRemaining === null
              ? entry.expiresAt
              : Math.min(earliestRemaining, entry.expiresAt);
          continue;
        }
        due.push({
          source: 'kv',
          key,
          workload: entry.workload,
          sealed: entry.sealed,
        });
        if (due.length >= MAX_REVOKES_PER_ALARM) {
          hitBudget = true;
          break scan;
        }
      }
      if (scanned < 1000) break;
      if (pages >= MAX_REVOKE_PAGES_PER_ALARM) {
        hitBudget = true;
        break;
      }
    }
    if (hitBudget && lastCursor !== undefined) {
      this.ctx.storage.kv.put(TOKEN_REVOKE_CURSOR_KEY, lastCursor);
    }
    let rateLimited = false;
    let transientFailures = 0;
    let maxRetryAfterMs: number | null = null;
    if (due.length > 0) {
      // Resolve the key once, but await it per entry: a rejection stays a failed batch rather
      // than aborting cursor persistence, pruning, and rescheduling.
      const sealKey = this.#tokenSealKey();
      await Promise.all(
        due.map(async item => {
          const workload = item.workload;
          const sealed = item.sealed;
          let outcome: GithubTokenRevocation | null = null;
          try {
            const opened = z
              .strictObject({ token: z.string().min(1) })
              .safeParse(await openJson(await sealKey, sealed));
            if (opened.success) {
              outcome = await this.#github.revokeInstallationTokenWithOutcome(opened.data.token);
            }
          } catch (error) {
            console.error('sts: github app token grant-withdrawn revocation failed', {
              workload,
              reason: errorName(error),
            });
          }
          if (outcome === null) {
            failedRevocations += 1;
            console.warn('sts: github app token revoked; its grant was withdrawn or narrowed', {
              workload,
              revoked: false,
            });
            return;
          }
          if (outcome.status === 'revoked' || outcome.status === 'already_revoked') {
            console.warn('sts: github app token revoked; its grant was withdrawn or narrowed', {
              workload,
              revoked: true,
              ...(outcome.status === 'already_revoked' ? { alreadyRevoked: true } : {}),
            });
            // Both confirm the token is no longer accepted: clear the sealed material once.
            if (item.source === 'sql') clearSqlSealedToken(item.slot);
            else this.ctx.storage.kv.delete(item.key);
            return;
          }
          const rateLimit =
            outcome.cause === 'rate_limit' || outcome.cause === 'secondary_rate_limit';
          if (rateLimit) rateLimited = true;
          if (outcome.retryAfterMs !== null) {
            maxRetryAfterMs = Math.max(maxRetryAfterMs ?? 0, outcome.retryAfterMs);
          }
          const transient =
            rateLimit ||
            outcome.cause === 'transport' ||
            outcome.cause === 'relay_refused' ||
            (outcome.httpStatus !== null && outcome.httpStatus >= 500);
          if (transient) transientFailures += 1;
          failedRevocations += 1;
          console.warn('sts: github app token revoked; its grant was withdrawn or narrowed', {
            workload,
            revoked: false,
            httpStatus: outcome.httpStatus,
            cause: outcome.cause,
          });
          // One attempt per backoff window until expiry: failed material stays for the next sweep.
        })
      );
    }
    if (
      rateLimited ||
      maxRetryAfterMs !== null ||
      (due.length > 0 && transientFailures * 2 >= due.length)
    ) {
      return this.#recordRevocationBackoff(now, this.#readRevocationBackoff(), maxRetryAfterMs);
    }
    this.#clearExpiredRevocationBackoff(now);
    const activeBackoff = this.#readRevocationBackoff();
    if (activeBackoff !== null && now < activeBackoff.until) return activeBackoff.until;
    if (hitBudget) {
      this.#revokeSweepMemo = null;
      return now + 1_000;
    }
    this.ctx.storage.kv.delete(TOKEN_REVOKE_CURSOR_KEY);
    const clean =
      !resumedFromCursor &&
      !skippedCreating &&
      failedRevocations === 0 &&
      this.#revokeSweepGeneration === sweepGeneration;
    if (clean) {
      this.#revokeSweepMemo = { index, fingerprint, earliestExpiresAt: earliestRemaining };
      return earliestRemaining === null
        ? null
        : Math.min(now + TOKEN_REVOKE_CHECK_MS, earliestRemaining);
    }
    this.#revokeSweepMemo = null;
    return nextCheck;
  }

  readonly #alarmRuns = new AlarmRuns();

  alarm(): Promise<void> {
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  async #runAlarm(): Promise<void> {
    this.#alarm.clear();
    this.#servicingAlarm = true;
    try {
      const now = Date.now();
      let failed = false;
      try {
        await this.#audit.relay(this.#stream);
      } catch (error) {
        failed = true;
        console.warn('sts: github app token audit relay failed; rows stay for the next alarm', {
          reason: errorName(error),
        });
      }
      const checkAtBeforeSweep = this.#nextRevokeCheckAt;
      const sweepCheckAt = await this.#revokeWithdrawnTokens(now);
      const currentCheckAt = this.#nextRevokeCheckAt;
      // A concurrent mint may retain a token and record a fresh revocation backoff window while
      // the sweep awaited GitHub; never replace that window with the sweep's earlier result.
      const activeBackoff = this.#readRevocationBackoff();
      const concurrentCheckAt =
        currentCheckAt !== checkAtBeforeSweep && currentCheckAt !== sweepCheckAt
          ? currentCheckAt
          : null;
      const concurrentBackoffUntil =
        concurrentCheckAt !== null &&
        activeBackoff !== null &&
        activeBackoff.until > now &&
        concurrentCheckAt === activeBackoff.until
          ? concurrentCheckAt
          : null;
      // Any other concurrent mint check (its periodic revalidation) must not delay an earlier
      // sweep result, such as the cursor continuation after hitting the per-alarm revoke budget.
      const checkCandidates = [concurrentCheckAt, sweepCheckAt].filter(
        (at): at is number => at !== null
      );
      this.#nextRevokeCheckAt =
        concurrentBackoffUntil ??
        (checkCandidates.length === 0 ? null : Math.min(...checkCandidates));
      // A sealed token still within GitHub's lifetime keeps its row even past the hourly window;
      // only rows with no revocation material left are pruned.
      this.#db
        .delete(schema.githubAppToken)
        .where(
          and(
            lt(schema.githubAppToken.createdAt, now - GITHUB_APP_TOKEN_ROW_RETENTION_MS),
            isNull(schema.githubAppToken.sealedToken)
          )
        )
        .run();
      this.#audit.pruneIfDue(now);
      try {
        await this.#scheduleAlarm(Date.now(), failed, true);
        this.#alarmRecoveryNeeded = false;
      } catch (error) {
        this.#alarmRecoveryNeeded = true;
        throw error;
      }
    } finally {
      this.#servicingAlarm = false;
    }
  }

  /** Schedules the next alarm; a storage failure is logged and retried by the next call. */
  async #tryScheduleAlarm(now: number, failed: boolean): Promise<void> {
    try {
      await this.#scheduleAlarm(now, failed);
      this.#alarmRecoveryNeeded = false;
    } catch (error) {
      this.#alarmRecoveryNeeded = true;
      console.warn('sts: github app token alarm could not be scheduled', {
        reason: errorName(error),
      });
    }
  }

  async #scheduleAlarm(now: number, failed: boolean, fromAlarm = false): Promise<void> {
    // A failed mint row no audit row follows still needs an alarm at its prune deadline; the audit
    // log has none of its own then.
    const oldest = this.#db
      .select({ createdAt: schema.githubAppToken.createdAt })
      .from(schema.githubAppToken)
      .where(isNull(schema.githubAppToken.sealedToken))
      .orderBy(asc(schema.githubAppToken.createdAt))
      .limit(1)
      .get();
    if (this.#nextRevokeCheckAt === null) {
      const hasSealedSql =
        this.#db
          .select({ slot: schema.githubAppToken.slot })
          .from(schema.githubAppToken)
          .where(isNotNull(schema.githubAppToken.sealedToken))
          .limit(1)
          .get() !== undefined;
      const hasLegacySealed =
        [...this.ctx.storage.kv.list({ prefix: TOKEN_REVOKE_PREFIX, limit: 1 })].length > 0;
      if (hasSealedSql || hasLegacySealed) {
        // A cold instance with sealed tokens from an earlier one still owes their revalidation:
        // keep an active backoff, resume an interrupted sweep promptly, else check periodically.
        const storedBackoff = RevocationBackoffSchema.safeParse(
          this.ctx.storage.kv.get(TOKEN_REVOKE_BACKOFF_KEY)
        );
        if (storedBackoff.success && storedBackoff.data.until > now) {
          this.#nextRevokeCheckAt = storedBackoff.data.until;
        } else if (this.ctx.storage.kv.get(TOKEN_REVOKE_CURSOR_KEY) !== undefined) {
          this.#nextRevokeCheckAt = now + 1_000;
        } else {
          this.#nextRevokeCheckAt = now + TOKEN_REVOKE_CHECK_MS;
        }
      }
    }
    const candidates = [
      this.#nextRevokeCheckAt,
      this.#audit.nextAlarmAt(now, failed),
      // One past retention: the alarm deletes rows strictly older than the cutoff.
      oldest === undefined ? null : oldest.createdAt + GITHUB_APP_TOKEN_ROW_RETENTION_MS + 1,
      // An in-flight mint's pre-armed alarm must not be pushed back by a concurrent alarm.
      ...this.#creating.values(),
    ].filter((at): at is number => at !== null);
    if (candidates.length === 0) return;
    const target = Math.max(Math.min(...candidates), now + 1_000);
    const activeBackoff = this.#readRevocationBackoff();
    // An active revocation backoff is the only remaining work, so replace any stale earlier alarm
    // (for example one a concurrent mint scheduled for an audit row since cleared) rather than
    // leaving a wake inside the Retry-After window. Otherwise only bring an earlier concurrent
    // alarm forward, never push it back: a mint finishing while the handler awaits relay or
    // revocation may have scheduled its own wake sooner than this handler's later target.
    if (
      fromAlarm &&
      activeBackoff !== null &&
      now < activeBackoff.until &&
      target >= activeBackoff.until
    ) {
      await this.#alarm.replaceAt(target);
    } else {
      await this.#alarm.scheduleAt(target);
    }
  }
}
