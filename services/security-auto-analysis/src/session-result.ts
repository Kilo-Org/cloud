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
    throw new Error(`Session ingest export failed with ${response.status}`);
  }
  return extractLastAssistantText(SessionSnapshotSchema.parse(await response.json()));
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

type ResultReadSelectorEnv = {
  ENVIRONMENT?: string;
  SECURITY_ANALYSIS_RESULT_READ_AUTH?: string;
};

/**
 * The selector a new analysis attempt pins to `resultReadAuth`. `ENVIRONMENT=production` always
 * reads the STS result, so no deployment value can move a production attempt back to the legacy
 * session export. Everywhere else the deployment's switch decides, which keeps local development
 * (no STS binding, no production Session Ingest origin) on the legacy export.
 */
export function resultReadSelector(env: ResultReadSelectorEnv): string | undefined {
  if (env.ENVIRONMENT === 'production') return 'sts';
  return env.SECURITY_ANALYSIS_RESULT_READ_AUTH;
}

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
  if (!response.ok) throw new Error(`Session ingest result read failed with ${response.status}`);
  return scopedResultSchema.parse(await response.json()).text;
}
