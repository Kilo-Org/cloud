import { AdmitExportSchema, DownloadRequestSchema } from './contracts';
import { clientGeoContext } from '@kilocode/worker-utils/client-geo';
import { clientGeoHashKey } from './secrets';
import type { ExportEnv } from './worker';
import type { ExportQueueMessage } from './contracts';
import { dispatchExport } from './dispatch';
import { timingSafeEqual } from '@kilocode/encryption';
import { createR2Client } from '@kilocode/worker-utils/r2-client';
import { verifyKiloToken } from '@kilocode/worker-utils/kilo-token';
import { extractBearerToken } from '@kilocode/worker-utils';
import {
  INTERNAL_CALLER_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  internalCredentialAcceptance,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import {
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
} from '@kilocode/sts-contracts';
import {
  USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
  USER_DATA_EXPORT_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  EXPORT_DISPATCH_TARGET_HEADER,
  verifyExportDispatchTarget,
} from '@kilocode/worker-utils/export-dispatch-target';
import { logExportEvent, safeError } from './observability';
import { readUserDataExportSecret } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  RESOURCE_METADATA_PATH,
  type UserBearerEnv,
  type UtsUserGate,
} from '@kilocode/worker-uts-auth';
import {
  userDataExportGate,
  userDataExportUtsRouteName,
  withinExportAssertionBounds,
  type UserDataExportUtsRouteName,
} from './uts-route';

const DOWNLOAD_EXPIRES_SECONDS = 300;
const DOWNLOAD_CONTENT_DISPOSITION = 'attachment; filename="kilo-data-export.jsonl.gz"';
const MAX_INTERNAL_REQUEST_BYTES = 16_384;
const LEGACY_SERVICE_HEADER = 'x-internal-api-key';

const SERVICE_ROUTES = {
  dispatch: {
    label: 'dispatch',
    scope: STS_USER_DATA_EXPORT_DISPATCH.scope,
    workloads: ['web'],
    legacyHeader: LEGACY_SERVICE_HEADER,
  },
  download: {
    label: 'download',
    scope: STS_USER_DATA_EXPORT_DOWNLOAD.scope,
    workloads: ['web'],
    legacyHeader: LEGACY_SERVICE_HEADER,
  },
} satisfies Record<UserDataExportUtsRouteName, InternalRouteContract>;

const serviceReceiver = createInternalServiceReceiver({
  receiver: 'user-data-export',
  audience: STS_USER_DATA_EXPORT_DISPATCH.audience,
  routes: [SERVICE_ROUTES.dispatch, SERVICE_ROUTES.download],
  resourcePath: '/internal/exports',
  authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  // Production requires the STS service token without a selector, so no deployment mode can
  // admit the shared key there; the switch governs non-production deployments. A shared-key
  // rollback must restore the INTERNAL_API_SECRET grant in
  // services/sts/policy/user-data-export.yaml and deploy it first, because every read goes over STS.
  production: env => env.WORKER_ENV === 'production',
});

/**
 * A download link's TTL and deadline from one precise sample. At least one full second must
 * remain before the export's retention deadline: the signature is dated to the second, so a
 * shorter remainder would sign a link that expires before it can be used.
 */
function downloadExpiration(objectExpiresAt: string, now: number = Date.now()) {
  const deadline = new Date(objectExpiresAt).getTime();
  if (!Number.isFinite(deadline)) return null;
  const signedAt = Math.floor(now / 1000) * 1000;
  const expiresIn = Math.min(DOWNLOAD_EXPIRES_SECONDS, Math.floor((deadline - signedAt) / 1000));
  const signedDeadline = signedAt + expiresIn * 1000;
  // The signature is dated to the whole second, so the signed deadline, not the raw export
  // deadline, must still leave a full second to use the link.
  if (signedDeadline - now < 1000) return null;
  return { signedAt, expiresIn, expiresAt: new Date(signedDeadline).toISOString() };
}

/**
 * A failed STS secret read is a dependency failure the sender retries. A bad or missing
 * credential is the caller's problem, so an STS outage must not look like a refusal. A refused UTS
 * token answers the gate's own response: 401/403 with its challenge, 503 with Retry-After while
 * the feed is down, or 500 for an unknown mode.
 */
type Authentication =
  | { status: 'authenticated'; userId: string; utsDispatchJti?: string }
  | { status: 'unauthorized' }
  | { status: 'unavailable' }
  | { status: 'refused'; response: Response };

function userBearerEnv(env: ExportEnv): UserBearerEnv {
  return { environment: env.WORKER_ENV, feed: env.UTS_FEED };
}

