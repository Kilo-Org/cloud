import { Buffer } from 'node:buffer';
import {
  UTS_CLIENT_ATTESTATION_HEADERS,
  UTS_CLIENT_ATTESTATION_POP_TYP,
  UTS_CLIENT_ATTESTATION_TYP,
} from '@kilocode/uts-contracts';
import {
  type JWTPayload,
  type JWTVerifyGetKey,
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
} from 'jose';
import { z } from 'zod';
import type { JtiUse } from '../bff/client-auth';
import { sha256 } from '../token/credentials';

/**
 * OAuth 2.0 Attestation-Based Client Authentication
 * (draft-ietf-oauth-attestation-based-client-auth-11): a Client Attestation JWT, signed by an
 * attester UTS trusts, binds `client_id` (`sub`) to an instance key (`cnf.jwk`); the PoP JWT,
 * signed by that key, proves possession for this authorization server (`aud`) right now (`iat`)
 * and carries a single-use `jti` (returned as `jtiUse` for consumption in `uts.dpop_proofs`).
 * The existing `UTS_ATTESTATION_PARAMS` form-parameter path stays the mobile gate; this module
 * verifies the header pair and optional stateless challenge.
 */

/** The JWS algorithms UTS accepts on both JWTs, as the metadata publishes them. */
export const CLIENT_ATTESTATION_ALGORITHMS = ['EdDSA', 'ES256'];
/** How old a PoP `iat` may be, and how far ahead a skewed clock may put it. */
export const CLIENT_ATTESTATION_POP_MAX_AGE_SECONDS = 300;
const CLOCK_TOLERANCE_SECONDS = 30;
/** Extra ledger retention margin past `iat + maxTokenAge + skew` to cover Worker/DB clock drift. */
const CLIENT_ATTESTATION_POP_REPLAY_MARGIN_SECONDS = 60;

const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'] as const;

const PublicJwkSchema = z
  .object({ kty: z.enum(['OKP', 'EC']), crv: z.string(), x: z.string() })
  .catchall(z.unknown())
  .refine(jwk => PRIVATE_JWK_MEMBERS.every(member => !(member in jwk)), {
    message: 'cnf.jwk carries private key material',
  });

const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;

/** One public attester key: Ed25519 for `EdDSA` or P-256 for `ES256`, with its `kid`. */
const AttesterKeySchema = z.discriminatedUnion('kty', [
  z.strictObject({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    alg: z.literal('EdDSA'),
    use: z.literal('sig').optional(),
    kid: z.string().min(1).max(128),
    x: z.string().regex(BASE64URL_32_BYTES),
  }),
  z.strictObject({
    kty: z.literal('EC'),
    crv: z.literal('P-256'),
    alg: z.literal('ES256'),
    use: z.literal('sig').optional(),
    kid: z.string().min(1).max(128),
    x: z.string().regex(BASE64URL_32_BYTES),
    y: z.string().regex(BASE64URL_32_BYTES),
  }),
]);

/**
 * `UTS_CLIENT_ATTESTERS`: a JSON object from each trusted attester's `iss` to its public JWKS
 * (`{"keys":[…]}`, one or two keys with distinct `kid`s for rotation). Unset keeps
 * attestation-based client authentication off; a value that breaks a rule keeps it off too.
 */
const ClientAttestersSchema = z
  .record(
    z.string().url(),
    z.strictObject({
      keys: z
        .array(AttesterKeySchema)
        .min(1)
        .max(2)
        .refine(keys => new Set(keys.map(key => key.kid)).size === keys.length, {
          message: 'attester key ids must be distinct',
        }),
    })
  )
  .refine(attesters => Object.keys(attesters).length > 0, { message: 'no attester' });

export type ClientAttesters =
  | { status: 'unconfigured' }
  | { status: 'invalid' }
  | { status: 'ready'; keyOf: (iss: string) => JWTVerifyGetKey | null };

function parseAttesters(raw: string): ClientAttesters {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  const parsed = ClientAttestersSchema.safeParse(json);
  if (!parsed.success) {
    console.error(JSON.stringify({ event: 'uts.client_attesters_invalid' }));
    return { status: 'invalid' };
  }
  const sets = new Map(
    Object.entries(parsed.data).map(([iss, jwks]) => [iss, createLocalJWKSet(jwks)])
  );
  return { status: 'ready', keyOf: iss => sets.get(iss) ?? null };
}

/** The attesters of the last value this isolate parsed: one value per Worker version. */
let parsedAttesters: { raw: string; attesters: ClientAttesters } | null = null;

/** The trusted attesters of this Worker's `UTS_CLIENT_ATTESTERS`, parsed once per value. */
export function clientAttesters(env: { UTS_CLIENT_ATTESTERS?: string }): ClientAttesters {
  const raw = env.UTS_CLIENT_ATTESTERS;
  if (raw === undefined || raw === '') return { status: 'unconfigured' };
  if (parsedAttesters?.raw !== raw) parsedAttesters = { raw, attesters: parseAttesters(raw) };
  return parsedAttesters.attesters;
}

const AttestationClaimsSchema = z.object({
  iss: z.string().min(1),
  sub: z.string().min(1),
  exp: z.number(),
  cnf: z.object({ jwk: PublicJwkSchema }),
});

/** Draft-11 section 5.1 drops `iss` from the PoP; one a client still sends must name itself. */
const PopClaimsSchema = z.object({
  iss: z.string().min(1).optional(),
  /** UTS alone: a PoP that names any other audience beside it could be replayed there. */
  aud: z.union([z.string(), z.tuple([z.string()])]),
  iat: z.number(),
  jti: z.string().min(1),
  challenge: z.string().optional(),
});

