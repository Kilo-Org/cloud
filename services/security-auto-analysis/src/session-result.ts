import { stsBrokerProof, type StsBrokerEnv } from './secrets';
import {
  SECURITY_ANALYSIS_RESULT_PATH,
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
  SecurityAnalysisResultRequestSchema,
  SecurityAnalysisResultResponseSchema,
  type SecurityAnalysisResultRequest,
} from '@kilocode/sts-contracts';
import type { MintBinding, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { extractLastAssistantText, SessionSnapshotSchema } from '@kilocode/worker-utils';
import type { z } from 'zod';
import { generateInternalServiceToken } from './token.js';

/** An HTTP failure carrying its status so callers never parse it from wrapper messages. */
export class SessionIngestHttpError extends Error {
  readonly httpStatus: number;

  constructor(message: string, httpStatus: number) {
    super(message);
    this.name = 'SessionIngestHttpError';
    this.httpStatus = httpStatus;
  }
}

/** A well-framed upstream response whose payload does not match the contract; a retry may succeed. */
export class UpstreamResponseValidationError extends Error {
  readonly retryable = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UpstreamResponseValidationError';
  }
}

function parseUpstreamResponse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new UpstreamResponseValidationError('Session ingest response failed validation', {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

export async function fetchLatestAssistantText(params: {
  sessionId: string;
  userId: string;
  sessionIngestWorkerUrl: string;
  nextAuthSecret: string;
}): Promise<string | null> {
  if (!params.sessionIngestWorkerUrl) return null;
  const token = await generateInternalServiceToken(params.userId, params.nextAuthSecret);
  const response = await fetch(
    `${params.sessionIngestWorkerUrl}/api/session/${encodeURIComponent(params.sessionId)}/export`,
    { headers: { Authorization: `Bearer ${token}` }, redirect: 'manual' }
  );
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new SessionIngestHttpError(
      `Session ingest export failed with ${response.status}`,
      response.status
    );
  }
  return extractLastAssistantText(
    parseUpstreamResponse(SessionSnapshotSchema, await response.json())
  );
}

type AnalysisResultEnv = StsBrokerEnv & {
  SESSION_INGEST_WORKER_URL: string;
  STS?: MintBinding;
};

export type AnalysisResultRead = string | null | { kind: 'too_large' | 'refused' };

export async function fetchAnalysisResult(
  env: AnalysisResultEnv,
  target: SecurityAnalysisResultRequest,
  useScopedResult: boolean,
  fetchLegacy: () => Promise<string | null>,
  ctx?: ServiceTokensExecutionContext
): Promise<AnalysisResultRead> {
  if (!useScopedResult) return fetchLegacy();
  if (!SecurityAnalysisResultRequestSchema.shape.claim.safeParse(target.claim).success) {
    return { kind: 'refused' };
  }
  return fetchScopedAnalysisResult(env, target, ctx);
}

async function fetchScopedAnalysisResult(
  env: AnalysisResultEnv,
  target: SecurityAnalysisResultRequest,
  ctx?: ServiceTokensExecutionContext
): Promise<AnalysisResultRead> {
  if (env.SESSION_INGEST_WORKER_URL !== SESSION_INGEST_PRODUCTION_ORIGIN) {
    return { kind: 'refused' };
  }
  const read = await readStsToken(env.STS, STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ, ctx, {
    brokerProof: stsBrokerProof(env),
  });
  if (read.kind !== 'token') {
    if (read.reason === 'token_unavailable') {
      throw new Error('Security analysis result credential unavailable');
    }
    return { kind: 'refused' };
  }
  const response = await fetch(
    `${SESSION_INGEST_PRODUCTION_ORIGIN}${SECURITY_ANALYSIS_RESULT_PATH}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${read.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(target),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (response.status === 413) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'too_large' };
  }
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    response.status !== 429
  ) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'refused' };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new SessionIngestHttpError(
      `Session ingest result read failed with ${response.status}`,
      response.status
    );
  }
  return parseUpstreamResponse(SecurityAnalysisResultResponseSchema, await response.json()).text;
}
