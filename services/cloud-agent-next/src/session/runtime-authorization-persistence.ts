import jwt from 'jsonwebtoken';
import { isKiloResourceAudienceAllowed } from '@kilocode/worker-utils/kilo-token-policy';
import { logRuntimeAuthorizationDiagnostic } from './runtime-authorization-diagnostics.js';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import {
  isRuntimeTokenAudience,
  RuntimeAuthorizationSchema,
  type RuntimeAuthorization,
  type RuntimeTokenDestination,
  type RuntimeTokens,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import { serializeSessionMetadata, type SessionMetadata } from '../persistence/session-metadata.js';

export const RUNTIME_AUTHORIZATION_KEY = 'runtime_authorization';

const RUNTIME_TOKEN_RENEWAL_WINDOW_MS = 5 * 60_000;

function runtimeAuthorizationId(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('id' in value)) return null;
  return typeof value.id === 'string' ? value.id : null;
}

/**
 * Unverified detection of the `runtimeAuthorization` claim. Decoding only
 * selects the stricter fail-closed path; verification validates the claim.
 */
export function hasRuntimeAuthorizationClaim(claims: unknown): boolean {
  return typeof claims === 'object' && claims !== null && 'runtimeAuthorization' in claims;
}

export function tokenHasRuntimeAuthorizationClaim(token: string | undefined): boolean {
  return token ? hasRuntimeAuthorizationClaim(jwt.decode(token)) : false;
}

/**
 * Value-bearing detection for admission predicates: a malformed claim must not
 * authorize a runtime credential. Verification still validates the claim.
 */
export function hasRuntimeAuthorizationObjectClaim(claims: unknown): boolean {
  if (typeof claims !== 'object' || claims === null || !('runtimeAuthorization' in claims)) {
    return false;
  }
  const value = claims.runtimeAuthorization;
  return typeof value === 'object' && value !== null;
}

export function tokenHasRuntimeAuthorizationObjectClaim(token: string | undefined): boolean {
  return token ? hasRuntimeAuthorizationObjectClaim(jwt.decode(token)) : false;
}

/**
 * A permanent refusal: a caller without a destination asked for a runtime
 * token. Tokens are issued per destination, so no retry or other member of the
 * scope can serve it; the runtime credential proxy denies it.
 */
export class RuntimeTokenDestinationRequiredError extends Error {
  constructor() {
    super('Runtime token destination required');
    this.name = 'RuntimeTokenDestinationRequiredError';
  }
}

type SessionRuntimeTokens = Pick<SessionMetadata['auth'], 'kilocodeToken' | 'runtimeTokens'>;

/**
 * The metadata auth fields for one issuance. Per-destination tokens keep the
 * `kilo-api` token in `kilocodeToken` too, for code that only reads the session
 * credential's claims.
 */
export function runtimeTokenAuth(tokens: RuntimeTokens): SessionRuntimeTokens {
  return { kilocodeToken: tokens['kilo-api'], runtimeTokens: tokens };
}

/**
 * Runtime tokens that a Worker or Durable Object hands to another one. `token`
 * is the `kilo-api` token. A sender from an earlier Worker version sends only
 * `token`, which is then its combined token.
 */
export type DelegatedRuntimeTokens = { token: string; tokens?: RuntimeTokens };

export function issuedRuntimeTokens(tokens: RuntimeTokens): Required<DelegatedRuntimeTokens> {
  return { token: tokens['kilo-api'], tokens };
}

export function issuedRuntimeTokenAuth(issued: DelegatedRuntimeTokens): SessionRuntimeTokens {
  return issued.tokens
    ? runtimeTokenAuth(issued.tokens)
    : { kilocodeToken: issued.token, runtimeTokens: undefined };
}

/** The issued token for one destination; its sender still checks the audience before sending. */
export function issuedRuntimeToken(
  issued: DelegatedRuntimeTokens,
  destination: RuntimeTokenDestination
): string {
  return issued.tokens ? issued.tokens[destination] : issued.token;
}

