import { decodeJwt } from 'jose';
import { z } from 'zod';
import { RUNTIME_CREDENTIAL_PROXY_AUDIENCE } from './internal-service-token-audiences';
import { sha256Hex } from './sha256';

export const CLOUD_AGENT_SESSION_SYNC_ORIGIN = 'https://session-sync.kiloapps.io';
export const SESSION_TRANSCRIPT_TOKEN_SCHEME = 'SessionTranscript';
export const SESSION_TRANSCRIPT_TOKEN_AUDIENCE = 'session-sync:transcript';
export const SESSION_TRANSCRIPT_TOKEN_ISSUER = 'kilo-web';
/**
 * Lifetime of a session transcript credential. It must cover one native snapshot read: the
 * reader's total deadline is 120 s, with per-request deadlines inside it, and the verifier also
 * accepts a small clock skew. The verifier rejects a token older or longer-lived than this value,
 * so mint and verification stay on this one bound.
 */
export const SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS = 180;
export const RUNTIME_PROXY_ORIGIN_HEADER = 'x-kilo-runtime-proxy-origin';

export const SESSION_SYNC_LIVE_AUDIENCE = 'session-sync-live';
export const SESSION_SYNC_LIVE_PURPOSE = 'stream';
export const SESSION_SYNC_NOTIFICATION_RESOURCE = 'notifications:viewer';
export const sessionSyncLiveRoleSchema = z.enum(['runner', 'viewer', 'controller']);
export type SessionSyncLiveRole = z.infer<typeof sessionSyncLiveRoleSchema>;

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
  }): Promise<CloudAgentSyncAuthorization | null>;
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
