import { DurableObject } from 'cloudflare:workers';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose';
import { z } from 'zod';
import migrations from '../../drizzle.signer/migrations';
import { loadOrCreateKey } from '../crypto/key-store';
import * as schema from '../db/signer-schema';
import { readConfig, type Env, type ManagerLoginClaims, type ManagerPrincipal } from '../env';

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
  principal: z.enum(['refresher', 'minting']).default('refresher'),
});
/** Callers may omit `principal`; the schema supplies the refresher's. */
type ManagerAssertionIdentity = z.input<typeof ManagerAssertionIdentitySchema>;

type SigningState = { key: CryptoKey; kid: string; jwks: ManagerJwks };

/** KV storage key of the signing key (see `crypto/key-store.ts`). */
const SIGNING_KEY_NAME = 'manager-signing-key';

const StoredSigningKeySchema = z.strictObject({
  kid: z.string().min(1),
  privateJwk: z.string().min(1),
  publicJwk: z.string().min(1),
});

/**
 * Holds the ECDSA P-256 key STS logs in to the manager with (design 4.2, 4.4). The key is generated
 * here and its private half never leaves this object; only the public half is served, at a key-set
 * URL of its own. It signs the login JWT of both manager identities: the refresher's, and the
 * deploy-token object's `minting` one (README "Cloudflare deploy tokens"). Only the signing and
 * JWKS RPCs are public; no caller reaches the signing key.
 */
export class SignerDO extends DurableObject<Env> {
  readonly #logins: Record<ManagerPrincipal, ManagerLoginClaims>;
  readonly #db: SignerDatabase;
  #signing: SigningState | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = readConfig(env);
    // Both logins from the first deploy that sets MINTING_MANAGER_IDENTITY_ID, before any deploy
    // switches the deploy-token read to it (README "Cloudflare deploy tokens").
    this.#logins = { refresher: config.manager.login, minting: config.minting.login };
    this.#db = drizzle(ctx.storage, { schema });
    void ctx.blockConcurrencyWhile(async () => {
      await migrate(this.#db, migrations);
      this.#signing = await this.#loadOrCreateKey();
    });
  }

  /** A login JWT for the refresher identity, with the exact claims it trusts. */
  async signManagerToken(): Promise<string> {
    const signing = this.#requireSigning();
    return await this.#managerJwt(signing, this.#logins.refresher)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${LOGIN_JWT_LIFETIME_SECONDS}s`)
      .sign(signing.key);
  }

  /** Identical claims on retries, even if the first result was signed and then lost. */
  async signManagerAssertion(identity: ManagerAssertionIdentity): Promise<string> {
    const { jti, issuedAt, principal } = ManagerAssertionIdentitySchema.parse(identity);
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - issuedAt) > MAX_ASSERTION_CLOCK_DRIFT_SECONDS) {
      throw new RangeError('manager assertion issuedAt is outside the signing window');
    }
    const signing = this.#requireSigning();
    return await this.#managerJwt(signing, this.#logins[principal])
      .setJti(jti)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + LOGIN_JWT_LIFETIME_SECONDS)
      .sign(signing.key);
  }

  async getJwks(): Promise<ManagerJwks> {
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