/**
 * Whether the destination's verifier can accept this token's audience. The
 * runtime credential proxy never sends a token whose audience names only other
 * services. A token without a readable audience is left to the destination's
 * own verification, as before.
 */
export function runtimeTokenFitsDestination(
  token: string,
  destination: RuntimeTokenDestination
): boolean {
  const decoded = jwt.decode(token);
  const aud = typeof decoded === 'object' && decoded !== null ? decoded.aud : undefined;
  return isKiloResourceAudienceAllowed(aud, { audience: destination, mode: 'allow-legacy' });
}

export function hasModernRuntimeAuthorization(metadata: SessionMetadata): boolean {
  if (metadata.auth.botRuntime) return true;
  return tokenHasRuntimeAuthorizationClaim(metadata.auth.kilocodeToken);
}

/**
 * The stored value for one destination when it can be reused without renewal:
 * outside the renewal window, within an optional delegation deadline, and
 * bound to the authorization and audience requested. Worker preflight and DO
 * renewal share these rules so a skipped renewal is always the same decision.
 */
export function reusableStoredRuntimeToken(input: {
  metadata: SessionMetadata;
  authorizationId: string;
  destination: RuntimeTokenDestination;
  /** The stored delegation deadline, when the caller read it from the record. */
  delegationExpiresAtMs?: number;
  now?: number;
}): string | null {
  const now = input.now ?? Date.now();
  const auth = input.metadata.auth;
  // Metadata without `runtimeTokens` holds one value for every destination from
  // before per-destination entries existed; it is reused only when its audience
  // fits the requested destination.
  const token = auth.runtimeTokens ? auth.runtimeTokens[input.destination] : auth.kilocodeToken;
  const decoded = token ? jwt.decode(token) : null;
  if (
    typeof decoded === 'object' &&
    decoded !== null &&
    typeof decoded.exp === 'number' &&
    decoded.exp * 1000 > now + RUNTIME_TOKEN_RENEWAL_WINDOW_MS &&
    (input.delegationExpiresAtMs === undefined ||
      decoded.exp * 1000 <= input.delegationExpiresAtMs) &&
    runtimeAuthorizationId(decoded.runtimeAuthorization) === input.authorizationId &&
    isRuntimeTokenAudience(decoded.aud, input.destination)
  ) {
    return token ?? null;
  }
  return null;
}

export type RuntimeAuthorizationRecoveryState = {
  state: 'legacy' | 'revoked' | 'active' | 'expired';
  id?: string;
};

export async function getRuntimeAuthorizationRecoveryState(input: {
  metadata: SessionMetadata | null;
  getAuthorization: () => Promise<unknown>;
  now?: number;
}): Promise<RuntimeAuthorizationRecoveryState> {
  const authorization = RuntimeAuthorizationSchema.safeParse(await input.getAuthorization());
  if (!authorization.success) {
    if (input.metadata && hasModernRuntimeAuthorization(input.metadata)) {
      logRuntimeAuthorizationDiagnostic(
        input.metadata.identity.sessionId,
        'recovery_state',
        'stored_authorization_invalid'
      );
      return { state: 'revoked' };
    }
    return { state: 'legacy' };
  }
  if (authorization.data.state !== 'active') {
    logRuntimeAuthorizationDiagnostic(
      input.metadata?.identity.sessionId,
      'recovery_state',
      'stored_authorization_revoked'
    );
    return { state: 'revoked' };
  }
  return Date.parse(authorization.data.delegationExpiresAt) <= (input.now ?? Date.now())
    ? { state: 'expired', id: authorization.data.id }
    : { state: 'active', id: authorization.data.id };
}

