import 'server-only';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';

/**
 * The shared webhook body size limit, used by the Bitbucket integration route
 * and the bot platform webhook handlers.
 */
export const MAX_WEBHOOK_BODY_BYTES = 256_000;

/**
 * GitHub PR and review-comment payloads carry full issue/PR and comment bodies
 * and can legitimately exceed 256 KB. Bound pre-signature buffering at 4 MiB
 * (within Vercel's serverless payload ceiling) to allow real signed payloads
 * while rejecting unauthenticated large-body floods before HMAC or init.
 */
export const MAX_GITHUB_WEBHOOK_BODY_BYTES = 4 * 1024 * 1024;

export class WebhookBodyTooLargeError extends Error {}

/**
 * Reads a webhook request body up to `maxBytes` (default MAX_WEBHOOK_BODY_BYTES).
 * A content-length above the limit throws before the body is read; otherwise the
 * body is read through the shared bounded stream reader and throws once the total
 * passes the limit.
 */
export async function readBoundedRawBody(
  request: Request,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES
): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
    throw new WebhookBodyTooLargeError();
  }
  if (!request.body) return new Uint8Array();

  const result = await readBoundedStream(request.body, maxBytes);
  if (!result.ok) throw new WebhookBodyTooLargeError();
  return result.bytes;
}
