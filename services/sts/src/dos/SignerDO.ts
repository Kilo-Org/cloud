import {
  MANAGER_LOGIN_ALGORITHM,
  MANAGER_LOGIN_JWT_LIFETIME_SECONDS,
  type ManagerJwks,
} from '@kilocode/sts-contracts';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose';
import { z } from 'zod';
import migrations from '../../drizzle.signer/migrations';
import { AlarmTracker } from '../audit/log';
import * as schema from '../db/signer-schema';
import { readConfig, type Env, type ManagerLoginClaims, type ManagerPrincipal } from '../env';
import {
  ManagerKeyRingSchema,
  adoptLegacyManagerKey,
  advanceManagerKeyRing,
  currentManagerKey,
  managerKeyRingDueAt,
  parseManagerPrivateJwk,
  publishedManagerJwks,
  type GeneratedManagerKey,
  type ManagerKeyRing,
} from '../tokens/manager-key-ring';
import { doCapabilityRefused } from './capability-auth';
import { AlarmRuns, ensureSchemaVersion } from './common';

export type { ManagerJwk, ManagerJwks } from '@kilocode/sts-contracts';

type SignerDatabase = DrizzleSqliteDODatabase<typeof schema>;

const MAX_ASSERTION_CLOCK_DRIFT_SECONDS = 5;

const ManagerAssertionIdentitySchema = z.strictObject({
  jti: z.uuid(),
  issuedAt: z.int().nonnegative(),
  /** The identity whose login claims the JWT carries; absent means the refresher's. */
  principal: z.enum(['refresher', 'minting', 'crud', 'dev-crud']).default('refresher'),
});
/** Callers may omit `principal`; the schema supplies the refresher's. */
type ManagerAssertionIdentity = z.input<typeof ManagerAssertionIdentitySchema>;

type SigningState = { key: CryptoKey; kid: string; jwks: ManagerJwks };

/** Legacy single-key KV storage key (adopted seamlessly into the ring on first load). */
const LEGACY_SIGNING_KEY_NAME = 'manager-signing-key';
/** KV storage key of the rotating ES256 key ring. */
const KEY_RING_NAME = 'manager-key-ring';

/**
 * The bundled schema version: one step per migration. A later deploy with a new migration bumps
 * it, so every object runs the migrator once more; an object already at it skips the migrator's
 * table reads and DDL on each cold start.
 */
const SCHEMA_VERSION = migrations.journal.entries.length;

const StoredSigningKeySchema = z.strictObject({
  kid: z.string().min(1),
  privateJwk: z.string().min(1),
  publicJwk: z.string().min(1),
});

/**
 * Holds the ECDSA P-256 key STS logs in to the manager with (design 4.2, 4.4). The key is generated
 * here and its private half never leaves this object; only the public half is served, at a key-set
 * URL of its own. It signs the login JWT of both manager identities: the refresher's, and the
 * mint objects' `minting` one (README "Cloudflare deploy tokens"). Only the signing and JWKS RPCs
 * are public; no caller reaches the signing key.
 */
