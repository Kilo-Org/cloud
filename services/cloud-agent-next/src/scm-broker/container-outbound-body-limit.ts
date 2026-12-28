import { parseDeclaredContentLength } from '../bounded-request-body.js';

/**
 * Cloudflare's default cap on one container outbound HTTP request body (100 MiB).
 * The platform owns this limit and the account can raise it, so the Worker never rejects
 * against it: it only names an observed 413 that carries byte evidence.
 */
export const CONTAINER_OUTBOUND_REQUEST_BODY_LIMIT_BYTES = 104_857_600;

export type ContainerOutboundBodyBytes = {
  /** The declared Content-Length of the forwarded request, or null when it is absent. */
  declaredBodyBytes: number | null;
  /** The bytes this Worker handed to the upstream request, or null without a body. */
  forwardedBodyBytes: number | null;
};

export type ContainerOutboundBodyLimitCause = ContainerOutboundBodyBytes & {
  bodyLimitBytes: number;
};

export type CountedForwardedRequestBody = {
  request: Request;
  forwardedBodyBytes: () => number;
};

/** The declared Content-Length of the request, or null when absent or not a byte count. */
export function declaredRequestBodyBytes(request: Request): number | null {
  const declared = parseDeclaredContentLength(request);
  return typeof declared === 'number' ? declared : null;
}

/**
 * A managed git push: the receive-pack POST. Other managed bodies (Git LFS uploads, API calls)
 * have their own limits and remedies, so the push classification does not cover them.
 */
export function isManagedReceivePackPost(request: Request): boolean {
  if (request.method !== 'POST') return false;
  try {
    return new URL(request.url).pathname.endsWith('/git-receive-pack');
  } catch {
    return false;
  }
}

/**
 * Wraps the request body in a pass-through stream that counts the bytes handed to the upstream
 * request. Returns undefined when the request has no body. The count is complete only after the
 * runtime has read the whole body, so a rejected upload reports the bytes observed so far.
 */
export function countForwardedRequestBodyBytes(
  request: Request
): CountedForwardedRequestBody | undefined {
  const body = request.body;
  if (!body) return undefined;
  let forwarded = 0;
  const init: RequestInit & { duplex: 'half' } = {
    body: body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          forwarded += chunk.byteLength;
          controller.enqueue(chunk);
        },
      })
    ),
    duplex: 'half',
  };
  return { request: new Request(request, init), forwardedBodyBytes: () => forwarded };
}

/**
 * Selects the container outbound request-body cap as the cause of an observed 413. A declared
 * length above the cap, or bytes that reached it through the streamed body, cannot pass the
 * container outbound hop, so the 413 is inferred to be the platform's, not the SCM provider's.
 * It is not proof: an account with a raised limit can also receive a provider 413 above the
 * default, and a fixed-length body records no forwarded count at all.
 */
export function containerOutboundBodyLimitCause(
  status: number,
  bodyLimitBytes: number,
  bytes: ContainerOutboundBodyBytes
): ContainerOutboundBodyLimitCause | undefined {
  if (status !== 413) return undefined;
  const declaredExceeded =
    bytes.declaredBodyBytes !== null && bytes.declaredBodyBytes > bodyLimitBytes;
  const forwardedReached =
    bytes.forwardedBodyBytes !== null && bytes.forwardedBodyBytes >= bodyLimitBytes;
  return declaredExceeded || forwardedReached ? { bodyLimitBytes, ...bytes } : undefined;
}

/**
 * The 413 this Worker returns for a classified push. Git discards a response body of 300 or
 * above, so the text reaches logs and tools, not the `git push` output.
 */
export function containerOutboundBodyLimitResponse(bodyLimitBytes: number): Response {
  const mebibytes = bodyLimitBytes / (1024 * 1024);
  return new Response(
    `SCM push rejected: the request body exceeds the container outbound request-body limit of ${bodyLimitBytes} bytes (${mebibytes} MiB). Push in smaller commit batches, or raise the container outbound request-body limit.\n`,
    { status: 413, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
  );
}
