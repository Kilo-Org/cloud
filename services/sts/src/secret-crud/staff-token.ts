import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
} from '@kilocode/sts-contracts';
import { httpJwksSource } from '@kilocode/verify';
import { createLocalJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { StsConfig } from '../env';

/**
 * Verification of the staff member's own UTS access token (`X-Uts-Staff-Authorization`).
 *
 * The web BFF mints this token from the staff browser session (`kilo-web` client, scope
 * `sts:secret-crud`, five minutes, session-bound) and forwards it; STS verifies the signature
 * against the UTS key set itself, so a compromised web app cannot forge a staff identity, an
 * approval, or a fresh passkey `auth_time`. The key set comes through `@kilocode/verify`'s
 * `httpJwksSource` (the same source the full verifier uses) from the UTS feed origin, which
 * serves the issuer's `jwks_uri` (`packages/uts-contracts/src/environment.ts`); the claims are
 * then checked here because this surface also needs `auth_time`/`amr`, which the shared
 * verifier's caller summary does not surface. The token's five-minute life plus the approver
 * `auth_time` window bound the gap to the revocation feed.
 */

/** UTS endpoints per STS environment; mirrors `UTS_ENDPOINTS` in `@kilocode/uts-contracts`. */
const UTS_ENDPOINTS = {
  production: { issuer: 'https://uts.kiloapps.io', feedOrigin: 'https://uts-feed.kiloapps.io' },
  staging: {
    issuer: 'https://uts-staging.kiloapps.io',
    feedOrigin: 'https://uts-feed-staging.kiloapps.io',
  },
} as const;

/** Passkey `amr` values a UTS browser session carries after a WebAuthn user-verifying sign-in. */
const PASSKEY_AMR: Record<string, true> = {
  passkey: true,
  webauthn: true,
  hwk: true,
  fpt: true,
  user: true,
  pin: true,
};

const StaffClaimsSchema = z.looseObject({
  sub: z.string().min(1),
  aud: z.literal(STS_SECRET_CRUD.audience),
  scope: z.enum([STS_SECRET_CRUD.scope, STS_SECRET_CRUD_APPROVE.scope]),
  client_id: z.literal('kilo-web'),
  sid: z.string().min(1),
  jti: z.string().min(1),
  decision_binding: z
    .strictObject({
      action: z.enum(['secret_crud_approve', 'secret_crud_reject']),
      request_id: z.uuid(),
      nonce: z.string().min(32).max(128),
    })
    .optional(),
  auth_time: z.number().int().nonnegative(),
  amr: z.array(z.string().min(1)).min(1).max(8),
});

export type StaffIdentity = {
  sub: string;
  jti: string;
  scope: string;
  decisionBinding?: {
    action: 'secret_crud_approve' | 'secret_crud_reject';
    request_id: string;
    nonce: string;
  };
  authTimeSeconds: number;
  amr: readonly string[];
};

export type StaffVerifyResult =
  | { ok: true; staff: StaffIdentity }
  | { ok: false; kind: 'rejected' | 'unavailable' };

type JwksResolver = JWTVerifyGetKey;

let jwksCache: { environment: string; jwks: JwksResolver; expiresAt: number } | null = null;

async function utsJwks(environment: 'production' | 'staging'): Promise<JwksResolver> {
  const now = Date.now();
  if (jwksCache !== null && jwksCache.environment === environment && jwksCache.expiresAt > now) {
    return jwksCache.jwks;
  }
  const source = httpJwksSource(UTS_ENDPOINTS[environment].feedOrigin);
  const { body } = await source(AbortSignal.timeout(5_000));
  const parsed = z.looseObject({ keys: z.array(z.unknown()) }).parse(body);
  const jwks = createLocalJWKSet({ keys: parsed.keys as never[] });
  jwksCache = { environment, jwks, expiresAt: now + 5 * 60 * 1000 };
  return jwks;
}

/** Injectable core: verifies signature (via `resolveJwks`) and every staff claim. */
export async function verifyStaffTokenWith(
  token: string,
  params: {
    issuer: string;
    resolveJwks: () => Promise<JwksResolver>;
    nowSeconds?: number;
  }
): Promise<StaffVerifyResult> {
  let payload: JWTPayload;
  let jwks: JwksResolver;
  try {
    jwks = await params.resolveJwks();
  } catch {
    // The key set could not be fetched: retryable, unlike a bad token.
    return { ok: false, kind: 'unavailable' };
  }
  try {
    const verified = await jwtVerify(token, jwks, {
      issuer: params.issuer,
      audience: STS_SECRET_CRUD.audience,
      algorithms: ['EdDSA'],
      clockTolerance: 60,
      currentDate: params.nowSeconds === undefined ? undefined : new Date(params.nowSeconds * 1000),
    });
    payload = verified.payload;
  } catch {
    return { ok: false, kind: 'rejected' };
  }
  const claims = StaffClaimsSchema.safeParse(payload);
  if (!claims.success) return { ok: false, kind: 'rejected' };
  return {
    ok: true,
    staff: {
      sub: claims.data.sub,
      jti: claims.data.jti,
      scope: claims.data.scope,
      ...(claims.data.decision_binding === undefined
        ? {}
        : { decisionBinding: claims.data.decision_binding }),
      authTimeSeconds: claims.data.auth_time,
      amr: claims.data.amr,
    },
  };
}

export async function verifyUtsStaffToken(
  token: string,
  config: StsConfig
): Promise<StaffVerifyResult> {
  const endpoints = UTS_ENDPOINTS[config.environment];
  return verifyStaffTokenWith(token, {
    issuer: endpoints.issuer,
    resolveJwks: () => utsJwks(config.environment),
  });
}

/**
 * Whether this staff token may approve: on the configured super-admin allowlist, with a
 * passkey `amr` and an `auth_time` inside the fresh step-up window.
 */
export function approverRefusal(
  staff: StaffIdentity,
  superAdmins: readonly string[],
  nowSeconds: number
): 'not_super_admin' | 'step_up_stale' | null {
  if (!superAdmins.includes(staff.sub)) return 'not_super_admin';
  const fresh = nowSeconds - staff.authTimeSeconds <= APPROVER_STEP_UP_MAX_AGE_SECONDS;
  const passkey = staff.amr.some(method => Object.hasOwn(PASSKEY_AMR, method));
  return fresh && passkey && staff.authTimeSeconds <= nowSeconds + 60 ? null : 'step_up_stale';
}
