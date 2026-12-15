import {
  AUDIT_BATCH_MAX_COMPRESSED_BYTES,
  LOCAL_STS_ISSUER,
  STS_CREDENTIAL_ISSUANCE_PUBLISH,
  STS_ISSUERS,
  stsAdditionalIssuers,
  decodeAuditBatch,
  encodeAuditBatch,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import type { Env } from './env';
import { readAtMost } from './relay/archive';
import { CREDENTIAL_ISSUANCE_QUEUES, streamRefusal } from './relay/stream-producer';

export const CREDENTIAL_ISSUANCE_PATH = '/v1/credential-issuance/batches';
export const CREDENTIAL_ISSUANCE_METADATA_PATH = `/.well-known/oauth-protected-resource${CREDENTIAL_ISSUANCE_PATH}`;
const { audience, scope } = STS_CREDENTIAL_ISSUANCE_PUBLISH;
const ENDPOINTS = {
  production: {
    stsEnvironment: 'production',
    issuer: STS_ISSUERS.production,
    origin: 'https://audit-relay.kiloapps.io',
  },
  development: {
    stsEnvironment: 'development',
    issuer: LOCAL_STS_ISSUER,
    origin: 'http://localhost:8820',
  },
} as const;

type Deployment = keyof typeof ENDPOINTS;
function makeVerifier(deployment: Deployment, secondary: string | undefined) {
  const { stsEnvironment, issuer, origin } = ENDPOINTS[deployment];
  const additionalIssuers = stsAdditionalIssuers(stsEnvironment, issuer, secondary);
  if (additionalIssuers === null) return null;
  return createVerifier({
    audience,
    environment: stsEnvironment,
    resourceMetadataUrl: `${origin}${CREDENTIAL_ISSUANCE_METADATA_PATH}`,
    sts: {
      issuer,
      ...(additionalIssuers.length === 0 ? {} : { additionalIssuers }),
      jwks: httpJwksSource(issuer),
    },
  });
}
const verifiers: Partial<Record<string, Verifier<false> | null>> = {};

function reply(status: number, error?: string): Response {
  const headers = { 'cache-control': 'no-store' };
  return error === undefined
    ? new Response(null, { status, headers })
    : Response.json({ error }, { status, headers });
}

/** A stalled authenticated body read is cancelled after this long instead of pinning the relay. */
export const CREDENTIAL_ISSUANCE_READ_DEADLINE_MS = 10_000;

/**
 * Reads a capped body under an end-to-end deadline: on expiry the stream is cancelled, so a
 * publisher that stalls mid-body cannot pin the read (and its decode/re-encode work) forever.
 */
export async function readBodyWithDeadline(
  stream: ReadableStream<unknown>,
  limit: number,
  deadlineMs: number
): Promise<Uint8Array<ArrayBuffer> | null> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('credential issuance body read deadline')),
    deadlineMs
  );
  try {
    return await readAtMost(stream, limit, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function handleCredentialIssuanceIngress(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  if (env.CREDENTIAL_ISSUANCE_RECEIPTS !== 'true') return reply(404, 'not_found');
  const deployment = env.AUDIT_ENVIRONMENT;
  if (!Object.hasOwn(ENDPOINTS, deployment)) return reply(503, 'temporarily_unavailable');
  const endpoint = ENDPOINTS[deployment];
  const queue = env.CREDENTIAL_ISSUANCE_WEB_QUEUE;
  if (!queue) return reply(503, 'temporarily_unavailable');

  if (request.method === 'GET') {
    return Response.json({
      resource: `${endpoint.origin}${CREDENTIAL_ISSUANCE_PATH}`,
      authorization_servers: [endpoint.issuer],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    });
  }

  const verifier = (verifiers[`${deployment}|${env.STS_ISSUER_SECONDARY ?? ''}`] ??= makeVerifier(
    deployment,
    env.STS_ISSUER_SECONDARY
  ));
  if (verifier === null) return reply(503, 'temporarily_unavailable');
  const result = await verifier.verify(
    request,
    { issuer: 'sts', scope },
    {
      waitUntil: promise => ctx.waitUntil(promise),
    }
  );
  if (!result.ok) return failureResponse(result);
  if (result.caller.kind !== 'service' || result.caller.workload !== 'web') {
    return reply(403, 'access_denied');
  }
  if (request.headers.get('content-type') !== 'application/gzip') {
    return reply(415, 'unsupported_media_type');
  }
  if (request.body === null) return reply(400, 'invalid_batch');

  let envelope: Uint8Array;
  try {
    const body = await readBodyWithDeadline(
      request.body,
      AUDIT_BATCH_MAX_COMPRESSED_BYTES,
      CREDENTIAL_ISSUANCE_READ_DEADLINE_MS
    );
    if (body === null) return reply(413, 'batch_too_large');
    const batch = await decodeAuditBatch(body);
    if (streamRefusal(batch, CREDENTIAL_ISSUANCE_QUEUES[deployment].web, deployment) !== null) {
      return reply(400, 'invalid_batch');
    }
    envelope = await encodeAuditBatch(batch);
  } catch {
    return reply(400, 'invalid_batch');
  }
  try {
    await queue.send(envelope, { contentType: 'bytes' });
  } catch {
    console.error(JSON.stringify({ event: 'audit_relay.credential_issuance_enqueue_failed' }));
    return reply(503, 'temporarily_unavailable');
  }
  return reply(202);
}
