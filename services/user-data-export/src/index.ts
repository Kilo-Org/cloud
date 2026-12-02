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
import { EXPORT_DISPATCH_TARGET_HEADER, verifyExportDispatchTarget } from '@kilocode/worker-utils';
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
});

/**
 * A download link's TTL and deadline from one precise sample. At least one full second must
 * remain before the export's retention deadline: the signature is dated to the second, so a
 * shorter remainder would sign a link that expires before it can be used.
 */
function downloadExpiration(objectExpiresAt: string, now: number = Date.now()) {
  const deadline = new Date(objectExpiresAt).getTime();
  if (!Number.isFinite(deadline) || deadline - now < 1000) return null;
  const signedAt = Math.floor(now / 1000) * 1000;
  const expiresIn = Math.min(DOWNLOAD_EXPIRES_SECONDS, Math.floor((deadline - signedAt) / 1000));
  return { signedAt, expiresIn, expiresAt: new Date(signedAt + expiresIn * 1000).toISOString() };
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
  | { status: 'authenticated'; userId: string; personalDispatchOnly?: true }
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
      const acceptance = internalCredentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT);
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
  const acceptance = userBearerAcceptance(env.USER_BEARER_ACCEPT);
  const legacyOnly = acceptance?.legacy === true && !acceptance.uts;
  const compare = env.SECRETS_COMPARE_ENABLED === 'true' && ctx !== undefined;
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
  if (compare && route !== null) {
    if (internalApiSecret !== undefined) {
      compareUserDataExportSecrets(env, ctx, {
        route,
        secret: 'INTERNAL_API_SECRET',
        selected: internalApiSecret,
      });
    }
    if (decision.kind === 'legacy' && nextAuthSecret !== undefined) {
      compareUserDataExportSecrets(env, ctx, {
        route,
        secret: 'NEXTAUTH_SECRET',
        selected: nextAuthSecret,
      });
    }
  }
  return decision.kind === 'uts' && route === 'dispatch'
    ? { status: 'authenticated', userId, personalDispatchOnly: true }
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
  kiloUserId: string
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
    exportId: message.exportId,
    generation: message.generation,
  });
  return matched ? 'match' : 'mismatch';
}

async function dispatchExport(
  message: ExportQueueMessage,
  caller: { kind: 'user'; kiloUserId: string; personalOnly?: true } | { kind: 'service' },
  state: Pick<StateDb, 'claimOutboxGeneration' | 'releaseOutboxClaim'>,
  queue: Pick<Queue<ExportQueueMessage>, 'send'>
): Promise<'accepted' | 'not_found' | 'unavailable'> {
  // One atomic claim carries the owner, the subject kind, the exact generation and the pending
  // status. A claim that loses to a concurrent request, a stale generation or another account
  // never reaches the queue, so the check and the send are one decision.
  if (
    !(await state.claimOutboxGeneration({
      exportId: message.exportId,
      generation: message.generation,
      operation: 'generate',
      caller,
    }))
  )
    return 'not_found';
  try {
    await queue.send(message);
  } catch {
    // The send never left: put the row back so the scheduled sender retries it.
    await state.releaseOutboxClaim(message.exportId, message.generation);
    return 'unavailable';
  }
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
    if (request.method === 'GET' && url.pathname === serviceReceiver.metadataPath) {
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
        const target =
          authentication.personalDispatchOnly === true
            ? await admitDispatchTarget(request, env, ctx, parsed.data, kiloUserId)
            : 'match';
        if (target !== 'match') {
          // A user proof names its owner only; the target binding is what makes it authorize one
          // export and generation. Refuse before any state is read.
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
          authentication.personalDispatchOnly === true
            ? { kind: 'user', kiloUserId, personalOnly: true }
            : { kind: 'user', kiloUserId },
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

export const __test__ = { downloadExpiration, readJson, authenticatedUserId, dispatchExport };