/** The legacy assertion's user, held to its 5-minute bound; null when it does not verify. */
async function legacyUserId(token: string, nextAuthSecret: string): Promise<string | null> {
  const verified = await verifyKiloToken(token, nextAuthSecret, {
    audience: USER_DATA_EXPORT_AUDIENCE,
  }).then(
    payload => ({ payload }),
    () => undefined
  );
  if (verified === undefined) return null;
  const { payload } = verified;
  const now = Math.floor(Date.now() / 1000);
  if (
    payload.iat === undefined ||
    payload.exp === undefined ||
    payload.iat > now + 30 ||
    payload.exp - payload.iat > USER_DATA_EXPORT_ASSERTION_TTL_SECONDS
  ) {
    return null;
  }
  return payload.kiloUserId;
}

/** The export owner is authenticated independently of the web service credential. */
async function authenticatedUserId(
  request: Request,
  env: ExportEnv,
  ctx?: SecretsExecutionContext,
  gate: UtsUserGate<UserDataExportUtsRouteName> = userDataExportGate
): Promise<Authentication> {
  const route = userDataExportUtsRouteName(request.method, new URL(request.url).pathname);
  let internalApiSecret: string | undefined;
  let nextAuthSecret: string | undefined;
  async function checkLegacy(): Promise<Response | null> {
    // Read both secrets before judging the shared key; a user-assertion dependency failure must
    // not distinguish a valid shared key from a wrong one.
    internalApiSecret = await readUserDataExportSecret(env, 'INTERNAL_API_SECRET', ctx);
    nextAuthSecret = await readUserDataExportSecret(env, 'NEXTAUTH_SECRET', ctx);
    const provided = request.headers.get(LEGACY_SERVICE_HEADER);
    return provided && timingSafeEqual(provided, internalApiSecret)
      ? null
      : Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    if (route === null) {
      const acceptance = internalCredentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT, {
        production: env.WORKER_ENV === 'production',
      });
      if (acceptance?.legacy !== true || acceptance.sts) {
        return { status: 'refused', response: new Response(null, { status: 404 }) };
      }
      if ((await checkLegacy()) !== null) return { status: 'unauthorized' };
    } else {
      const refusal = await serviceReceiver.admit(
        request,
        env,
        SERVICE_ROUTES[route],
        checkLegacy,
        {
          waitUntil: promise => ctx?.waitUntil(promise),
        }
      );
      if (refusal !== null) {
        return internalApiSecret === undefined
          ? { status: 'refused', response: refusal }
          : { status: 'unauthorized' };
      }
    }
  } catch {
    return { status: 'unavailable' };
  }
  const token = extractBearerToken(request.headers.get('authorization'));

  let userId: string | null;
  const decision =
    route === null
      ? ({ kind: 'legacy' } as const)
      : await gate.decide(token, userBearerEnv(env), route, promise => ctx?.waitUntil(promise));
  if (decision.kind === 'refused') return { status: 'refused', response: decision.response };
  if (decision.kind === 'uts') {
    if (!withinExportAssertionBounds(decision.claims)) return { status: 'unauthorized' };
    userId = decision.caller.userId;
  } else {
    if (!token) return { status: 'unauthorized' };
    try {
      nextAuthSecret ??= await readUserDataExportSecret(env, 'NEXTAUTH_SECRET', ctx);
    } catch {
      return { status: 'unavailable' };
    }
    userId = await legacyUserId(token, nextAuthSecret);
    if (userId === null) return { status: 'unauthorized' };
  }
  if (internalApiSecret !== undefined) {
    observeInternalAuth(
      'user-data-export',
      'internal',
      'legacy_shared_secret',
      callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
    );
  }
  return decision.kind === 'uts' && route === 'dispatch'
    ? { status: 'authenticated', userId, utsDispatchJti: decision.claims.jti }
    : { status: 'authenticated', userId };
}

/**
 * The target binding a scoped user proof must carry. A secret read that fails is the same
 * dependency failure the rest of the auth path reports; a binding that disagrees with the body is
 * the caller's problem.
 */
async function admitDispatchTarget(
  request: Request,
  env: ExportEnv,
  ctx: SecretsExecutionContext | undefined,
  message: ExportQueueMessage,
  kiloUserId: string,
  utsJti: string
): Promise<'match' | 'mismatch' | 'unavailable'> {
  let secret: string;
  try {
    secret = await readUserDataExportSecret(env, 'NEXTAUTH_SECRET', ctx);
  } catch {
    return 'unavailable';
  }
  const matched = await verifyExportDispatchTarget({
    token: request.headers.get(EXPORT_DISPATCH_TARGET_HEADER),
    secret,
    kiloUserId,
    utsJti,
    exportId: message.exportId,
    generation: message.generation,
  });
  return matched ? 'match' : 'mismatch';
}

