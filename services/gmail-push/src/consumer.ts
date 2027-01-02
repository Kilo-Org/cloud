import { z } from 'zod';
import {
  STS_KILOCLAW_PLATFORM_GATEWAY_TOKEN_READ,
  STS_KILOCLAW_PLATFORM_GMAIL_HISTORY_WRITE,
  STS_KILOCLAW_PLATFORM_STATUS_READ,
} from '@kilocode/sts-contracts';
import {
  PLATFORM_RUNNING_STATUS,
  PlatformGatewayTokenResponseSchema,
  PlatformStatusResponseSchema,
} from '@kilocode/worker-utils';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { PlatformCredentialError, kiloclawPlatformCredential } from './platform-auth';
import { parseQueueTraceContext, traceHeaders, traceLogFields, type TraceContext } from './trace';
import type { AppEnv, GmailPushQueueMessage } from './types';

const MAX_RETRIES = 6;
const BASE_DELAY_SECONDS = 60;
const CONTROLLER_FETCH_TIMEOUT_MS = 10_000;
const MAX_PLATFORM_RESPONSE_BYTES = 64 * 1024;

/** Schema for the base64-decoded Pub/Sub message data from Gmail. */
const GmailPubSubDataSchema = z.looseObject({
  historyId: z.union([z.string(), z.number()]).transform(String),
});

/** Schema for the outer Pub/Sub push envelope. */
const PubSubEnvelopeSchema = z.looseObject({
  message: z.looseObject({
    data: z.string(),
  }),
});

/**
 * Best-effort: extract historyId from Pub/Sub payload and report to DO.
 * Failures are logged but never cause message retry.
 */
async function reportHistoryId(
  userId: string,
  pubSubBody: string,
  env: AppEnv,
  trace?: TraceContext,
  ctx?: ExecutionContext
): Promise<void> {
  try {
    const envelope = PubSubEnvelopeSchema.safeParse(JSON.parse(pubSubBody));
    if (!envelope.success) return;

    const decoded = GmailPubSubDataSchema.safeParse(JSON.parse(atob(envelope.data.message.data)));
    if (!decoded.success) return;

    const credential = await kiloclawPlatformCredential(
      env,
      STS_KILOCLAW_PLATFORM_GMAIL_HISTORY_WRITE,
      ctx
    );
    const res = await env.KILOCLAW.fetch(
      new Request('https://kiloclaw/api/platform/gmail-history-id', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [credential.header]: credential.value,
          ...traceHeaders(trace),
        },
        body: JSON.stringify({ userId, historyId: decoded.data.historyId }),
      })
    );
    cancelUnusedResponse(res);
    if (!res.ok) {
      console.warn(
        `[gmail-push] Failed to record historyId for ${userId}: ${res.status}`,
        traceLogFields(trace)
      );
    }
  } catch (error) {
    if (error instanceof PlatformCredentialError) {
      console.warn(
        `[gmail-push] Failed to report historyId for user ${userId}: ${error.reason}`,
        traceLogFields(trace)
      );
    } else {
      console.warn(
        `[gmail-push] Failed to report historyId for user ${userId}`,
        traceLogFields(trace)
      );
    }
  }
}

async function lookupPlatformStatus(
  env: AppEnv,
  userId: string,
  ctx?: ExecutionContext,
  trace?: TraceContext
): Promise<Response> {
  const credential = await kiloclawPlatformCredential(env, STS_KILOCLAW_PLATFORM_STATUS_READ, ctx);
  return env.KILOCLAW.fetch(
    new Request(`https://kiloclaw/api/platform/status?userId=${encodeURIComponent(userId)}`, {
      headers: { [credential.header]: credential.value, ...traceHeaders(trace) },
    })
  );
}

async function lookupGatewayToken(
  env: AppEnv,
  userId: string,
  ctx?: ExecutionContext,
  trace?: TraceContext
): Promise<Response> {
  const credential = await kiloclawPlatformCredential(
    env,
    STS_KILOCLAW_PLATFORM_GATEWAY_TOKEN_READ,
    ctx
  );
  return env.KILOCLAW.fetch(
    new Request(
      `https://kiloclaw/api/platform/gateway-token?userId=${encodeURIComponent(userId)}`,
      { headers: { [credential.header]: credential.value, ...traceHeaders(trace) } }
    )
  );
}

