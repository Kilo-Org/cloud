import { SESSION_SYNC_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { decodeJwt, SignJWT } from 'jose';
import { z } from 'zod';
import { RUNTIME_CREDENTIAL_PROXY_AUDIENCE } from './internal-service-token-audiences';
import {
  resolveRuntimeEnvironment,
  type RuntimeEnvironment,
} from './runtime-authorization-contract';
import { sha256Hex } from './sha256';

export const CLOUD_AGENT_SESSION_SYNC_ORIGIN = SESSION_SYNC_PRODUCTION_ORIGIN;
export const SESSION_TRANSCRIPT_TOKEN_SCHEME = 'SessionTranscript';
export const SESSION_TRANSCRIPT_TOKEN_AUDIENCE = 'session-sync:transcript';
export const SESSION_TRANSCRIPT_TOKEN_ISSUER = 'kilo-web';
/**
 * Lifetime of a session transcript credential. The verifier accepts a token no older and no
 * longer-lived than this, so a reader must finish inside it: the hosted share read caps its
 * snapshot at 45 s to leave room for clock skew and transit.
 */
export const SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS = 60;

/**
 * The header that carries the transcript claims beside an STS `Bearer` token, base64url JSON of
 * `SessionTranscriptClaims`. The STS token proves the `session-ingest` workload and the
 * `session-sync:transcript.read` scope; this header proves nothing on its own, so Session Sync
 * bounds-checks it exactly as it bounds-checks the legacy credential's payload.
 */
export const SESSION_TRANSCRIPT_CLAIMS_HEADER = 'x-kilo-session-transcript-claims';

export type SessionTranscriptClaims = {
  sub: string;
  sessionID: string;
  organizationID?: string;
  env: string;
  iat: number;
  exp: number;
};

export type SessionTranscriptIdentity = {
  userId: string;
  sessionId: string;
  organizationId: string | null;
};

/**
 * The environment claim Session Sync compares with its deployed ENVIRONMENT. Only an explicit
 * development value selects development; every other deployment target is production.
 */
export function normalizeSessionTranscriptEnvironment(
  value: string | undefined
): RuntimeEnvironment {
  return resolveRuntimeEnvironment(value);
}

/** The single claim shape shared by the legacy JWT and the STS claims header. */
export function createSessionTranscriptClaims(
  identity: SessionTranscriptIdentity & { environment: string | undefined; now: number }
): SessionTranscriptClaims {
  return {
    sub: identity.userId,
    sessionID: identity.sessionId,
    ...(identity.organizationId !== null ? { organizationID: identity.organizationId } : {}),
    env: normalizeSessionTranscriptEnvironment(identity.environment),
    iat: identity.now,
    exp: identity.now + SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS,
  };
}

/** Sign the legacy HS256 credential from claims built by `createSessionTranscriptClaims`. */
export async function signSessionTranscriptToken(
  claims: SessionTranscriptClaims,
  secret: string | Uint8Array
): Promise<string> {
  const key = typeof secret === 'string' ? new TextEncoder().encode(secret) : secret;
  return new SignJWT({
    sessionID: claims.sessionID,
    ...(claims.organizationID !== undefined ? { organizationID: claims.organizationID } : {}),
    env: claims.env,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(SESSION_TRANSCRIPT_TOKEN_ISSUER)
    .setAudience(SESSION_TRANSCRIPT_TOKEN_AUDIENCE)
    .setSubject(claims.sub)
    .setIssuedAt(claims.iat)
    .setExpirationTime(claims.exp)
    .sign(key);
}

/** The claims header value for one transcript read; the receiver re-validates every field. */
export function encodeSessionTranscriptClaims(claims: SessionTranscriptClaims): string {
  const bytes = new TextEncoder().encode(JSON.stringify(claims));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The untrusted claims header value as unknown JSON, or null when it is not base64url JSON. */
export function decodeSessionTranscriptClaims(value: string): unknown {
  if (value.length === 0 || value.length > 4096) return null;
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
    ) as unknown;
  } catch {
    return null;
  }
}
export const RUNTIME_PROXY_ORIGIN_HEADER = 'x-kilo-runtime-proxy-origin';

export const SESSION_SYNC_LIVE_AUDIENCE = 'session-sync-live';
export const SESSION_SYNC_LIVE_PURPOSE = 'stream';
export const sessionSyncLiveRoleSchema = z.enum(['runner', 'viewer', 'controller']);
export type SessionSyncLiveRole = z.infer<typeof sessionSyncLiveRoleSchema>;
/** The single audience/role contract for notification tickets and sockets. */
export const NOTIFICATION_SOCKET_CONTRACT = {
  audience: 'session-notifications',
  role: 'viewer',
} as const satisfies {
  audience: string;
  role: SessionSyncLiveRole;
};
export const SESSION_SYNC_NOTIFICATION_RESOURCE = `notifications:${NOTIFICATION_SOCKET_CONTRACT.role}`;

export function sessionSyncPresenceResource(role: SessionSyncLiveRole): string {
  return `presence:${role}`;
}

// Hash the exact ID so even long and non-ASCII session IDs fit the issuer's resource format.
export async function sessionSyncRelayResource(
  role: SessionSyncLiveRole,
  sessionID: string
): Promise<string> {
  return `relay:${role}:${await sha256Hex(sessionID)}`;
}

export const sessionSyncLiveResourceSchema = z.union([
  z.literal(SESSION_SYNC_NOTIFICATION_RESOURCE),
  z.templateLiteral(['presence:', sessionSyncLiveRoleSchema]),
  z.templateLiteral(['relay:', sessionSyncLiveRoleSchema, ':', z.string().regex(/^[a-f0-9]{64}$/)]),
]);

/**
 * The authenticated hosted producer identity a Cloud Agent runtime upload carries. Both fields are
 * optional so a binding deployed before hosted adoption keeps working on local idle sessions: a
 * hosted write requires both, and a credential that omits either can never write a hosted session.
 */
export const hostedProducerSchema = z.strictObject({
  allocationID: z.string().min(1).max(256).optional(),
  producerEpoch: z.number().int().nonnegative().optional(),
});
export type HostedProducer = z.infer<typeof hostedProducerSchema>;

export const cloudAgentSyncAuthorizationSchema = z.strictObject({
  userID: z.string().min(1).max(256),
  organizationID: z.uuid().optional(),
  expiresAt: z.number().int().positive(),
  ...hostedProducerSchema.shape,
});

export type CloudAgentSyncAuthorization = z.infer<typeof cloudAgentSyncAuthorizationSchema>;

/**
 * The expected retry answer when a descendant's lineage has not reached the root yet. Its keys
 * are disjoint from `cloudAgentSyncAuthorizationSchema`, so a receiver that only knows the
 * authorization schema fails closed on a rolling deploy instead of misreading the retry.
 */
export const cloudAgentSyncUploadRetrySchema = z.strictObject({
  retryable: z.literal('ownership_unproven'),
});
export type CloudAgentSyncUploadRetry = z.infer<typeof cloudAgentSyncUploadRetrySchema>;
export type CloudAgentSyncUploadAuthorizationResult =
  | CloudAgentSyncAuthorization
  | CloudAgentSyncUploadRetry;
export const hostedRunnerInstanceIDSchema = z.templateLiteral(['hosted-', z.uuid()]);
export const cloudAgentRunnerAuthorizationSchema = cloudAgentSyncAuthorizationSchema.extend({
  instanceID: hostedRunnerInstanceIDSchema,
});
export type CloudAgentRunnerAuthorization = z.infer<typeof cloudAgentRunnerAuthorizationSchema>;
export type CloudAgentSyncAuthorizationBinding = {
  authorizeUpload(input: {
    handle: string;
    sessionID?: string;
    originProof?: string;
  }): Promise<CloudAgentSyncUploadAuthorizationResult | null>;
  authorizePresenceRunner?(input: {
    handle: string;
    originProof: string;
  }): Promise<CloudAgentRunnerAuthorization | null>;
};

/** Classification only. The Cloud Agent binding verifies the signature and current runtime fence. */
export function isCloudAgentSyncHandle(token: string): boolean {
  if (token.length > 4096) return false;
  try {
    return decodeJwt(token).aud === RUNTIME_CREDENTIAL_PROXY_AUDIENCE;
  } catch {
    return false;
  }
}

/** Allows uploads, status writes and receipt inspection; excludes transcript reads, deletion and control. */
export function cloudAgentSyncUploadSession(method: string, pathname: string): string | null {
  const match =
    /^\/v1\/sessions\/(ses_[A-Za-z0-9_-]{1,252})(\/batches|\/status|\/blobs\/[a-f0-9]{64})?$/.exec(
      pathname
    );
  if (!match) return null;
  const suffix = match[2];
  if (suffix === undefined) return method === 'GET' || method === 'PUT' ? match[1] : null;
  if (suffix === '/batches') return method === 'POST' ? match[1] : null;
  return method === 'PUT' ? match[1] : null;
}
