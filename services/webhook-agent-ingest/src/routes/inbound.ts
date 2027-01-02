import { Hono, type Context } from 'hono';
import type { HonoContext } from '../index';
import {
  TRIGGER_ID_MAX_LENGTH,
  TRIGGER_ID_PATTERN,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { MAX_PAYLOAD_SIZE } from '../util/constants';
import { logger } from '../util/logger';
import { resError, resSuccess } from '@kilocode/worker-utils';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { decodeUserIdFromPath } from '@kilocode/worker-utils/user-id-encoding';
import { buildTriggerDOKey, getTriggerDOStub } from '../util/trigger-do';

function assertNever(value: never): never {
  throw new Error(`Unexpected captureRequest error: ${String(value)}`);
}

const RATE_LIMIT_PERIOD_SECONDS = 60;

/** Owner IDs look like a UUID or `oauth/<provider>:<id>`; this only refuses what neither could be. */
const OWNER_ID_PATTERN = /^[\x21-\x7e]{1,256}$/;

const inbound = new Hono<HonoContext>();

inbound.all('/user/:userId/:triggerId', async c => {
  const { triggerId } = c.req.param();
  const userId = decodeUserIdFromPath(c.req.param('userId'));
  const namespace = `user/${userId}`;
  const doKey = buildTriggerDOKey(namespace, triggerId);

  return handleWebhookCapture(c, doKey, namespace, triggerId);
});

inbound.all('/org/:orgId/:triggerId', async c => {
  const { orgId, triggerId } = c.req.param();
  const namespace = `org/${orgId}`;
  const doKey = buildTriggerDOKey(namespace, triggerId);

  return handleWebhookCapture(c, doKey, namespace, triggerId);
});

type RouteContext = Context<HonoContext>;

async function handleWebhookCapture(
  c: RouteContext,
  doKey: string,
  namespace: string,
  triggerId: string
) {
  // `/inbound` is public: every check here runs before a Durable Object is addressed.
  const ownerId = namespace.slice(namespace.indexOf('/') + 1);
  if (
    !OWNER_ID_PATTERN.test(ownerId) ||
    triggerId.length > TRIGGER_ID_MAX_LENGTH ||
    !TRIGGER_ID_PATTERN.test(triggerId)
  ) {
    return c.json(resError('Trigger not found'), 404);
  }

  if (await isRateLimited(c.env, c.req.header('CF-Connecting-IP') ?? 'unknown', doKey)) {
    logger.warn('Inbound webhook rate limited', { namespace, triggerId });
    return c.json(resError('Too many requests'), 429, {
      'Retry-After': String(RATE_LIMIT_PERIOD_SECONDS),
    });
  }

  const contentType = c.req.header('Content-Type') ?? '';
  if (isUnsupportedContentType(contentType)) {
    return c.json(resError('Unsupported content type'), 415);
  }

  const contentLength = c.req.header('Content-Length');
  if (contentLength && parseInt(contentLength, 10) > MAX_PAYLOAD_SIZE) {
    return c.json(resError('Payload too large'), 413);
  }

  let body: string;
  try {
    const rawBody = c.req.raw.body;
    const read = rawBody
      ? await readBoundedStream(rawBody as ReadableStream<Uint8Array>, MAX_PAYLOAD_SIZE)
      : ({ ok: true, bytes: new Uint8Array() } as const);
    if (!read.ok) {
      return c.json(resError('Payload too large'), 413);
    }
    body = new TextDecoder().decode(read.bytes);
  } catch {
    return c.json(resError('Failed to read request body'), 400);
  }

  // Address the Durable Object only after the public request has passed every local check,
  // including the body bound. TriggerDO.captureRequest validates trigger state and webhook auth.
  const stub = getTriggerDOStub(c.env, doKey);

  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  const url = new URL(c.req.url);
  const queryString = url.search ? url.search.slice(1) : null;

  try {
    const result = await stub.captureRequest({
      method: c.req.method,
      path: c.req.path,
      queryString,
      headers,
      body,
      contentType: c.req.header('Content-Type') ?? null,
      sourceIp: c.req.header('CF-Connecting-IP') ?? null,
    });

    if (!result.success) {
      switch (result.error) {
        case 'RUN_IN_PROGRESS':
          // 2xx so senders do not retry a delivery that was deliberately skipped.
          return c.json(
            resSuccess({
              skipped: true,
              message: 'Webhook skipped because a previous run is still in progress',
            })
          );
        case 'Unauthorized':
          return c.json(resError('Unauthorized'), 401, {
            'WWW-Authenticate': 'Bearer',
          });
        case 'Trigger not configured or inactive':
          return c.json(resError('Trigger not found'), 404);
        case 'Too many in-flight requests':
          return c.json(resError('Too many in-flight requests'), 429);
        case 'Payload too large':
          return c.json(resError('Payload too large'), 413);
        case 'Failed to queue request for processing':
          return c.json(resError(result.error), 500);
        case 'Body validation failed':
          if (result.issues) {
            return c.json({ success: false, error: result.error, issues: result.issues }, 400);
          }
          return c.json(resError(result.error), 400);
        case 'Invalid Idempotency-Key header':
          return c.json(resError(result.error), 400);
        default:
          return assertNever(result.error);
      }
    }

    logger.info(result.deduplicated ? 'Webhook deduplicated' : 'Webhook captured', {
      namespace,
      triggerId,
      requestId: result.requestId,
      method: c.req.method,
    });

    return c.json(
      resSuccess({
        requestId: result.requestId,
        ...(result.deduplicated ? { deduplicated: true } : {}),
        message: result.deduplicated ? 'Webhook already captured' : 'Webhook captured successfully',
      })
    );
  } catch (error) {
    logger.error('Failed to capture webhook', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(resError('Internal server error'), 500);
  }
}

/**
 * Bounds how fast one address can probe for triggers and guess one trigger's secret. The trigger
 * limit is per address: a limit shared by all senders would let a stranger who knows the public URL
 * spend it and block the real sender.
 */
async function isRateLimited(env: Env, address: string, doKey: string): Promise<boolean> {
  const [sender, trigger] = await Promise.all([
    env.INBOUND_SENDER_RATE_LIMITER.limit({ key: address }),
    env.INBOUND_TRIGGER_RATE_LIMITER.limit({ key: `${address}|${doKey}` }),
  ]);
  return !sender.success || !trigger.success;
}

function isUnsupportedContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase();
  if (!normalized) {
    return false;
  }
  const blockedPrefixes = ['multipart/', 'image/', 'audio/', 'video/'];
  for (const prefix of blockedPrefixes) {
    if (normalized.startsWith(prefix)) {
      return true;
    }
  }
  const blockedTypes = ['application/octet-stream', 'application/pdf', 'application/zip'];
  return blockedTypes.some(type => normalized.includes(type));
}

export { inbound };
