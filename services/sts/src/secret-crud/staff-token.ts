import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  LOCAL_STS_ISSUER,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
} from '@kilocode/sts-contracts';
import {
  createVerifier,
  inspectBearerScope,
  type JwksSource,
  type RevocationFeedSource,
  type UtsBootstrapSource,
  type UtsScopeRegistry,
  type Verifier,
  type VerifierConfig,
  type WaitUntil,
} from '@kilocode/verify';
import {
  UTS_ENDPOINTS,
  feedReaderSources,
  utsScopeEntry,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { Env, StsConfig } from '../env';

/**
 * Verification of the staff member's own UTS access token (`X-Uts-Staff-Authorization`).
 *
 * The web BFF mints this token from the staff browser session (`kilo-web` client, scope
 * `sts:secret-crud` or `sts:secret-crud.approve`, five minutes, session-bound) and forwards
 * it; STS verifies it with `@kilocode/verify`'s verifier, whose key set and signed revocation
 * feed come from the `uts-feed` Worker's `FeedReader` entrypoint (the same sources every UTS
 * verifier uses). The route asks for `feed: 'refresh'` on every `/admin/secrets` call, so a
 * revoked session, subject, key or blocked account is seen without the old five-minute JWKS
 * cache window; a stale or unreachable feed fails closed as unavailable. The claims are then
 * narrowed here because this surface also needs `auth_time`/`amr` and the signed decision
 * binding, which the verifier's caller summary does not surface.
 */

/** Both staff scopes of the one `sts` audience, mapped for the verifier's registry port. */
const STAFF_SCOPE_REGISTRY: UtsScopeRegistry = (audience, scope) => {
  const entry = utsScopeEntry(scope);
  return entry !== null && entry.audience === audience
    ? { requiresSession: entry.requiresSession, patEligible: entry.patEligible }
    : null;
};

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
  auth_time: z.number().int().nonnegative(),
  amr: z.array(z.string().min(1)).min(1).max(8),
  decision_binding: z
    .strictObject({
      action: z.enum(['secret_crud_approve', 'secret_crud_reject']),
      request_id: z.uuid(),
      nonce: z.string().min(32).max(128),
    })
    .optional(),
});

export type StaffIdentity = {
  sub: string;
  jti: string;
  sid: string;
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

/** The verify sources a staff verifier reads: the UTS key set, the feed and the bootstrap. */
export type StaffVerificationSources = {
  jwks: JwksSource;
  revocation: RevocationFeedSource;
  bootstrap?: UtsBootstrapSource;
};

/** The injectable core's deployment: one UTS environment, issuer and its sources. */
export type StaffVerification = {
  environment: VerifierConfig['environment'];
  issuer: string;
  sources: StaffVerificationSources;
  scope: string;
  waitUntil?: WaitUntil;
};

/** One verifier per binding + deployment; its key set and feed copy serve every call. */
const deploymentVerifiers = new WeakMap<FeedReaderBinding, Map<string, Verifier<false>>>();

function verifierFor(params: {
  environment: VerifierConfig['environment'];
  issuer: string;
  sources: StaffVerificationSources;
}): Verifier<false> {
  return createVerifier({
    audience: STS_SECRET_CRUD.audience,
    environment: params.environment,
    uts: {
      issuer: params.issuer,
      jwks: params.sources.jwks,
      revocation: params.sources.revocation,
      ...(params.sources.bootstrap === undefined ? {} : { bootstrap: params.sources.bootstrap }),
      scopeRegistry: STAFF_SCOPE_REGISTRY,
    },
  });
}

async function verifyWith(
  verifier: Verifier<false>,
  token: string,
  scope: string,
  waitUntil: WaitUntil | undefined
): Promise<StaffVerifyResult> {
  const result = await verifier.verify(
    `Bearer ${token}`,
    { issuer: 'uts', scope, requiresSession: true, feed: 'refresh' },
    { waitUntil: waitUntil ?? (() => undefined) }
  );
  if (!result.ok) {
    // A missing or stale key set or feed is retryable; every other refusal is a bad token.
    return { ok: false, kind: result.status === 503 ? 'unavailable' : 'rejected' };
  }
  if (
    result.credential !== 'access_token' ||
    result.issuerKind !== 'uts' ||
    result.caller.kind !== 'user'
  ) {
    return { ok: false, kind: 'rejected' };
  }
  const claims = StaffClaimsSchema.safeParse(result.claims);
  if (!claims.success) return { ok: false, kind: 'rejected' };
  // The approve scope exists only for a bound decision, and the base scope never carries one.
  if (
    (claims.data.scope === STS_SECRET_CRUD_APPROVE.scope) !==
    (claims.data.decision_binding !== undefined)
  ) {
    return { ok: false, kind: 'rejected' };
  }
  return {
    ok: true,
    staff: {
      sub: claims.data.sub,
      jti: claims.data.jti,
      sid: claims.data.sid,
      scope: claims.data.scope,
      ...(claims.data.decision_binding === undefined
        ? {}
        : { decisionBinding: claims.data.decision_binding }),
      authTimeSeconds: claims.data.auth_time,
      amr: claims.data.amr,
    },
  };
}

/** Injectable core: verifies against the supplied sources and the route's exact scope. */
export async function verifyStaffTokenWith(
  token: string,
  params: StaffVerification
): Promise<StaffVerifyResult> {
  return verifyWith(
    verifierFor({
      environment: params.environment,
      issuer: params.issuer,
      sources: params.sources,
    }),
    token,
    params.scope,
    params.waitUntil
  );
}

/** The two staff scopes of the `sts` audience, the only ones this surface admits. */
const STAFF_SCOPES: readonly string[] = [STS_SECRET_CRUD.scope, STS_SECRET_CRUD_APPROVE.scope];

export async function verifyUtsStaffToken(
  token: string,
  env: Env,
  config: StsConfig,
  waitUntil?: WaitUntil
): Promise<StaffVerifyResult> {
  const feed: FeedReaderBinding | undefined = env.UTS_FEED;
  // No feed binding: a token this deployment cannot check is never admitted.
  if (feed === undefined) return { ok: false, kind: 'unavailable' };
  // The scope is read without its signature only to pick the verifier route; the verifier
  // re-checks it from the signed claims, and the route gate in `serve.ts` enforces the exact
  // scope each path accepts.
  const presented = inspectBearerScope(`Bearer ${token}`)?.scopeHint;
  if (presented === null || presented === undefined || !STAFF_SCOPES.includes(presented)) {
    return { ok: false, kind: 'rejected' };
  }
  // A local STS deployment runs against the development UTS, the same pairing `uts-feed-local`
  // uses: a staging verifier would refuse every locally minted staff token.
  const local = config.issuer === LOCAL_STS_ISSUER;
  const environment: VerifierConfig['environment'] = local ? 'development' : config.environment;
  const issuer = UTS_ENDPOINTS[environment].issuer;
  const key = `${environment}:${issuer}`;
  let byKey = deploymentVerifiers.get(feed);
  if (byKey === undefined) {
    byKey = new Map();
    deploymentVerifiers.set(feed, byKey);
  }
  let verifier = byKey.get(key);
  if (verifier === undefined) {
    const sources = feedReaderSources(feed);
    verifier = verifierFor({
      environment,
      issuer,
      sources: {
        jwks: sources.jwks,
        revocation: sources.feed,
        bootstrap: sources.bootstrap,
      },
    });
    byKey.set(key, verifier);
  }
  return verifyWith(verifier, token, presented, waitUntil);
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
