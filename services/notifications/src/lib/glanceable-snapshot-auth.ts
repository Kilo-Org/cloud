import type { MintBinding, ServiceTokenError } from '@kilocode/service-token-client';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readStsToken,
  senderAuth,
  type SenderAuth,
  type StsTokenUnavailableReason,
} from '@kilocode/worker-utils/sts-sender';
import { readNotificationsSecret, type NotificationsSecretsEnv } from '../secrets';

/**
 * The token this Worker presents to the web app's glanceable snapshot route
 * (`apps/web/src/app/api/internal/glanceable-agents-snapshot/route.ts`). STS grants it only to the
 * `notifications` workload; until the scope is in `STS_SCOPE_REGISTRY` and the grant is in
 * `services/sts/policy/notifications.yaml`, STS refuses it and nothing is sent.
 */
export const GLANCEABLE_SNAPSHOT_READ = {
  audience: 'web',
  scope: 'web:glanceable-snapshot.read',
} as const;

/**
 * The web app's production origin. This Worker binds only production STS, so its `web` token goes
 * to this origin and nowhere else.
 */
export const WEB_PRODUCTION_ORIGIN = 'https://app.kilo.ai';

/**
 * `GLANCEABLE_SNAPSHOT_SENDER_AUTH` is this request's switch outside production
 * (`@kilocode/worker-utils/sts-sender`): unset, empty or `legacy` sends the internal API secret in
 * `X-Internal-Secret`, exactly as before this switch; `sts` sends only a
 * `web:glanceable-snapshot.read` STS service token in `Authorization: Bearer`, and only to
 * `WEB_PRODUCTION_ORIGIN`, never the internal secret and no return to it without a token. Any
 * other value sends nothing. Production (`WORKER_ENV=production`, the marker `src/secrets.ts`
 * reads too) always sends STS: the deployed Worker has no selector, and its `wrangler.jsonc`
 * pins nothing. Local `wrangler dev` keeps the selector (`.dev.vars.example` sets `legacy`).
 */
export type GlanceableSnapshotAuthEnv = NotificationsSecretsEnv & {
  GLANCEABLE_SNAPSHOT_SENDER_AUTH?: string;
  STS?: MintBinding;
};

export type GlanceableSnapshotAuthFailure =
  | 'invalid_auth'
  | 'internal_secret_missing'
  | 'origin_mismatch'
  | StsTokenUnavailableReason;

/** The headers of one snapshot request, or why it is not sent. */
export type GlanceableSnapshotAuth =
  | { kind: 'headers'; headers: Record<string, string> }
  | {
      kind: 'unavailable';
      reason: GlanceableSnapshotAuthFailure;
      deniedReason?: ServiceTokenError['deniedReason'];
      retryAfterSeconds?: number;
      errorName?: string;
    };

function originOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

/**
 * The mode of one request: production always sends STS, every other environment reads the
 * switch. `WORKER_ENV` is the same production marker `src/secrets.ts` reads.
 */
function senderAuthMode(env: GlanceableSnapshotAuthEnv): SenderAuth | null {
  if (env.WORKER_ENV === 'production') return 'sts';
  return senderAuth(env.GLANCEABLE_SNAPSHOT_SENDER_AUTH);
}

/**
 * The credential of one snapshot request to `baseUrl`. `ctx` is the invocation (the user Durable
 * Object): a token renewal or a bundle revalidation runs under its `waitUntil`.
 */
export async function glanceableSnapshotAuth(
  env: GlanceableSnapshotAuthEnv,
  baseUrl: string,
  ctx: SecretsExecutionContext
): Promise<GlanceableSnapshotAuth> {
  const mode = senderAuthMode(env);
  if (mode === null) return { kind: 'unavailable', reason: 'invalid_auth' };

  if (mode === 'legacy') {
    let secret: string;
    try {
      secret = await readNotificationsSecret(env, 'INTERNAL_API_SECRET', ctx);
    } catch {
      return { kind: 'unavailable', reason: 'internal_secret_missing' };
    }
    return secret
      ? { kind: 'headers', headers: { 'x-internal-secret': secret } }
      : { kind: 'unavailable', reason: 'internal_secret_missing' };
  }

  if (originOf(baseUrl) !== WEB_PRODUCTION_ORIGIN) {
    return { kind: 'unavailable', reason: 'origin_mismatch' };
  }
  const read = await readStsToken(env.STS, GLANCEABLE_SNAPSHOT_READ, ctx);
  return read.kind === 'token'
    ? { kind: 'headers', headers: { authorization: `Bearer ${read.token}` } }
    : read;
}