export async function renewStoredRuntimeAuthorization(input: {
  metadata: SessionMetadata | null;
  getAuthorization: () => Promise<unknown>;
  putAuthorization: (authorization: RuntimeAuthorization) => Promise<void>;
  getMetadata: () => Promise<SessionMetadata | null>;
  putMetadata: (metadata: SessionMetadata) => Promise<void>;
  beforeRenew?: () => Promise<boolean>;
  renew: (authorization: RuntimeAuthorization) => Promise<{ tokens: RuntimeTokens }>;
  /**
   * The service that receives the token. A caller from an earlier Worker
   * version omits it, which is refused for a modern authorization.
   */
  destination: RuntimeTokenDestination | undefined;
  now?: number;
}): Promise<string | null> {
  const metadata = input.metadata;
  if (!metadata) return null;
  const authorization = RuntimeAuthorizationSchema.safeParse(await input.getAuthorization());
  if (!authorization.success) {
    if (hasModernRuntimeAuthorization(metadata)) {
      logRuntimeAuthorizationDiagnostic(
        metadata.identity.sessionId,
        'renewal',
        'stored_authorization_invalid'
      );
      throw new RuntimeAuthorizationRevokedError();
    }
    return metadata.auth.kilocodeToken ?? null;
  }
  if (authorization.data.state !== 'active') {
    logRuntimeAuthorizationDiagnostic(
      metadata.identity.sessionId,
      'renewal',
      'stored_authorization_revoked'
    );
    throw new RuntimeAuthorizationRevokedError();
  }
  const now = input.now ?? Date.now();
  const revokeIfCurrent = async () => {
    const current = RuntimeAuthorizationSchema.safeParse(await input.getAuthorization());
    if (
      current.success &&
      current.data.id === authorization.data.id &&
      current.data.state === 'active'
    ) {
      await input.putAuthorization({ ...current.data, state: 'revoked' });
      logRuntimeAuthorizationDiagnostic(
        metadata.identity.sessionId,
        'renewal',
        'revocation_persisted'
      );
    }
  };
  if (Date.parse(authorization.data.delegationExpiresAt) <= now) {
    logRuntimeAuthorizationDiagnostic(metadata.identity.sessionId, 'renewal', 'delegation_expired');
    throw new RuntimeAuthorizationExpiredError();
  }
  const destination = input.destination;
  if (destination === undefined) {
    logRuntimeAuthorizationDiagnostic(
      metadata.identity.sessionId,
      'renewal',
      'destination_required'
    );
    throw new RuntimeTokenDestinationRequiredError();
  }
  const token = reusableStoredRuntimeToken({
    metadata,
    authorizationId: authorization.data.id,
    destination,
    delegationExpiresAtMs: Date.parse(authorization.data.delegationExpiresAt),
    now,
  });
  if (token !== null) return token;
  if (input.beforeRenew && !(await input.beforeRenew())) return null;
  let postRenewalStateChanged = false;
  try {
    const renewed = await input.renew(authorization.data);
    const currentAuthorization = RuntimeAuthorizationSchema.safeParse(
      await input.getAuthorization()
    );
    const currentMetadata = await input.getMetadata();
    if (
      !currentAuthorization.success ||
      currentAuthorization.data.id !== authorization.data.id ||
      currentAuthorization.data.state !== 'active' ||
      !currentMetadata ||
      currentMetadata.identity.sessionId !== metadata.identity.sessionId ||
      currentMetadata.identity.userId !== metadata.identity.userId ||
      currentMetadata.identity.orgId !== metadata.identity.orgId
    ) {
      postRenewalStateChanged = true;
      throw new RuntimeAuthorizationRevokedError();
    }
    await input.putMetadata(
      serializeSessionMetadata({
        ...currentMetadata,
        auth: { ...currentMetadata.auth, ...runtimeTokenAuth(renewed.tokens) },
      })
    );
    return renewed.tokens[destination];
  } catch (error) {
    logRuntimeAuthorizationDiagnostic(
      metadata.identity.sessionId,
      'renewal',
      postRenewalStateChanged
        ? 'post_renewal_state_changed'
        : error instanceof RuntimeAuthorizationRevokedError
          ? 'renewal_revoked'
          : error instanceof RuntimeAuthorizationExpiredError
            ? 'delegation_expired'
            : 'renewal_failed'
    );
    if (error instanceof RuntimeAuthorizationRevokedError) await revokeIfCurrent();
    throw error;
  }
}