export type ClientAttestationOutcome =
  | { status: 'absent' }
  | { status: 'valid'; clientId: string; attester: string; jtiUse: JtiUse }
  | { status: 'invalid'; reason: string };

export type ClientAttestationInput = {
  headers: Headers;
  /** The `client_id` the token request names. */
  clientId: string;
  /** The UTS issuer: the PoP's required `aud`. */
  issuer: string;
  /** The public keys of a trusted attester, by its `iss`; null when UTS does not trust it. */
  attesterKey: (iss: string) => JWTVerifyGetKey | null;
  /** Exact expected challenge string, when caller pins one directly. */
  challenge?: string | null;
  /** Verifies a presented PoP `challenge` claim against stateless HMAC challenges (draft-11 §7). */
  verifyChallenge?: (challenge: string) => Promise<boolean>;
  now?: Date;
};

async function verifyJwt(
  token: string,
  key: JWTVerifyGetKey,
  typ: string,
  now: Date,
  extra: { issuer?: string; audience?: string; maxTokenAge?: number }
): Promise<JWTPayload | null> {
  try {
    const { payload } = await jwtVerify(token, key, {
      typ,
      algorithms: CLIENT_ATTESTATION_ALGORITHMS,
      currentDate: now,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      ...extra,
    });
    return payload;
  } catch {
    return null;
  }
}

function invalid(reason: string): ClientAttestationOutcome {
  return { status: 'invalid', reason };
}

/** Verifies the `OAuth-Client-Attestation` / `OAuth-Client-Attestation-PoP` header pair. */
export async function verifyClientAttestation(
  input: ClientAttestationInput
): Promise<ClientAttestationOutcome> {
  const attestation = input.headers.get(UTS_CLIENT_ATTESTATION_HEADERS.attestation);
  const pop = input.headers.get(UTS_CLIENT_ATTESTATION_HEADERS.pop);
  if (attestation === null && pop === null) return { status: 'absent' };
  if (attestation === null || pop === null) return invalid('both attestation headers are required');
  const now = input.now ?? new Date();

  let unverifiedIss: unknown;
  try {
    unverifiedIss = decodeJwt(attestation).iss;
  } catch {
    return invalid('malformed client attestation');
  }
  if (typeof unverifiedIss !== 'string') return invalid('client attestation has no iss');
  const attesterKey = input.attesterKey(unverifiedIss);
  if (attesterKey === null) return invalid('untrusted attester');

  const attestationPayload = await verifyJwt(
    attestation,
    attesterKey,
    UTS_CLIENT_ATTESTATION_TYP,
    now,
    { issuer: unverifiedIss }
  );
  if (attestationPayload === null) return invalid('client attestation signature or claims');
  const claims = AttestationClaimsSchema.safeParse(attestationPayload);
  if (!claims.success) return invalid('client attestation claims');
  if (claims.data.sub !== input.clientId) return invalid('client attestation sub is not client_id');

  let instanceKey: CryptoKey;
  try {
    // `cnf.jwk` need not carry `alg`; the PoP header names it, and jwtVerify re-checks it.
    const alg = decodeProtectedHeader(pop).alg;
    if (alg === undefined || !CLIENT_ATTESTATION_ALGORITHMS.includes(alg)) {
      return invalid('client attestation PoP alg');
    }
    const key = await importJWK(claims.data.cnf.jwk, alg);
    if (!(key instanceof CryptoKey)) return invalid('cnf.jwk is not an asymmetric key');
    instanceKey = key;
  } catch {
    return invalid('cnf.jwk is not importable');
  }

  const popPayload = await verifyJwt(pop, () => instanceKey, UTS_CLIENT_ATTESTATION_POP_TYP, now, {
    audience: input.issuer,
    maxTokenAge: CLIENT_ATTESTATION_POP_MAX_AGE_SECONDS,
  });
  if (popPayload === null) return invalid('client attestation PoP signature or claims');
  const popClaims = PopClaimsSchema.safeParse(popPayload);
  if (!popClaims.success) return invalid('client attestation PoP claims');
  if (popClaims.data.iat > Math.floor(now.getTime() / 1000) + CLOCK_TOLERANCE_SECONDS) {
    return invalid('client attestation PoP iat is in the future');
  }
  const aud = typeof popClaims.data.aud === 'string' ? popClaims.data.aud : popClaims.data.aud[0];
  if (aud !== input.issuer) return invalid('client attestation PoP aud is not the issuer');
  if (popClaims.data.iss !== undefined && popClaims.data.iss !== input.clientId) {
    return invalid('client attestation PoP iss is not client_id');
  }
  if (input.challenge != null && popClaims.data.challenge !== input.challenge) {
    return invalid('client attestation PoP challenge');
  }
  if (
    input.challenge == null &&
    popClaims.data.challenge !== undefined &&
    (input.verifyChallenge === undefined ||
      !(await input.verifyChallenge(popClaims.data.challenge)))
  ) {
    return invalid('client attestation PoP challenge');
  }
  const [jkt, jtiDigest] = await Promise.all([
    sha256(`client_attestation_pop:${claims.data.iss}\u0000${input.clientId}`),
    sha256(popClaims.data.jti),
  ]);
  const expiresAt = new Date(
    (Math.ceil(popClaims.data.iat) +
      CLIENT_ATTESTATION_POP_MAX_AGE_SECONDS +
      CLOCK_TOLERANCE_SECONDS +
      CLIENT_ATTESTATION_POP_REPLAY_MARGIN_SECONDS) *
      1000
  );
  return {
    status: 'valid',
    clientId: input.clientId,
    attester: claims.data.iss,
    jtiUse: { jkt, jti: Buffer.from(jtiDigest).toString('hex'), expiresAt },
  };
}