async function readBoundedJsonResponse(response: Response): Promise<unknown> {
  if (response.body === null) {
    throw new SyntaxError('Response body is missing');
  }
  const read = await readBoundedStream(response.body, MAX_PLATFORM_RESPONSE_BYTES);
  if (!read.ok) {
    throw new Error(`Response body exceeds ${MAX_PLATFORM_RESPONSE_BYTES} bytes`);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes));
}

/**
 * Release an unused response body so the connection can close without leaving an
 * unhandled rejection behind.
 */
function cancelUnusedResponse(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // The body may already be locked or closed.
  }
}

async function retryWithBackoff(
  env: AppEnv,
  msg: GmailPushQueueMessage,
  currentAttempt: number
): Promise<void> {
  const trace = parseQueueTraceContext(msg.trace_context);
  if (currentAttempt >= MAX_RETRIES) {
    console.error(
      `[gmail-push] Max retries (${MAX_RETRIES}) exceeded for message ${msg.messageId}, dropping`,
      traceLogFields(trace)
    );
    return;
  }
  const delay = BASE_DELAY_SECONDS * Math.pow(2, currentAttempt);
  await env.GMAIL_PUSH_QUEUE.send({ ...msg, attempt: currentAttempt + 1 }, { delaySeconds: delay });
}

export async function handleQueue(
  batch: MessageBatch<GmailPushQueueMessage>,
  env: AppEnv,
  ctx?: ExecutionContext
): Promise<void> {
  const results = await Promise.allSettled(
    batch.messages.map(message => processMessage(message, env, ctx))
  );
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') continue;
    const message = batch.messages[index];
    const trace = parseQueueTraceContext(message.body.trace_context);
    console.error(
      '[gmail-push] Queue message processing failed, retrying message',
      result.reason,
      traceLogFields(trace)
    );
    try {
      const msg = message.body;
      await retryWithBackoff(env, msg, msg.attempt ?? 0);
      message.ack();
    } catch (retryError) {
      console.error(
        '[gmail-push] Failed to retry queue message',
        retryError,
        traceLogFields(trace)
      );
    }
  }
}

