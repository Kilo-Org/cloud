import { stsBrokerProof, type StsBrokerEnv } from './secrets';
import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
} from '@kilocode/sts-contracts';
import type { MintBinding, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';
import { generateInternalServiceToken } from './token.js';

const SessionSnapshotSchema = z.object({
  info: z.unknown(),
  messages: z.array(
    z.looseObject({
      info: z.looseObject({
        id: z.string(),
        role: z.string().optional(),
      }),
      parts: z.array(
        z.looseObject({
          id: z.string(),
          type: z.string().optional(),
          text: z.string().optional(),
        })
      ),
    })
  ),
});

type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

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

function extractLastAssistantText(snapshot: SessionSnapshot): string | null {
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const message = snapshot.messages[index];
    if (message.info.role !== 'assistant') continue;
    const text = message.parts
      .filter(part => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('');
    if (text.length > 0) return text;
  }
  return null;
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
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new SessionIngestHttpError(
      `Session ingest export failed with ${response.status}`,
      response.status
    );
  }
  return extractLastAssistantText(
    parseUpstreamResponse(SessionSnapshotSchema, await response.json())
  );
}

type AnalysisResultTarget = {
  findingId: string;
  cloudAgentSessionId: string;
  kiloSessionId: string;
  claim: string;
};

type AnalysisResultEnv = StsBrokerEnv & {
  SESSION_INGEST_WORKER_URL: string;
  STS?: MintBinding;
};

const scopedResultSchema = z.strictObject({
  text: z
    .string()
    .max(256 * 1024)
    .nullable(),
});

export type AnalysisResultRead = string | null | { kind: 'too_large' | 'refused' };

export async function fetchAnalysisResult(
  env: AnalysisResultEnv,
  target: AnalysisResultTarget,
  useScopedResult: boolean,
  fetchLegacy: () => Promise<string | null>,
  ctx?: ServiceTokensExecutionContext
): Promise<AnalysisResultRead> {
  if (!useScopedResult) return fetchLegacy();
  if (!z.uuidv4().safeParse(target.claim).success) return { kind: 'refused' };
  return fetchScopedAnalysisResult(env, target, ctx);
}

async function fetchScopedAnalysisResult(
  env: AnalysisResultEnv,
  target: AnalysisResultTarget,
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
    `${SESSION_INGEST_PRODUCTION_ORIGIN}/internal/security-analysis/result`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${read.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(target),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (response.status === 413) return { kind: 'too_large' };
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    response.status !== 429
  ) {
    return { kind: 'refused' };
  }
  if (!response.ok) {
    throw new SessionIngestHttpError(
      `Session ingest result read failed with ${response.status}`,
      response.status
    );
  }
  return parseUpstreamResponse(scopedResultSchema, await response.json()).text;
}