export class SignerDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.getJwks);
    /* oxlint-enable typescript/unbound-method */
  }

  readonly #logins: Partial<Record<ManagerPrincipal, ManagerLoginClaims>>;
  readonly #db: SignerDatabase;
  readonly #alarm: AlarmTracker;
  readonly #environment: string;
  #ring: ManagerKeyRing = { keys: [] };
  #signing: SigningState | null = null;
  #advancing: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#environment = config.environment;
    this.#alarm = new AlarmTracker(ctx.storage);
    this.#logins = {
      refresher: config.manager.login,
      minting: config.minting.login,
      ...(config.crud === null ? {} : { crud: config.crud.login }),
      ...(config.devCrud === null ? {} : { 'dev-crud': config.devCrud.login }),
    };
    this.#db = drizzle(ctx.storage, { schema });
    void ctx.blockConcurrencyWhile(async () => {
      await Promise.all([this.#loadOrMigrateRing(), this.#ensureSchema()]);
    });
  }

  /** Identical claims on retries, even if the first result was signed and then lost. */
  async signManagerAssertion(
    identity: ManagerAssertionIdentity,
    capability?: string
  ): Promise<string> {
    if (
      await doCapabilityRefused(
        this.env,
        'SignerDO',
        'signManagerAssertion',
        this.#environment,
        capability
      )
    ) {
      throw new Error('sts do capability refused');
    }
    const { jti, issuedAt, principal } = ManagerAssertionIdentitySchema.parse(identity);
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - issuedAt) > MAX_ASSERTION_CLOCK_DRIFT_SECONDS) {
      throw new RangeError('manager assertion issuedAt is outside the signing window');
    }
    await this.#advanceIfDue();
    const signing = this.#requireSigning();
    const login = this.#logins[principal];
    if (login === undefined) throw new Error('manager principal is not configured');
    return await this.#managerJwt(signing, login)
      .setJti(jti)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + MANAGER_LOGIN_JWT_LIFETIME_SECONDS)
      .sign(signing.key);
  }

  async getJwks(capability?: string): Promise<ManagerJwks> {
    if (await doCapabilityRefused(this.env, 'SignerDO', 'getJwks', this.#environment, capability)) {
      throw new Error('sts do capability refused');
    }
    await this.#advanceIfDue();
    return this.#requireSigning().jwks;
  }

  readonly #alarmRuns = new AlarmRuns();

  alarm(): Promise<void> {
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  async #runAlarm(): Promise<void> {
    this.#alarm.clear();
    await this.#advanceIfDue();
    const dueAt = managerKeyRingDueAt(this.#ring);
    if (dueAt !== null) await this.#alarm.replaceAt(dueAt);
  }

  #managerJwt(signing: SigningState, login: ManagerLoginClaims): SignJWT {
    return new SignJWT({})
      .setProtectedHeader({ alg: MANAGER_LOGIN_ALGORITHM, kid: signing.kid, typ: 'JWT' })
      .setIssuer(login.issuer)
      .setAudience(login.audience)
      .setSubject(login.subject);
  }

  #requireSigning(): SigningState {
    if (this.#signing === null) throw new Error('signing key is not initialised');
    return this.#signing;
  }

  async #ensureSchema(): Promise<void> {
    await ensureSchemaVersion(this.ctx.storage, SCHEMA_VERSION, () =>
      migrate(this.#db, migrations)
    );
  }

  async #generateManagerKey(): Promise<GeneratedManagerKey> {
    const pair = await generateKeyPair(MANAGER_LOGIN_ALGORITHM, { extractable: true });
    const publicJwk = await exportJWK(pair.publicKey);
    return {
      kid: await calculateJwkThumbprint(publicJwk),
      privateJwk: JSON.stringify(await exportJWK(pair.privateKey)),
      publicJwk: JSON.stringify(publicJwk),
    };
  }

  async #loadOrMigrateRing(): Promise<void> {
    const now = Date.now();
    const storedRing: unknown = this.ctx.storage.kv.get(KEY_RING_NAME);
    if (storedRing !== undefined) {
      this.#ring = ManagerKeyRingSchema.parse(storedRing);
    } else {
      const legacyRaw: unknown = this.ctx.storage.kv.get(LEGACY_SIGNING_KEY_NAME);
      if (legacyRaw !== undefined) {
        const legacy = StoredSigningKeySchema.parse(legacyRaw);
        // Keep `manager-signing-key` while this adopted key remains `current` so a Worker rollback
        // reuses the same key without a JWKS cache mismatch; `#advanceRing` wipes it on retirement.
        this.#ring = adoptLegacyManagerKey(legacy, now);
        this.ctx.storage.kv.put(KEY_RING_NAME, this.#ring);
      }
    }
    await this.#advanceRing(now);
  }

  async #advanceIfDue(): Promise<void> {
    const dueAt = managerKeyRingDueAt(this.#ring);
    if (
      this.#signing !== null &&
      this.#ring.keys.length > 0 &&
      this.#signing.kid === currentManagerKey(this.#ring).kid &&
      dueAt !== null &&
      dueAt > Date.now()
    ) {
      return;
    }
    if (this.#advancing === null) {
      this.#advancing = this.#advanceRing(Date.now()).finally(() => {
        this.#advancing = null;
      });
    }
    await this.#advancing;
  }

  async #advanceRing(now: number): Promise<void> {
    const { ring, changed } = await advanceManagerKeyRing(this.#ring, now, () =>
      this.#generateManagerKey()
    );
    const current = currentManagerKey(ring);
    const jwks = publishedManagerJwks(ring);
    let nextSigning: SigningState;
    if (this.#signing?.kid !== current.kid) {
      const privateJwk = parseManagerPrivateJwk(current.privateJwk ?? '');
      const key = await importJWK(privateJwk, MANAGER_LOGIN_ALGORITHM, { extractable: false });
      if (!(key instanceof CryptoKey)) throw new Error('signing key did not import as a CryptoKey');
      nextSigning = { key, kid: current.kid, jwks };
    } else {
      nextSigning = { ...this.#signing, jwks };
    }
    if (changed) {
      this.ctx.storage.kv.put(KEY_RING_NAME, ring);
      this.#ring = ring;
    }
    // Once a rotated key replaces an adopted legacy key, wipe the legacy KV entry immediately so
    // retired private material never lingers in storage.
    const legacyRaw: unknown = this.ctx.storage.kv.get(LEGACY_SIGNING_KEY_NAME);
    if (legacyRaw !== undefined) {
      const legacy = StoredSigningKeySchema.safeParse(legacyRaw);
      if (!legacy.success || legacy.data.kid !== current.kid) {
        this.ctx.storage.kv.delete(LEGACY_SIGNING_KEY_NAME);
      }
    }
    this.#signing = nextSigning;
    const dueAt = managerKeyRingDueAt(this.#ring);
    if (dueAt !== null) await this.#alarm.scheduleAt(dueAt);
  }
}
