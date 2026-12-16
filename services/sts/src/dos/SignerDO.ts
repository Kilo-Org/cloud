import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose';
import { z } from 'zod';
import migrations from '../../drizzle.signer/migrations';
import { loadOrCreateKey } from '../crypto/key-store';
import * as schema from '../db/signer-schema';
import { readConfig, type Env, type ManagerLoginClaims, type ManagerPrincipal } from '../env';
import { doCapabilityRefused } from './capability-auth';
import { ensureSchemaVersion } from './common';

type SignerDatabase = DrizzleSqliteDODatabase<typeof schema>;

const PublicJwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().min(1),
  y: z.string().min(1),
});

const PrivateJwkSchema = PublicJwkSchema.extend({ d: z.string().min(1) });

export type ManagerJwk = {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
  alg: 'ES256';
  use: 'sig';
};

export type ManagerJwks = { keys: ManagerJwk[] };

/**
 * ES256, because Infisical JWT Auth documents RSA and ECDSA keys
 * (https://infisical.com/docs/documentation/platform/identities/jwt-auth).
 */
const ALGORITHM = 'ES256';

/** Infisical checks the JWT once, at login; a short life limits a leaked login JWT. */
const LOGIN_JWT_LIFETIME_SECONDS = 120;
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

/** KV storage key of the signing key (see `crypto/key-store.ts`). */
const SIGNING_KEY_NAME = 'manager-signing-key';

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
  readonly #environment: string;
  #signing: SigningState | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    this.#environment = config.environment;
    this.#logins = {
      refresher: config.manager.login,
      minting: config.minting.login,
      ...(config.crud === null ? {} : { crud: config.crud.login }),
      ...(config.devCrud === null ? {} : { 'dev-crud': config.devCrud.login }),
    };
    this.#db = drizzle(ctx.storage, { schema });
    void ctx.blockConcurrencyWhile(async () => {
      // Signing needs no SQL table, so a cold start waits for the slower of the key read and the
      // schema check, not for both: a request arriving after a hibernation must not spend the
      // caller's assertion deadline on migrations it already ran.
      const [signing] = await Promise.all([this.#loadOrCreateKey(), this.#ensureSchema()]);
      this.#signing = signing;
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
    const signing = this.#requireSigning();
    const login = this.#logins[principal];
    if (login === undefined) throw new Error('manager principal is not configured');
    return await this.#managerJwt(signing, login)
      .setJti(jti)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + LOGIN_JWT_LIFETIME_SECONDS)
      .sign(signing.key);
  }

  async getJwks(capability?: string): Promise<ManagerJwks> {
    if (await doCapabilityRefused(this.env, 'SignerDO', 'getJwks', this.#environment, capability)) {
      throw new Error('sts do capability refused');
    }
    return this.#requireSigning().jwks;
  }

  #managerJwt(signing: SigningState, login: ManagerLoginClaims): SignJWT {
    return new SignJWT({})
      .setProtectedHeader({ alg: ALGORITHM, kid: signing.kid, typ: 'JWT' })
      .setIssuer(login.issuer)
      .setAudience(login.audience)
      .setSubject(login.subject);
  }

  #requireSigning(): SigningState {
    if (this.#signing === null) throw new Error('signing key is not initialised');
    return this.#signing;
  }

  /**
   * Runs the bundled migrations unless this object already holds them, then records the version.
   * A missing or unreadable marker runs them, so a wiped object, or one created by a build before
   * the marker, migrates as it did before; the marker is an optimization, never a precondition.
   */
  async #ensureSchema(): Promise<void> {
    await ensureSchemaVersion(this.ctx.storage, SCHEMA_VERSION, () =>
      migrate(this.#db, migrations)
    );
  }

  async #loadOrCreateKey(): Promise<SigningState> {
    const stored = await loadOrCreateKey({
      storage: this.ctx.storage,
      name: SIGNING_KEY_NAME,
      schema: StoredSigningKeySchema,
      create: async () => {
        // Generated extractable only so the private JWK can be stored in this object's own
        // storage; the key used for signing is re-imported non-extractable.
        const pair = await generateKeyPair(ALGORITHM, { extractable: true });
        const publicJwk = await exportJWK(pair.publicKey);
        return {
          kid: await calculateJwkThumbprint(publicJwk),
          privateJwk: JSON.stringify(await exportJWK(pair.privateKey)),
          publicJwk: JSON.stringify(publicJwk),
        };
      },
    });
    return await this.#adoptKey(stored.kid, stored.privateJwk, stored.publicJwk);
  }

  async #adoptKey(
    kid: string,
    privateJwkJson: string,
    publicJwkJson: string
  ): Promise<SigningState> {
    const privateJwk = PrivateJwkSchema.parse(JSON.parse(privateJwkJson));
    const publicJwk = PublicJwkSchema.parse(JSON.parse(publicJwkJson));
    const key = await importJWK(privateJwk, ALGORITHM, { extractable: false });
    if (!(key instanceof CryptoKey)) throw new Error('signing key did not import as a CryptoKey');
    return {
      key,
      kid,
      jwks: {
        keys: [
          {
            kty: publicJwk.kty,
            crv: publicJwk.crv,
            x: publicJwk.x,
            y: publicJwk.y,
            kid,
            alg: ALGORITHM,
            use: 'sig',
          },
        ],
      },
    };
  }
}
