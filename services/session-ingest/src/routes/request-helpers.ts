import type { Context } from 'hono';
import { z } from 'zod';

import { parseTraceContext } from '../trace';
import type { SessionEventExecutionContext } from '../session-events';
import type { ApiContext } from './api';

export function getRequestBodyStream(request: Request): ReadableStream<Uint8Array> {
  const body = request.body as ReadableStream<Uint8Array> | null;
  if (body) return body;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

export function getOptionalExecutionContext(
  c: Context<ApiContext>
): SessionEventExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch (error) {
    if (error instanceof Error && error.message === 'This context has no ExecutionContext') {
      return undefined;
    }
    throw error;
  }
}

export const ingestVersionSchema = z.coerce.number().int().nonnegative().catch(0);

export function buildDirectIngestRequest(
  c: Context<ApiContext>,
  params: {
    kiloUserId: string;
    sessionId: string;
    expectedOrganizationId?: string | null;
    ingestedAt?: number;
    ingestRequestId?: string;
  }
) {
  const ingestVersion = ingestVersionSchema.parse(c.req.query('v') ?? 0);
  const traceContext = parseTraceContext(c.req.raw.headers);
  return {
    env: c.env,
    body: getRequestBodyStream(c.req.raw),
    contentLength: c.req.header('content-length'),
    kiloUserId: params.kiloUserId,
    sessionId: params.sessionId,
    ingestVersion,
    ingestedAt: params.ingestedAt ?? Date.now(),
    ingestRequestId: params.ingestRequestId ?? crypto.randomUUID(),
    ...(params.expectedOrganizationId !== undefined && {
      expectedOrganizationId: params.expectedOrganizationId,
    }),
    executionContext: getOptionalExecutionContext(c),
    ...(traceContext !== undefined && { traceContext }),
  };
}
