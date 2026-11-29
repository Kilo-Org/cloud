import { AdmitExportSchema, DownloadRequestSchema } from './contracts';
import type { ExportEnv } from './worker';
import type { ExportQueueMessage } from './contracts';
import type { StateDb } from './databases';
import { timingSafeEqual } from '@kilocode/encryption';
import { createR2Client } from '@kilocode/worker-utils/r2-client';
import { verifyKiloToken } from '@kilocode/worker-utils/kilo-token';
import { extractBearerToken } from '@kilocode/worker-utils';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
  USER_DATA_EXPORT_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { logExportEvent, safeError } from './observability';
import { compareUserDataExportSecrets, readUserDataExportSecret } from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  RESOURCE_METADATA_PATH,
  userBearerAcceptance,
  type UserBearerEnv,
  type UtsUserGate,
} from '@kilocode/worker-uts-auth';
import {
  userDataExportGate,
  userDataExportUtsRouteName,
  withinExportAssertionBounds,
  type UserDataExportUtsRouteName,
} from './uts-route';
import {
  isWorkerExportSchedule,
  runWorkerExporter,
} from '../../../scripts/secrets-migration/batch-copy/worker-exporter.mjs';

const DOWNLOAD_EXPIRES_SECONDS = 300;
const DOWNLOAD_CONTENT_DISPOSITION = 'attachment; filename="kilo-data-export.jsonl.gz"';
const MAX_INTERNAL_REQUEST_BYTES = 16_384;

function downloadExpiration(objectExpiresAt: string, now: number = Date.now()) {
  const remainingSeconds = Math.floor((new Date(objectExpiresAt).getTime() - now) / 1000);
  if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) return null;
  const expiresIn = Math.min(DOWNLOAD_EXPIRES_SECONDS, remainingSeconds);
  return { expiresIn, expiresAt: new Date(now + expiresIn * 1000).toISOString() };
}

function authorized(request: Request, expected: string): boolean {
  const received = request.headers.get('x-internal-api-key');
  return Boolean(received && timingSafeEqual(received, expected));
}

/**
 * The outcome of authenticating one request. A secret read that fails (a missing binding, an
 * unrecognised `SECRETS_SOURCE`, an unavailable STS bundle) is a dependency failure the sender
 * retries; a bad or missing credential is the caller's problem. They answer differently, so a
 * cutover rollback or an STS outage is not reported as an authorization failure. A refused UTS
 * token answers the gate's own response: 401/403 with its challenge, 503 with Retry-After while
 * the feed is down, or 500 for an unknown mode.
 */
type Authentication =
  | { status: 'authenticated'; userId: string }
  | { status: 'unauthorized' }
  | { status: 'unavailable' }
  | { status: 'refused'; response: Response };

function userBearerEnv(env: ExportEnv): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.WORKER_ENV, feed: env.UTS_FEED };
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

/**
 * Two independent proofs: the internal API key shows the web server sent the request, and the
 * bearer names the user. The key is checked first, whatever the bearer. The bearer is a legacy
 * assertion, or, on a route with a UTS contract and in a mode that admits it, a UTS access token
 * held to the same 5-minute bound. In `legacy-only` mode (the default) the UTS branch is skipped
 * without any lookup.
 */