async function processMessage(
  message: Message<GmailPushQueueMessage>,
  env: AppEnv,
  ctx?: ExecutionContext
): Promise<void> {
  const msg = message.body;
  const { userId, pubSubBody } = msg;
  const attempt = msg.attempt ?? 0;
  const trace = parseQueueTraceContext(msg.trace_context);

  // Idempotency check only on first delivery (attempt 0).
  // There are two sources of redelivery:
  // 1. Pub/Sub redeliveries — same messageId, attempt 0. These are duplicates
  //    and must be blocked (the original was already enqueued or processed).
  // 2. Our own exponential retries — same messageId, attempt > 0. These are
  //    intentional re-enqueues after transient failures and must proceed.
  if (attempt === 0) {
    try {
      const id = env.IDEMPOTENCY.idFromName(userId);
      const stub = env.IDEMPOTENCY.get(id);
      const duplicate = await stub.checkAndMark(msg.messageId);
      if (duplicate) {
        message.ack();
        return;
      }
    } catch (error) {
      console.error(
        `[gmail-push] Idempotency check failed for user ${userId}`,
        error,
        traceLogFields(trace)
      );
      await retryWithBackoff(env, msg, attempt);
      message.ack();
      return;
    }
  }

  try {
    // The status and gateway-token lookups depend only on userId and each incurs its own
    // service-binding, Postgres, and Durable Object round trip, so start both concurrently.
    const [statusResult, tokenResult] = await Promise.allSettled([
      lookupPlatformStatus(env, userId, ctx, trace),
      lookupGatewayToken(env, userId, ctx, trace),
    ]);

    const discardTokenResponse = () => {
      if (tokenResult.status === 'fulfilled') {
        cancelUnusedResponse(tokenResult.value);
      }
    };

    if (statusResult.status === 'rejected') {
      discardTokenResponse();
      throw statusResult.reason;
    }

    const statusRes = statusResult.value;
    if (!statusRes.ok) {
      cancelUnusedResponse(statusRes);
      discardTokenResponse();
      console.warn(
        `[gmail-push] Status lookup failed for user ${userId}: ${statusRes.status}`,
        traceLogFields(trace)
      );
      await retryWithBackoff(env, msg, attempt);
      message.ack();
      return;
    }

    let statusJson: unknown;
    try {
      statusJson = await readBoundedJsonResponse(statusRes);
    } catch (error) {
      discardTokenResponse();
      throw error;
    }

    const parsedStatus = PlatformStatusResponseSchema.safeParse(statusJson);
    if (!parsedStatus.success) {
      discardTokenResponse();
      console.warn(
        `[gmail-push] Invalid status response for user ${userId}, retrying`,
        traceLogFields(trace)
      );
      await retryWithBackoff(env, msg, attempt);
      message.ack();
      return;
    }
    const status = parsedStatus.data;

    if (!status.flyAppName || !status.flyMachineId || status.status !== PLATFORM_RUNNING_STATUS) {
      discardTokenResponse();
      console.warn(
        `[gmail-push] Machine not running for user ${userId}, retrying`,
        traceLogFields(trace)
      );
      await retryWithBackoff(env, msg, attempt);
      message.ack();
      return;
    }

    if (!status.gmailNotificationsEnabled) {
      discardTokenResponse();
      console.log(
        `[gmail-push] Notifications disabled for user ${userId}, dropping message`,
        traceLogFields(trace)
      );
      message.ack();
      return;
    }

    if (tokenResult.status === 'rejected') {
      throw tokenResult.reason;
    }
    const tokenRes = tokenResult.value;

    if (!tokenRes.ok) {
      cancelUnusedResponse(tokenRes);
      console.error(
        `[gmail-push] Gateway token lookup failed for user ${userId}: ${tokenRes.status}`,
        traceLogFields(trace)
      );
      await retryWithBackoff(env, msg, attempt);
      message.ack();
      return;
    }

    let tokenJson: unknown;
    try {
      tokenJson = await readBoundedJsonResponse(tokenRes);
    } catch {
      console.error(
        `[gmail-push] Failed to parse gateway token response for user ${userId}`,
        traceLogFields(trace)
      );
      await retryWithBackoff(env, msg, attempt);
      message.ack();
      return;
    }

    const parsedToken = PlatformGatewayTokenResponseSchema.safeParse(tokenJson);
    if (!parsedToken.success) {
      console.warn(
        `[gmail-push] Invalid gateway token response for user ${userId}, retrying`,
        traceLogFields(trace)
      );
      await retryWithBackoff(env, msg, attempt);
      message.ack();
      return;
    }
    const gatewayToken = parsedToken.data.gatewayToken;

    // Forward push body to controller
    const machineUrl = `https://${status.flyAppName}.fly.dev`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CONTROLLER_FETCH_TIMEOUT_MS);
    let controllerRes: Response;
    try {
      controllerRes = await fetch(`${machineUrl}/_kilo/gmail-pubsub`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${gatewayToken}`,
          'fly-force-instance-id': status.flyMachineId,
          ...traceHeaders(trace),
        },
        body: pubSubBody,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    cancelUnusedResponse(controllerRes);

    if (controllerRes.ok) {
      message.ack();
      // Best-effort: keep the secondary STS lookup and service-binding POST off the
      // queue consumer's critical path when an ExecutionContext is available.
      const reporting = reportHistoryId(userId, pubSubBody, env, trace, ctx);
      if (ctx) {
        ctx.waitUntil(reporting);
      } else {
        await reporting;
      }
      return;
    }

    // A 3xx redirect from a tenant machine is a permanent misconfiguration — never
    // follow it and don't retry.
    if (controllerRes.status >= 300 && controllerRes.status < 400) {
      console.warn(
        `[gmail-push] Controller returned redirect ${controllerRes.status} for user ${userId}, dropping`,
        traceLogFields(trace)
      );
      message.ack();
      return;
    }

    // 400 and 422 are permanent client errors (bad request / validation) — don't retry.
    // 401 and 404 are transient: 401 = gateway token drift during restart/rotation,
    // 404 = old image not yet redeployed with the gmail-pubsub route.
    if (controllerRes.status === 400 || controllerRes.status === 422) {
      console.warn(
        `[gmail-push] Controller returned permanent ${controllerRes.status} for user ${userId}, dropping`,
        traceLogFields(trace)
      );
      message.ack();
      return;
    }

    console.error(
      `[gmail-push] Controller returned ${controllerRes.status} for user ${userId}`,
      traceLogFields(trace)
    );
    await retryWithBackoff(env, msg, attempt);
    message.ack();
  } catch (error) {
    if (error instanceof PlatformCredentialError) {
      console.error(
        `[gmail-push] Error delivering to user ${userId}: ${error.reason}`,
        traceLogFields(trace)
      );
    } else {
      console.error(`[gmail-push] Error delivering to user ${userId}`, traceLogFields(trace));
    }
    // Keep the bounded backoff even for a denied or misconfigured credential: a grant or
    // deployment fix within the retry window can still deliver the queued notification.
    await retryWithBackoff(env, msg, attempt);
    message.ack();
  }
}