async function readJson(request: Request): Promise<unknown> {
  const length = request.headers.get('content-length');
  if (length && Number(length) > MAX_INTERNAL_REQUEST_BYTES)
    throw new Error('Request body is too large');
  if (!request.body) return null;
  const bodyStream = request.body as ReadableStream<Uint8Array>;
  const reader = bodyStream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const result = await reader.read();
    if (result.done) break;
    size += result.value.byteLength;
    if (size > MAX_INTERNAL_REQUEST_BYTES) {
      await reader.cancel('Request body is too large');
      throw new Error('Request body is too large');
    }
    chunks.push(result.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(body)) as unknown;
}

export default {
  async fetch(request: Request, env: ExportEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, service: 'user-data-export' });
    }
    // RFC 9728 metadata, named by every UTS 401 challenge.
    if (request.method === 'GET' && url.pathname === RESOURCE_METADATA_PATH) {
      return userDataExportGate.metadata(userBearerEnv(env));
    }
    if (request.method === 'GET' && url.pathname === serviceReceiver.metadataPath) {
      // The challenge every production 401 sends must resolve against the same pinned profile.
      const metadata = serviceReceiver.protectedResourceMetadata(env);
      if (metadata !== null) return metadata;
    }
    const authentication = await authenticatedUserId(request, env, ctx);
    if (authentication.status === 'unavailable') {
      logExportEvent('error', 'export_http_auth_unavailable', {
        method: request.method,
        path: url.pathname,
      });
      return Response.json(
        { error: 'Authentication unavailable' },
        { status: 503, headers: { 'Retry-After': '30' } }
      );
    }
    if (authentication.status !== 'authenticated') {
      // The refusal is already decided. The line is scheduled, never awaited: a cold STS bundle
      // must not delay it, and a request that presented the retired shared key must not read the
      // bundle at all (its line then omits the network hash).
      const log = (async () => {
        const hashKey = request.headers.has(LEGACY_SERVICE_HEADER)
          ? undefined
          : await clientGeoHashKey(env, ctx);
        logExportEvent('warn', 'export_http_unauthorized', {
          method: request.method,
          path: url.pathname,
          ...(await clientGeoContext(request, { hashKey })),
        });
      })();
      if (ctx !== undefined) ctx.waitUntil(log);
      else void log;
      return authentication.status === 'refused'
        ? authentication.response
        : Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const kiloUserId = authentication.userId;
    try {
      if (request.method === 'POST' && url.pathname === '/internal/exports/dispatch') {
        const parsed = AdmitExportSchema.safeParse(await readJson(request));
        if (!parsed.success) {
          logExportEvent('warn', 'export_http_invalid_request', {
            operation: 'dispatch',
            validationIssueCount: parsed.error.issues.length,
          });
          return Response.json({ error: 'Invalid export dispatch' }, { status: 400 });
        }
        const utsJti = authentication.utsDispatchJti;
        const target =
          utsJti === undefined
            ? 'match'
            : await admitDispatchTarget(request, env, ctx, parsed.data, kiloUserId, utsJti);
        if (target !== 'match') {
          // A target is valid only for this bearer and body. Refuse before reading state.
          logExportEvent('warn', 'export_dispatch_target_refused', {
            exportId: parsed.data.exportId,
            generation: parsed.data.generation,
            reason: target === 'unavailable' ? 'unavailable' : 'mismatch',
          });
          return target === 'unavailable'
            ? Response.json(
                { error: 'Authentication unavailable' },
                { status: 503, headers: { 'Retry-After': '30' } }
              )
            : Response.json({ error: 'Unauthorized' }, { status: 401 });
        }
        const { createStateDb } = await import('./databases');
        const state = createStateDb(env.PRIMARY_STATE_DB);
        const dispatched = await dispatchExport(
          parsed.data,
          utsJti === undefined
            ? { kind: 'user', kiloUserId }
            : { kind: 'user', kiloUserId, personalOnly: true },
          state,
          env.EXPORT_QUEUE
        );
        if (dispatched === 'unavailable') {
          logExportEvent('error', 'export_dispatch_unavailable', {
            exportId: parsed.data.exportId,
            generation: parsed.data.generation,
          });
          return Response.json(
            { error: 'Dispatch unavailable' },
            { status: 503, headers: { 'Retry-After': '30' } }
          );
        }
        if (dispatched === 'not_found') {
          logExportEvent('warn', 'export_dispatch_not_found', {
            exportId: parsed.data.exportId,
            generation: parsed.data.generation,
          });
          return Response.json({ error: 'Export not found' }, { status: 404 });
        }
        logExportEvent('info', 'export_dispatch_accepted', {
          exportId: parsed.data.exportId,
          generation: parsed.data.generation,
        });
        return Response.json({ accepted: true }, { status: 202 });
      }
      if (request.method === 'POST' && url.pathname === '/internal/exports/download') {
        const parsed = DownloadRequestSchema.safeParse(await readJson(request));
        if (!parsed.success) {
          logExportEvent('warn', 'export_http_invalid_request', {
            operation: 'download',
            validationIssueCount: parsed.error.issues.length,
          });
          return Response.json({ error: 'Invalid download request' }, { status: 400 });
        }
        const { createStateDb } = await import('./databases');
        const object = await createStateDb(env.PRIMARY_STATE_DB).readyObject(
          parsed.data.exportId,
          kiloUserId
        );
        if (!object) {
          logExportEvent('warn', 'export_download_not_found', { exportId: parsed.data.exportId });
          return Response.json({ error: 'Export not found' }, { status: 404 });
        }
        let keyPair: [string, string];
        try {
          keyPair = await Promise.all([
            readUserDataExportSecret(env, 'R2_ACCESS_KEY_ID', ctx),
            readUserDataExportSecret(env, 'R2_SECRET_ACCESS_KEY', ctx),
          ]);
        } catch (error) {
          // A source failure is the same dependency failure the auth path reports as 503, not a
          // client error: the sender retries instead of treating its request as malformed.
          logExportEvent('error', 'export_download_secret_unavailable', {
            exportId: parsed.data.exportId,
            ...safeError(error),
          });
          return Response.json(
            { error: 'Signing unavailable' },
            { status: 503, headers: { 'Retry-After': '30' } }
          );
        }
        const [accessKeyId, secretAccessKey] = keyPair;
        // One precise sample decides whether the export still has a usable second; the date,
        // TTL and returned deadline then come from the same second-rounded timestamp, so the
        // URL can never outlive `expiresAt` or the export's retention deadline.
        const sampledAt = Date.now();
        const expiration = downloadExpiration(object.expires_at, sampledAt);
        if (!expiration) {
          logExportEvent('warn', 'export_download_expired', { exportId: parsed.data.exportId });
          return Response.json({ error: 'Export not found' }, { status: 404 });
        }
        const signer = createR2Client({
          accessKeyId,
          secretAccessKey,
          endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        });
        const downloadUrl = await signer.getSignedURL(
          env.R2_BUCKET_NAME,
          object.r2_object_key,
          expiration.expiresIn,
          {
            responseContentDisposition: DOWNLOAD_CONTENT_DISPOSITION,
            signingTime: expiration.signedAt,
          }
        );
        logExportEvent('info', 'export_download_signed', {
          exportId: parsed.data.exportId,
          expiresInSeconds: expiration.expiresIn,
        });
        return Response.json(
          { downloadUrl, expiresAt: expiration.expiresAt },
          { headers: { 'cache-control': 'private, no-store' } }
        );
      }
      return Response.json({ error: 'Not found' }, { status: 404 });
    } catch (error) {
      logExportEvent('error', 'export_http_failed', {
        method: request.method,
        path: url.pathname,
        ...safeError(error),
      });
      return Response.json({ error: 'Invalid request' }, { status: 400 });
    }
  },
  async queue(batch: MessageBatch<unknown>, env: ExportEnv): Promise<void> {
    const { consumeDeadLetterBatch, consumeExportBatch } = await import('./worker');
    if (batch.queue.endsWith('-dlq')) await consumeDeadLetterBatch(batch, env);
    else await consumeExportBatch(batch, env);
  },
  async scheduled(
    _controller: ScheduledController,
    env: ExportEnv,
    ctx?: ExecutionContext
  ): Promise<void> {
    const { reconcile } = await import('./worker');
    const startedAt = Date.now();
    logExportEvent('info', 'export_reconcile_started');
    try {
      await reconcile(env, ctx);
      logExportEvent('info', 'export_reconcile_completed', {
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      logExportEvent('error', 'export_reconcile_failed', {
        durationMs: Date.now() - startedAt,
        ...safeError(error),
      });
      throw error;
    }
  },
} satisfies ExportedHandler<ExportEnv>;

export const __test__ = { downloadExpiration, readJson, authenticatedUserId };