async function authenticatedUserId(
  request: Request,
  env: ExportEnv,
  ctx?: SecretsExecutionContext,
  gate: UtsUserGate<UserDataExportUtsRouteName> = userDataExportGate
): Promise<Authentication> {
  // Both secrets are read before any credential is judged: when the second read fails, answering
  // 401 to a wrong key and 503 to a right one would tell the caller its candidate key is valid.
  // They are read one after the other so the second waits on the first instead of polling.
  let internalApiSecret: string;
  let nextAuthSecret: string;
  try {
    internalApiSecret = await readUserDataExportSecret(env, 'INTERNAL_API_SECRET', ctx);
    nextAuthSecret = await readUserDataExportSecret(env, 'NEXTAUTH_SECRET', ctx);
  } catch {
    return { status: 'unavailable' };
  }
  if (!authorized(request, internalApiSecret)) return { status: 'unauthorized' };
  const token = extractBearerToken(request.headers.get('authorization'));

  let userId: string | null;
  const acceptance = userBearerAcceptance(env.USER_BEARER_ACCEPT);
  const legacyOnly = acceptance?.legacy === true && !acceptance.uts;
  const compare = env.SECRETS_COMPARE_ENABLED === 'true' && ctx !== undefined;
  const route =
    compare || !legacyOnly
      ? userDataExportUtsRouteName(request.method, new URL(request.url).pathname)
      : null;
  const decision =
    legacyOnly || route === null
      ? ({ kind: 'legacy' } as const)
      : await gate.decide(token, userBearerEnv(env), route, promise => ctx?.waitUntil(promise));
  if (decision.kind === 'refused') return { status: 'refused', response: decision.response };
  if (decision.kind === 'uts') {
    if (!withinExportAssertionBounds(decision.claims)) return { status: 'unauthorized' };
    userId = decision.caller.userId;
  } else {
    if (!token) return { status: 'unauthorized' };
    userId = await legacyUserId(token, nextAuthSecret);
    if (userId === null) return { status: 'unauthorized' };
  }
  // Both credentials are accepted: the shared secret and the caller's own user proof.
  observeInternalAuth(
    'user-data-export',
    'internal',
    'legacy_shared_secret',
    callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
  );
  if (compare && route !== null) {
    compareUserDataExportSecrets(env, ctx, {
      route,
      secret: 'INTERNAL_API_SECRET',
      selected: internalApiSecret,
    });
    if (decision.kind === 'legacy') {
      compareUserDataExportSecrets(env, ctx, {
        route,
        secret: 'NEXTAUTH_SECRET',
        selected: nextAuthSecret,
      });
    }
  }
  return { status: 'authenticated', userId };
}

async function dispatchExport(
  message: ExportQueueMessage,
  kiloUserId: string,
  state: Pick<StateDb, 'exportGenerationBelongsToUser' | 'markOutboxGenerationSent'>,
  queue: Pick<Queue<ExportQueueMessage>, 'send'>
): Promise<'accepted' | 'not_found'> {
  if (
    !(await state.exportGenerationBelongsToUser(message.exportId, message.generation, kiloUserId))
  )
    return 'not_found';
  await queue.send(message);
  await state.markOutboxGenerationSent(message.exportId, message.generation);
  return 'accepted';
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
    // RFC 9728 metadata, named by every UTS 401 challenge; absent while the Worker admits no UTS.
    if (
      request.method === 'GET' &&
      url.pathname === RESOURCE_METADATA_PATH &&
      userBearerAcceptance(env.USER_BEARER_ACCEPT)?.uts === true
    ) {
      return userDataExportGate.metadata(userBearerEnv(env));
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
      logExportEvent('warn', 'export_http_unauthorized', {
        method: request.method,
        path: url.pathname,
      });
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
        const { createStateDb } = await import('./databases');
        const state = createStateDb(env.PRIMARY_STATE_DB);
        if (
          (await dispatchExport(parsed.data, kiloUserId, state, env.EXPORT_QUEUE)) === 'not_found'
        ) {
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
        const expiration = downloadExpiration(object.expires_at);
        if (!expiration) {
          logExportEvent('warn', 'export_download_expired', { exportId: parsed.data.exportId });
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
        const signer = createR2Client({
          accessKeyId,
          secretAccessKey,
          endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        });
        const downloadUrl = await signer.getSignedURL(
          env.R2_BUCKET_NAME,
          object.r2_object_key,
          expiration.expiresIn,
          { responseContentDisposition: DOWNLOAD_CONTENT_DISPOSITION }
        );
        if (env.SECRETS_COMPARE_ENABLED === 'true') {
          compareUserDataExportSecrets(env, ctx, { route: 'download_signing', selected: keyPair });
        }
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
    controller: ScheduledController,
    env: ExportEnv,
    ctx?: ExecutionContext
  ): Promise<void> {
    if (isWorkerExportSchedule(controller)) {
      await runWorkerExporter(controller, env, 'user-data-export');
      return;
    }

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

export const __test__ = { downloadExpiration, readJson, authenticatedUserId, dispatchExport };
