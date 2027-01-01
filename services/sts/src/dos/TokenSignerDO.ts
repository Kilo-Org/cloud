import {
  generateMlDsa87Key,
  isDurableObjectRetryDeadline,
  stubRetryForDeadline,
  withCallScope,
} from '@kilocode/worker-utils';
import { base64urlToBytes } from '@kilocode/worker-utils/base64url';
import {
  ACCESS_TOKEN_ALGORITHM,
  ACCESS_TOKEN_TYPE,
  AUDIT_BATCH_MAX_EVENTS,
  MintRequestSchema,
  SERVICE_TOKEN_LIFETIME_SECONDS,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
  STS_SCOPE_REGISTRY,
  StsEnvironmentSchema,
  WorkloadNameSchema,
  isRegisteredStsScope,
  serviceSubject,
  type IssuedToken,
  type MintRequest,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { importJWK, SignJWT } from 'jose';
import { z } from 'zod';
import migrations from '../../drizzle.token-signer/migrations';
import { tokenIssuedEvent, tokenKeyRevokedEvent, tokenKeyRotatedEvent } from '../audit/events';
import { AlarmTracker, AuditLog } from '../audit/log';
import {
  MIN_TOKEN_LIFETIME_SECONDS,
  RELAY_DELAY_MS,
  RELAY_RETRY_MS,
  STS_INTERNAL_IDENTITY,
  TOKEN_AUDIT_PRUNE_INTERVAL_MS,
  TOKEN_AUDIT_RETENTION_MS,
  TOKEN_KEY_SET_NOTIFY_DEADLINE_MS,
  TOKEN_SIGNER_SHARDS,
} from '../constants';
import * as schema from '../db/token-signer-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { policyIndex } from '../policy';
import { mintPolicyIdentityDigest, policyMembershipSets, type PolicyIndex } from '../policy/load';
import {
  advanceKeyRing,
  hasPrivateKey,
  keyRingDueAt,
  keepLatestSignedExp,
  publishedKeys,
  readStoredKeyRing,
  readStoredTombstones,
  recordSignedExp,
  type ActiveTokenKey,
  type GeneratedKey,
  type KeyRing,
  type KeyTombstone,
  type TokenJwk,
} from '../tokens/key-ring';
import { doCapabilityRefused, mintDoCapability } from './capability-auth';
import { AlarmRuns, ensureSchemaVersion, errorName } from './common';
import { getTokenKeySetStub, getTokenSignerId, tokenSignerObjectName } from './stubs';

type RelayResult = 'full' | 'done' | 'failed';

/** KV storage key of the key ring (see `crypto/key-store.ts`). */
const KEY_RING_NAME = 'token-key-ring';
/** Pruned-key tombstones live apart from the ring value, whose shape a rollback must still parse. */
const KEY_TOMBSTONES_NAME = 'token-key-tombstones';
/** Persisted relay retry backoff deadline so DO eviction/restart does not shorten failure backoff. */
const RELAY_NEXT_AT_KEY = 'audit-relay-next-at';

type TokenSignRequestBase = {
  environment: string;
  /** The source attestation's `exp` in seconds, or null for a worker binding (no attestation). */
  attestationExp: number | null;
  request: MintRequest;
};

/** What STS asks the signer for, after its policy check allowed every listed token. */
export type TokenSignRequest =
  | (TokenSignRequestBase & {
      workload: typeof STS_INTERNAL_WORKLOAD;
      identity: typeof STS_INTERNAL_IDENTITY;
      policyIdentityDigest?: undefined;
    })
  | (TokenSignRequestBase & {
      workload: string;
      /** Digest of the policy that admitted this caller; required for every policy-backed workload. */
      policyIdentityDigest: string;
      /** How the caller proved its identity: `worker-binding` or the OIDC provider. */
      identity: string;
    });

const TokenSignRequestSchema = z.strictObject({
  environment: StsEnvironmentSchema,
  workload: WorkloadNameSchema,
  policyIdentityDigest: z.string().length(43).optional(),
  identity: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  attestationExp: z.number().int().positive().nullable(),
  request: MintRequestSchema,
});

export type TokenSignResult =
  /** One token per requested entry, in request order, and their audit row committed. */
  | { status: 'signed'; tokens: IssuedToken[] }
  /** The attestation's `exp` leaves under `MIN_TOKEN_LIFETIME_SECONDS`; nothing was signed. */
  | { status: 'attestation_expiring' }
  /** Nothing was signed or nothing returned: the audit append failed, or the call was misaddressed. */
  | { status: 'unavailable' };

export type TokenJwks = { keys: TokenJwk[] };

/**
 * Step 2b CNSA 2.0 keygen flip: generate a fresh `ML-DSA-87` (`AKP`, RFC 9964) key for all new
 * rotations. Existing active `Ed25519` keys continue signing until the next scheduled rotation
 * promotes the pre-published `ML-DSA-87` `next` key, and remain in JWKS through full token drain.
 */
async function generateTokenKey(): Promise<GeneratedKey> {
  const { privateJwk, thumbprint } = await generateMlDsa87Key();
  return {
    kid: thumbprint,
    alg: 'ML-DSA-87',
    priv: privateJwk.priv,
    pub: privateJwk.pub,
  };
}

/**
 * One shard of the environment's token signers (`TOKEN_SIGNER_SHARDS`): its own service-token key
 * ring and its `sts:<environment>:tokens:<shard>` audit stream (design 5.7, 6.1). STS picks a shard
 * per call, so any shard signs for any workload. A mint signs every token of the call and appends
 * one audit row listing them before it returns; a failed append returns no token. Relayed rows
 * are deleted after `TOKEN_AUDIT_RETENTION_MS`, so the table stays bounded at any call rate.
 * Rotation runs on this object's alarm and, should the alarm be late, at the start of the next
 * call, so no cron is involved. Callers do not retry a mint: a retry after a committed append
 * would audit tokens the caller never got. A stub can call every prototype method, so everything
 * but `mint`, `getJwks` and `alarm` is ECMAScript-private: no caller reaches the key ring.
 */
export class TokenSignerDO extends DurableObject<Env> {
  readonly #config: StsConfig;
  readonly #alarm: AlarmTracker;
  readonly #audit: AuditLog;
  readonly #stream: string;
  readonly #shard: number;
  #ring: KeyRing = { keys: [] };
  #tombstones: KeyTombstone[] = [];
  /** Non-extractable signing keys by kid, imported once per instance. */
  readonly #signingKeys = new Map<string, CryptoKey>();
  #advancing: Promise<void> | null = null;
  #needsAlarm = true;
  #servicingAlarm = false;
  #relayRetryAt = 0;
  /** The note of the latest change, while it is in flight; `getJwks` answers only after it. */
  #notifying: Promise<void> | null = null;
  /** The policies and scope registry each mint is re-checked against (a subclass may swap them). */
  readonly #policies: PolicyIndex;
  readonly #scopes: StsScopeRegistry;

  /** The deployed policies; the local dev stack's subclass serves its local policies instead. */
  static readonly policies: PolicyIndex = policyIndex;
  /** The deployed scope registry; the local dev stack's subclass adds its local scopes. */
  static readonly scopes: StsScopeRegistry = STS_SCOPE_REGISTRY;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#alarm = new AlarmTracker(ctx.storage);
    this.#policies = new.target.policies;
    this.#scopes = new.target.scopes;
    const config = readConfig(env);
    this.#config = config;
    let shard = 0;
    while (shard < TOKEN_SIGNER_SHARDS && !ctx.id.equals(getTokenSignerId(env, config, shard))) {
      shard += 1;
    }
    // Addressed by a name that is no shard of this environment: every call fails.
    if (shard === TOKEN_SIGNER_SHARDS) throw new Error('token signer addressed by an unknown name');
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE, {
      retentionMs: TOKEN_AUDIT_RETENTION_MS,
      pruneIntervalMs: TOKEN_AUDIT_PRUNE_INTERVAL_MS,
    });
    this.#stream = `sts:${config.environment}:tokens:${shard}`;
    this.#shard = shard;
    const stored: unknown = ctx.storage.kv.get(KEY_RING_NAME);
    if (stored !== undefined) {
      const { ring, cleaned } = readStoredKeyRing(stored);
      // Stored with a retired key's private key by an earlier build: remove it from storage now.
      if (cleaned) ctx.storage.kv.put(KEY_RING_NAME, ring);
      this.#ring = ring;
    }
    this.#tombstones = readStoredTombstones(ctx.storage.kv.get(KEY_TOMBSTONES_NAME));
    const storedRetryAt = ctx.storage.kv.get<number>(RELAY_NEXT_AT_KEY);
    if (typeof storedRetryAt === 'number' && Number.isFinite(storedRetryAt)) {
      this.#relayRetryAt = storedRetryAt;
    }
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, () =>
        migrate(drizzle(ctx.storage, { schema }), migrations)
      );
      const unrelayed = this.#audit.unrelayedCount();
      if (unrelayed > 0) {
        const now = Date.now();
        const base = now + (unrelayed >= TokenSignerDO.maxUnrelayedRows ? 1_000 : RELAY_DELAY_MS);
        const activeRetry = this.#activeRelayRetryAt(now);
        try {
          await this.#alarm.scheduleAt(
            activeRetry !== undefined ? Math.max(base, activeRetry) : base
          );
        } catch (error) {
          console.warn('sts: relay alarm could not be set', { reason: errorName(error) });
        }
      }
    });
  }
  /** Test-only policy index override; replaces `policies` when set. */
  static policyIndexOverride: PolicyIndex | null = null;
  /** Test-only scope registry override; replaces `scopes` when set. */
  static scopeRegistryOverride: StsScopeRegistry | null = null;
  /**
   * Backpressure cap on unrelayed audit rows per signer shard before refusing mints: about 20
   * minutes of a shard's peak 211 rows/s, far below what a Durable Object holds.
   */
  static maxUnrelayedRows = 250_000;

  async mint(raw: TokenSignRequest, capability?: string): Promise<TokenSignResult> {
    if (
      await doCapabilityRefused(
        this.env,
        'TokenSignerDO',
        'mint',
        tokenSignerObjectName(this.#config, this.#shard),
        capability
      )
    ) {
      return { status: 'unavailable' };
    }
    const input = TokenSignRequestSchema.parse(raw);
    if (input.environment !== this.#config.environment) {
      // Meant for another environment: refuse rather than sign for it.
      return { status: 'unavailable' };
    }
    // Re-evaluate each requested `{audience, scope}` against this DO's own compiled policy index
    // so a draining HTTP isolate after a grant-removal deploy cannot keep minting withdrawn scopes.
    // STS's own relay token has no policy file: only STS objects call the signer with the
    // `sts-internal` identity, and that identity may mint the relay scope alone.
    if (input.workload === STS_INTERNAL_WORKLOAD && input.identity === STS_INTERNAL_IDENTITY) {
      const relayOnly =
        input.policyIdentityDigest === undefined &&
        input.request.tokens.every(
          entry =>
            entry.audience === STS_GITHUB_APP_RELAY_STS_MINT.audience &&
            entry.scope === STS_GITHUB_APP_RELAY_STS_MINT.scope
        );
      if (!relayOnly) return { status: 'unavailable' };
    } else {
      const activePolicies = TokenSignerDO.policyIndexOverride ?? this.#policies;
      const activeScopes = TokenSignerDO.scopeRegistryOverride ?? this.#scopes;
      // `get` answers the policy as this environment applies it (its environment grants merged).
      const policy = activePolicies.get(this.#config.environment, input.workload);
      if (
        policy === null ||
        input.policyIdentityDigest === undefined ||
        input.policyIdentityDigest !== (await mintPolicyIdentityDigest(policy))
      ) {
        return { status: 'unavailable' };
      }
      // Membership sets precomputed on the cached effective policy view (`policyMembershipSets`):
      // O(1) per requested token with no per-mint allocation, and still validated here against
      // this signer's own policy index on every mint.
      const membership = policyMembershipSets(policy);
      const granted = input.request.tokens.every(
        entry =>
          isRegisteredStsScope(entry.audience, entry.scope, activeScopes) &&
          membership.audiences.has(entry.audience) &&
          membership.scopes.has(entry.scope)
      );
      if (!granted) return { status: 'unavailable' };
    }
    if (this.#audit.unrelayedCount() >= TokenSignerDO.maxUnrelayedRows) {
      this.ctx.waitUntil(this.#scheduleRelay(true));
      return { status: 'unavailable' };
    }
    await this.#advanceIfDue();
    const issuedAt = Math.floor(Date.now() / 1000);
    const lifetimeCap = issuedAt + SERVICE_TOKEN_LIFETIME_SECONDS;
    const expiresAt =
      input.attestationExp === null ? lifetimeCap : Math.min(lifetimeCap, input.attestationExp);
    if (expiresAt - issuedAt < MIN_TOKEN_LIFETIME_SECONDS) {
      if (this.#needsAlarm && !this.#servicingAlarm) await this.#scheduleAlarm(Date.now());
      return { status: 'attestation_expiring' };
    }

    const key = this.#currentKey();
    if (this.#needsAlarm && !this.#servicingAlarm) await this.#scheduleAlarm(Date.now());
    const signingKey = await this.#signingKey(key);
    const tokens = await Promise.all(
      input.request.tokens.map(async ({ audience, scope }): Promise<IssuedToken> => {
        const jti = crypto.randomUUID();
        const token = await new SignJWT({
          client_id: input.workload,
          req: input.workload,
          env: this.#config.environment,
          scope,
          ...(input.request.dpopJkt !== undefined ? { cnf: { jkt: input.request.dpopJkt } } : {}),
        })
          .setProtectedHeader({
            alg: 'alg' in key ? key.alg : ACCESS_TOKEN_ALGORITHM,
            typ: ACCESS_TOKEN_TYPE,
            kid: key.kid,
          })
          .setIssuer(this.#config.issuer)
          .setSubject(serviceSubject(input.workload))
          .setAudience(audience)
          .setJti(jti)
          .setIssuedAt(issuedAt)
          .setExpirationTime(expiresAt)
          .sign(signingKey);
        return { status: 'issued', audience, scope, token, jti, expiresAt };
      })
    );

    try {
      await this.#audit.append(
        this.#stream,
        tokenIssuedEvent({
          environment: this.#config.environment,
          workload: input.workload,
          identity: input.identity,
          kid: key.kid,
          issuedAt,
          expiresAt,
          attestationCapped: expiresAt < lifetimeCap,
          tokens,
        })
      );
    } catch (error) {
      console.error('sts: token audit append failed; no token is returned', {
        workload: input.workload,
        reason: errorName(error),
      });
      return { status: 'unavailable' };
    }
    // A mint suspended through this key's removal must not return a token without a public key.
    if (!this.#ring.keys.some(candidate => candidate.kid === key.kid)) {
      return { status: 'unavailable' };
    }
    // In the same output gate as the audit row: the retired key stays published past this exp.
    if (recordSignedExp(this.#ring, key.kid, expiresAt)) {
      this.ctx.storage.kv.put(KEY_RING_NAME, this.#ring);
    }
    // Off the mint return path, after the audit commit: `#scheduleRelay` catches its own
    // errors, so the `waitUntil` promise never rejects unhandled.
    this.ctx.waitUntil(this.#scheduleRelay());
    return { status: 'signed', tokens };
  }

  /**
   * Next, current and retired-in-grace public keys; never private material. Waits for an
   * in-flight change note first, so the key-set object counts a change of this shard before it
   * sees an answer that holds it (its build-race check relies on that order).
   */
  async getJwks(capability?: string): Promise<TokenJwks> {
    if (
      await doCapabilityRefused(
        this.env,
        'TokenSignerDO',
        'getJwks',
        tokenSignerObjectName(this.#config, this.#shard),
        capability
      )
    ) {
      throw new Error('sts do capability refused');
    }
    await this.#advanceIfDue();
    if (this.#needsAlarm && !this.#servicingAlarm) await this.#scheduleAlarm(Date.now());
    while (this.#notifying !== null) await this.#notifying;
    return { keys: publishedKeys(this.#ring) };
  }

  readonly #alarmRuns = new AlarmRuns();

  alarm(): Promise<void> {
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  async #runAlarm(): Promise<void> {
    this.#alarm.clear();
    let relay: RelayResult;
    this.#servicingAlarm = true;
    try {
      const now = Date.now();
      await this.#advanceIfDue();
      try {
        // Cold rows need schema validation. Yield to mints after one page, even on a restart
        // with a large backlog. Only queue acceptance moves the durable relay watermark.
        const sent = await this.#audit.relay(this.#stream, { maxBatches: 1 });
        relay = sent === AUDIT_BATCH_MAX_EVENTS ? 'full' : 'done';
      } catch (error) {
        relay = 'failed';
        console.warn('sts: token audit relay failed; rows stay for the next alarm', {
          reason: errorName(error),
        });
      }
      this.#audit.pruneIfDue(now);
    } finally {
      this.#servicingAlarm = false;
    }
    const endNow = Date.now();
    if (relay === 'failed') {
      const retryAt = endNow + RELAY_RETRY_MS;
      this.#relayRetryAt = retryAt;
      this.ctx.storage.kv.put(RELAY_NEXT_AT_KEY, retryAt);
    } else if (this.#relayRetryAt !== 0) {
      this.#relayRetryAt = 0;
      this.ctx.storage.kv.delete(RELAY_NEXT_AT_KEY);
    }
    await this.#scheduleAlarm(endNow, relay);
  }

  #currentKey(): ActiveTokenKey {
    const current = this.#ring.keys.find((key): key is ActiveTokenKey => key.state === 'current');
    if (current === undefined) throw new Error('the token key ring has no current key');
    return current;
  }

  async #signingKey(key: ActiveTokenKey): Promise<CryptoKey> {
    const cached = this.#signingKeys.get(key.kid);
    if (cached !== undefined) return cached;
    let imported: CryptoKey;
    if ('alg' in key) {
      const parsed = await importJWK(
        { kty: 'AKP', alg: 'ML-DSA-87', pub: key.pub, priv: key.priv },
        'ML-DSA-87',
        { extractable: false }
      );
      if (!(parsed instanceof CryptoKey)) {
        throw new Error('ML-DSA-87 signing key did not import as a CryptoKey');
      }
      imported = parsed;
    } else {
      imported = await crypto.subtle.importKey(
        'pkcs8',
        new Uint8Array(base64urlToBytes(key.pkcs8)),
        { name: 'Ed25519' },
        false,
        ['sign']
      );
    }
    if (this.#currentKey().kid === key.kid) this.#signingKeys.set(key.kid, imported);
    return imported;
  }

  /** Only callers that need the ring wait for its local transition; no request-wide gate. */
  async #advanceIfDue(): Promise<void> {
    for (;;) {
      if (this.#advancing === null) {
        const now = Date.now();
        if (keyRingDueAt(this.#ring, this.#config.revokedTokenKids, now, this.#tombstones) > now)
          return;
        this.#advancing = this.#advance(now).finally(() => {
          this.#advancing = null;
        });
      }
      await this.#advancing;
    }
  }

  #startKeySetNotification(): void {
    const notifying = this.#notifyKeySet().finally(() => {
      if (this.#notifying === notifying) this.#notifying = null;
    });
    this.#notifying = notifying;
    this.ctx.waitUntil(notifying);
  }

  /**
   * Tells the key-set object the published keys changed, so it rebuilds its documents before the
   * next read instead of serving them to their expiry. A call that fails or runs past its deadline
   * is only logged: the documents then expire on their own, `TOKEN_JWKS_CACHE_MS` after their
   * build.
   */
  async #notifyKeySet(): Promise<void> {
    const deadlineAt = Date.now() + TOKEN_KEY_SET_NOTIFY_DEADLINE_MS;
    try {
      // Repeated invalidation only marks documents stale; it cannot publish or extend a key.
      await withCallScope({ deadlineAt }, async () => {
        const result = await getTokenKeySetStub(this.env, this.#config, {
          retry: stubRetryForDeadline(deadlineAt),
        }).invalidate(
          this.#shard,
          await mintDoCapability(this.env, 'TokenKeySetDO', 'invalidate', this.#config.environment)
        );
        if (!result.ok) throw new Error(`sts do capability refused: ${result.reason}`);
      });
    } catch (error) {
      const deadline = isDurableObjectRetryDeadline(error);
      console.warn(
        'sts: token key set not told of a ring change; its document expires on its own',
        {
          outcome: deadline ? 'deadline' : 'failed',
          reason: deadline ? 'none' : errorName(error),
        }
      );
    }
  }

  /** Commits the resulting ring and its audit rows together, then notifies outside storage. */
  async #advance(now: number): Promise<void> {
    const result = await advanceKeyRing(this.#ring, {
      now,
      revokedKids: this.#config.revokedTokenKids,
      generate: generateTokenKey,
      tombstones: this.#tombstones,
    });
    if (result.changes.length === 0 && result.revocations.length === 0) return;
    const { environment } = this.#config;
    const append = await this.#audit.prepareAppend(this.#stream, [
      ...result.revocations.map(revocation => tokenKeyRevokedEvent({ environment, revocation })),
      ...result.changes.map(change => tokenKeyRotatedEvent({ environment, change })),
    ]);
    // A mint already past its key read can record a later exp during preparation. If that was
    // a removal candidate, rebuild the transition from the updated ring before committing it.
    if (
      result.changes.some(
        change =>
          change.change === 'removed' &&
          this.#ring.keys.some(key => key.kid === change.kid && key.maxExp > change.lastTokenExp)
      )
    ) {
      return;
    }
    keepLatestSignedExp(result.ring, this.#ring);
    this.ctx.storage.transactionSync(() => {
      append();
      this.ctx.storage.kv.put(KEY_RING_NAME, result.ring);
      this.ctx.storage.kv.put(KEY_TOMBSTONES_NAME, result.tombstones);
    });
    this.#ring = result.ring;
    this.#tombstones = result.tombstones;
    this.#needsAlarm = true;
    for (const kid of this.#signingKeys.keys()) {
      if (!result.ring.keys.some(key => key.kid === kid && hasPrivateKey(key))) {
        this.#signingKeys.delete(kid);
      }
    }
    for (const revocation of result.revocations) {
      console.warn('sts: token-signing key removed in an emergency', { ...revocation });
    }
    this.#startKeySetNotification();
  }

  #activeRelayRetryAt(now: number): number | undefined {
    return this.#relayRetryAt > now && this.#relayRetryAt <= now + RELAY_RETRY_MS
      ? this.#relayRetryAt
      : undefined;
  }

  /** Sets the relay alarm unless one is already due sooner or a relay retry backoff is active. */
  async #scheduleRelay(urgent = false): Promise<void> {
    // The running alarm will check the audit rows and choose the next wake with its relay result.
    if (this.#servicingAlarm) return;
    try {
      const now = Date.now();
      const target = now + (urgent ? 1_000 : RELAY_DELAY_MS);
      const activeRetry = this.#activeRelayRetryAt(now);
      await this.#alarm.scheduleAt(
        activeRetry !== undefined ? Math.max(target, activeRetry) : target
      );
    } catch (error) {
      // The row is committed; the next mint or alarm relays it.
      console.warn('sts: relay alarm could not be set', { reason: errorName(error) });
    }
  }

  /**
   * The earliest of: the next ring change, a relay of unsent rows, the next prune. From the
   * alarm itself the next wake replaces the firing one; from `mint()`/`getJwks()`
   * it only ever brings a persisted alarm forward, so a cold start never pushes an earlier
   * relay alarm later.
   */
  async #scheduleAlarm(now: number, relay?: RelayResult): Promise<void> {
    const ring = this.#ring;
    // At peak a shard writes 211 rows/s. Drain full pages at the one-second alarm floor,
    // not the normal 30s batching delay, or a busy signer would hit the backpressure cap.
    const rawAuditAt =
      relay === 'full' && this.#audit.unrelayedCount() > 0
        ? now + 1_000
        : this.#audit.nextAlarmAt(now, relay === 'failed');
    const activeRetry = relay === 'failed' ? undefined : this.#activeRelayRetryAt(now);
    const auditAt =
      rawAuditAt !== null && activeRetry !== undefined
        ? Math.max(rawAuditAt, activeRetry)
        : rawAuditAt;
    const target = keyRingDueAt(ring, this.#config.revokedTokenKids, now, this.#tombstones);
    const at = Math.max(auditAt === null ? target : Math.min(target, auditAt), now + 1_000);
    if (relay !== undefined) await this.#alarm.replaceAt(at);
    else await this.#alarm.scheduleAt(at);
    if (this.#ring === ring) this.#needsAlarm = false;
  }
}
