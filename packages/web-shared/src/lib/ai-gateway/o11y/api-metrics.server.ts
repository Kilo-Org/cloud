import { after } from 'next/server';
import { O11Y_SERVICE_URL, STS_URL } from '@kilocode/web-shared/lib/config.server';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-deployment';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { MicrodollarUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { parseInternalServiceUrl } from '@kilocode/web-shared/lib/internal-service-url';
import { resolveApiMetricsSender, type ApiMetricsSender } from './api-metrics-sender';
import { STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import type { ApiMetricsTokenRead } from './api-metrics-sts';
import {
  API_METRICS_INGEST_PATH,
  API_METRICS_MAX_BATCH_BYTES,
  API_METRICS_MAX_BATCH_RECORDS,
  ApiMetricsParamsSchema,
  STREAM_OUTCOMES,
  type ApiMetricsParams,
  type ApiMetricsTokens,
  type StreamOutcome,
} from '@kilocode/app-shared/observability';
import { isErrorFinishReason } from '../finishReason';

export { STREAM_OUTCOMES };
export type { ApiMetricsParams, ApiMetricsTokens, StreamOutcome };

export type StreamUsageStats = Pick<MicrodollarUsageStats, 'inference_provider'> &
  Partial<
    Pick<
      MicrodollarUsageStats,
      'status_code' | 'hasError' | 'finish_reason' | 'responseContent' | 'cancelled' | 'wasAborted'
    >
  >;

/**
 * The effective status and stream outcome for one response. An HTTP 200 SSE stream can still
 * carry an in-stream error: usage parsing overwrites `status_code` with the numeric error code,
 * so a stats `status_code >= 400` wins over the initial HTTP status. The upstream code is
 * unvalidated, so only an integer in 400..599 may replace the HTTP status (o11y rejects a
 * metric whose `statusCode` falls outside 100..599); an out-of-range code still classifies
 * the stream as `upstream_error` under the initial HTTP status. Non-streamed responses
 * (embeddings, transcriptions) carry no stream outcome at all.
 */
export function deriveStreamOutcome(
  stats: StreamUsageStats | null,
  httpStatusCode: number,
  isStreaming: boolean
): { statusCode: number; streamOutcome?: StreamOutcome } {
  if (!stats) return { statusCode: httpStatusCode };
  const rawStatus = stats.status_code;
  const hasInStreamErrorStatus = typeof rawStatus === 'number' && rawStatus >= 400;
  const inStreamStatus =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 400 &&
    rawStatus <= 599
      ? rawStatus
      : undefined;
  const statusCode = inStreamStatus ?? httpStatusCode;
  if (!isStreaming) return { statusCode };
  if (stats.wasAborted === true || stats.cancelled === true)
    return { statusCode, streamOutcome: 'aborted' };
  if (hasInStreamErrorStatus) return { statusCode, streamOutcome: 'upstream_error' };
  if (isErrorFinishReason(stats.finish_reason))
    return { statusCode, streamOutcome: 'error_finish' };
  if (stats.hasError) return { statusCode, streamOutcome: 'upstream_error' };
  const finishReason = stats.finish_reason;
  if (stats.responseContent === '' && (typeof finishReason !== 'string' || finishReason === '')) {
    return { statusCode, streamOutcome: 'empty' };
  }
  return { statusCode, streamOutcome: 'completed' };
}

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function labeledTool(kind: string, name: unknown): string {
  const trimmed = trimString(name);
  return trimmed ? `${kind}:${trimmed}` : `${kind}:unknown`;
}

function isObjectEntry<T>(value: T): value is T & object {
  return typeof value === 'object' && value !== null;
}

export function getToolsAvailable(request: GatewayRequest): string[] {
  if (!Array.isArray(request.body.tools)) return [];

  if (request.kind === 'responses') {
    return request.body.tools.flatMap((tool): string[] => {
      if (!isObjectEntry(tool)) return [];
      if (tool.type === 'function') return [labeledTool('function', tool.name)];
      if (tool.type === 'custom') return [labeledTool('custom', tool.name)];
      if (tool.type === 'mcp') return [labeledTool('mcp', tool.server_label)];
      return typeof tool.type === 'string' && tool.type ? [tool.type] : ['unknown:unknown'];
    });
  }

  if (request.kind === 'messages') {
    return request.body.tools.flatMap((tool): string[] =>
      isObjectEntry(tool) ? [labeledTool('function', 'name' in tool ? tool.name : undefined)] : []
    );
  }

  if (request.kind === 'generate_content') {
    // One Tool object can declare functions and enable built-in tools, such as `googleSearch` or
    // `codeExecution`, which are named by their keys.
    return request.body.tools.flatMap((tool): string[] => {
      if (!isObjectEntry(tool)) return [];
      if (Object.keys(tool).length === 0) return ['unknown:unknown'];
      return Object.keys(tool).flatMap(key =>
        key === 'functionDeclarations'
          ? (tool.functionDeclarations ?? []).flatMap(declaration =>
              isObjectEntry(declaration) ? [labeledTool('function', declaration.name)] : []
            )
          : [key]
      );
    });
  }

  return request.body.tools.flatMap((tool): string[] => {
    if (!isObjectEntry(tool)) return [];
    if (tool.type === 'function') return [labeledTool('function', tool.function?.name)];
    if (tool.type === 'custom') return [labeledTool('custom', tool.custom?.name)];
    return ['unknown:unknown'];
  });
}

export function getToolsUsed(request: GatewayRequest): string[] {
  if (request.kind === 'responses') {
    const { input } = request.body;
    if (!Array.isArray(input)) return [];

    const used = new Array<string>();

    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call') {
        used.push(labeledTool('function', item.name));
      } else if (item.type === 'custom_tool_call') {
        used.push(labeledTool('custom', item.name));
      }
    }

    return used;
  }

  if (request.kind === 'messages') {
    const used = new Array<string>();
    if (!Array.isArray(request.body.messages)) return used;
    for (const message of request.body.messages) {
      if (!message || typeof message !== 'object') continue;
      if (message.role !== 'assistant') continue;
      const content = Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use') {
          used.push(labeledTool('function', block.name));
        }
      }
    }
    return used;
  }

  if (request.kind === 'generate_content') {
    const used = new Array<string>();
    if (!Array.isArray(request.body.contents)) return used;
    for (const content of request.body.contents) {
      if (!isObjectEntry(content) || content.role !== 'model' || !Array.isArray(content.parts)) {
        continue;
      }
      for (const part of content.parts) {
        if (!isObjectEntry(part)) continue;
        if (isObjectEntry(part.functionCall)) {
          used.push(labeledTool('function', part.functionCall.name));
        } else if (isObjectEntry(part.executableCode)) {
          used.push('codeExecution');
        }
      }
    }
    return used;
  }

  if (!Array.isArray(request.body.messages)) return [];

  const used = new Array<string>();

  for (const message of request.body.messages) {
    if (!message || typeof message !== 'object') continue;
    if (message.role !== 'assistant') continue;

    if (!Array.isArray(message.tool_calls)) continue;

    for (const toolCall of message.tool_calls) {
      if (!toolCall || typeof toolCall !== 'object') continue;
      if (toolCall.type === 'function') {
        used.push(labeledTool('function', toolCall.function?.name));
        continue;
      }

      if (toolCall.type === 'custom') {
        used.push(labeledTool('custom', toolCall.custom?.name));
        continue;
      }

      used.push('unknown:unknown');
    }
  }

  return used;
}

const apiMetricsSender = (() => {
  const baseUrl = parseInternalServiceUrl(O11Y_SERVICE_URL);
  return resolveApiMetricsSender({
    url: baseUrl ? new URL(API_METRICS_INGEST_PATH, baseUrl) : null,
    runtime: process.env,
  });
})();

function sends(): boolean {
  return apiMetricsSender.kind === 'sts';
}

let senderStateReported = false;

/**
 * Says once per process, on its first metric rather than at load, why it sends nothing: an error
 * for an invalid configuration, a note for `sts` on a deployment o11y does not serve.
 */
function reportSenderStateOnce(): void {
  if (senderStateReported) return;
  senderStateReported = true;
  const sender = apiMetricsSender;
  if (sender.kind === 'misconfigured') {
    console.error('o11y api metrics: invalid sender configuration; sending nothing', {
      reason: sender.reason,
    });
  } else if (sender.kind === 'off' && sender.reason === 'sts_production_only') {
    console.info('o11y api metrics: sts is production only; sending nothing on this deployment');
  }
}

/**
 * This process's STS token health. Metrics dropped for want of a token are counted. The process
 * logs once when it holds its first token (with the metrics dropped before it), once when it
 * enters `failing` and once when a token is held again, never per metric.
 */
type TokenHealth =
  | { state: 'cold'; dropped: number }
  | { state: 'healthy'; dropped: number }
  | { state: 'failing'; since: number; dropped: number };

let tokenHealth: TokenHealth = { state: 'cold', dropped: 0 };

function tokenOf(read: ApiMetricsTokenRead): string | null {
  switch (read.kind) {
    case 'token':
      if (tokenHealth.state === 'cold') {
        console.info('o11y api metrics: first STS token held; sending metrics', {
          droppedBeforeFirstToken: tokenHealth.dropped,
        });
      } else if (tokenHealth.state === 'failing') {
        console.info('o11y api metrics: STS token held again; sending metrics', {
          dropped: tokenHealth.dropped,
          failingMs: Date.now() - tokenHealth.since,
        });
      }
      tokenHealth = { state: 'healthy', dropped: 0 };
      return read.token;
    case 'not_held':
      tokenHealth = { ...tokenHealth, dropped: tokenHealth.dropped + 1 };
      return null;
    case 'failed':
      if (tokenHealth.state === 'failing') {
        tokenHealth = { ...tokenHealth, dropped: tokenHealth.dropped + 1 };
      } else {
        console.error('o11y api metrics: no STS token; dropping metrics until one is held', {
          ...read.failure,
          droppedBefore: tokenHealth.dropped,
        });
        tokenHealth = { state: 'failing', since: Date.now(), dropped: 1 };
      }
      return null;
  }
}

/**
 * The `Authorization` header of one STS send, or null when the process holds no token. It never
 * waits for a mint: the metric is dropped and the token client renews in the background. It never
 * falls back to the shared secret.
 */
async function stsAuthorization(
  environment: StsEnvironment
): Promise<{ authorization: string } | null> {
  let read: ApiMetricsTokenRead;
  try {
    // Loaded only for an STS send, so a deployment that sends nothing never evaluates the token
    // client or the Vercel OIDC exchange.
    const { apiMetricsToken } = await import('./api-metrics-sts');
    // o11y's local origin verifies the issuer this deployment names (`sts-local`'s loopback one on
    // a local run); a deployment that names none mints from its environment's. A set `STS_URL`
    // that names no issuer for this deployment is stale: fail closed.
    const deploymentIssuer = stsIssuerOfDeployment(process.env, STS_URL);
    if (STS_URL !== '' && deploymentIssuer === null)
      throw new Error('STS_URL does not match this deployment STS issuer');
    read = await apiMetricsToken(deploymentIssuer ?? STS_ISSUERS[environment]);
  } catch (error) {
    read = {
      kind: 'failed',
      failure: { errorName: error instanceof Error ? error.name : typeof error },
    };
  }
  const token = tokenOf(read);
  return token === null ? null : { authorization: `Bearer ${token}` };
}

type QueuedApiMetric = {
  body: string;
  bytes: number;
  resolve: () => void;
};

type MetricBatch =
  | { kind: 'single'; item: QueuedApiMetric }
  | { kind: 'batch'; items: QueuedApiMetric[]; body: string };

type PostOutcome = 'ok' | 'rejected' | 'legacy_rejected' | 'failed';

const utf8Encoder = new TextEncoder();
const pendingMetricsByCredential = new Map<string, QueuedApiMetric[]>();
let flushScheduled = false;

function planMetricBatches(items: QueuedApiMetric[]): MetricBatch[] {
  const batches: MetricBatch[] = [];
  let current: QueuedApiMetric[] = [];
  let currentBytes = 2; // "[]"
  const flushCurrent = () => {
    if (current.length === 0) return;
    if (current.length === 1) {
      batches.push({ kind: 'single', item: current[0] });
    } else {
      batches.push({
        kind: 'batch',
        items: current,
        body: `[${current.map(item => item.body).join(',')}]`,
      });
    }
    current = [];
    currentBytes = 2;
  };

  for (const item of items) {
    if (item.bytes > API_METRICS_MAX_BATCH_BYTES) {
      flushCurrent();
      batches.push({ kind: 'single', item });
      continue;
    }
    if (
      current.length >= API_METRICS_MAX_BATCH_RECORDS ||
      (current.length > 0 && currentBytes + 1 + item.bytes > API_METRICS_MAX_BATCH_BYTES)
    ) {
      flushCurrent();
    }
    currentBytes += item.bytes + (current.length > 0 ? 1 : 0);
    current.push(item);
  }
  flushCurrent();
  return batches;
}

function isLegacyArrayRejection(responseBody: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseBody);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  const body = parsed as Record<string, unknown>;
  if (body.error !== 'Invalid request body' || !Array.isArray(body.issues)) return false;
  return body.issues.some(issue => {
    if (typeof issue !== 'object' || issue === null) return false;
    const entry = issue as Record<string, unknown>;
    return (
      entry.code === 'invalid_type' &&
      entry.expected === 'object' &&
      Array.isArray(entry.path) &&
      entry.path.length === 0
    );
  });
}

async function postMetricBody(
  sender: Extract<ApiMetricsSender, { kind: 'sts' }>,
  authorization: string,
  body: string,
  inspectLegacyRejection: boolean
): Promise<PostOutcome> {
  try {
    const response = await fetch(sender.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization,
      },
      body,
      // The credential is for this origin only; a redirect never carries it elsewhere.
      redirect: 'error',
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return 'ok';
    }
    if (inspectLegacyRejection && response.status === 400) {
      const responseText = await response.text().catch(() => null);
      if (responseText !== null && isLegacyArrayRejection(responseText)) {
        return 'legacy_rejected';
      }
      console.error('o11y api metrics: ingest rejected metric', { status: response.status });
      return 'rejected';
    }
    await response.body?.cancel().catch(() => {});
    console.error('o11y api metrics: ingest rejected metric', { status: response.status });
    return 'rejected';
  } catch (error) {
    // Best-effort only; never fail the caller request.
    console.error('o11y api metrics: send failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return 'failed';
  }
}

const API_METRICS_LEGACY_FALLBACK_CONCURRENCY = 4;

async function sendMetricBatch(authorization: string, batch: MetricBatch): Promise<void> {
  const sender = apiMetricsSender;
  if (sender.kind !== 'sts') return;

  if (batch.kind === 'single') {
    await postMetricBody(sender, authorization, batch.item.body, false);
    return;
  }

  const outcome = await postMetricBody(sender, authorization, batch.body, true);
  if (outcome !== 'legacy_rejected') return;

  // An older receiver validates the legacy single-object contract and rejects an array before
  // writing anything. Send the same metrics as singletons; never retry ambiguous failures. Bound
  // the fallback concurrency so a large batch cannot burst requests at a degraded receiver.
  console.error('o11y api metrics: ingest rejected metric', { status: 400 });
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < batch.items.length) {
      const item = batch.items[nextIndex++];
      await postMetricBody(sender, authorization, item.body, false);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(API_METRICS_LEGACY_FALLBACK_CONCURRENCY, batch.items.length) },
      () => worker()
    )
  );
}

function launchMetricBatch(authorization: string, batch: MetricBatch): void {
  const items = batch.kind === 'single' ? [batch.item] : batch.items;
  const finish = () => {
    for (const item of items) item.resolve();
  };
  void sendMetricBatch(authorization, batch).then(finish, error => {
    console.error('o11y api metrics: send failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    finish();
  });
}

function flushPendingMetrics(): void {
  flushScheduled = false;
  const groups = [...pendingMetricsByCredential];
  pendingMetricsByCredential.clear();
  for (const [authorization, items] of groups) {
    for (const batch of planMetricBatches(items)) {
      launchMetricBatch(authorization, batch);
    }
  }
}

function enqueueApiMetric(body: string, bytes: number, authorization: string): Promise<void> {
  const deferred = Promise.withResolvers<void>();
  const item: QueuedApiMetric = { body, bytes, resolve: deferred.resolve };
  const queued = pendingMetricsByCredential.get(authorization);
  if (queued) queued.push(item);
  else pendingMetricsByCredential.set(authorization, [item]);
  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(flushPendingMetrics);
  }
  return deferred.promise;
}

async function sendApiMetrics(params: ApiMetricsParams): Promise<void> {
  const sender = apiMetricsSender;
  if (sender.kind !== 'sts') return;

  const parsed = ApiMetricsParamsSchema.safeParse(params);
  if (!parsed.success) {
    console.error('o11y api metrics: dropping invalid metric', {
      issues: parsed.error.issues.map(issue => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    });
    return;
  }

  const credential = await stsAuthorization(sender.environment);
  if (credential === null) return;

  const body = JSON.stringify(parsed.data);
  const bytes = utf8Encoder.encode(body).byteLength;
  // Coalesce only metrics ready in this microtask turn; no timer waits for more traffic.
  await enqueueApiMetric(body, bytes, credential.authorization);
}

export function emitApiMetrics(params: ApiMetricsParams) {
  if (!sends()) {
    reportSenderStateOnce();
    return;
  }

  after(async () => {
    await sendApiMetrics(params);
  });
}

export function emitGatewayApiMetrics(params: ApiMetricsParams) {
  emitApiMetrics(params);
}

export function emitApiMetricsForResponse(
  params: Omit<ApiMetricsParams, 'completeRequestMs'>,
  statsPromise: Promise<StreamUsageStats | null>,
  requestStartedAt: number
) {
  if (!sends()) {
    reportSenderStateOnce();
    return;
  }

  // Accounting reports a usage parse failure; metrics still record the request without a provider.
  after(
    statsPromise
      .catch(() => null)
      .then(async stats => {
        const completeRequestMs = Math.max(0, Math.round(performance.now() - requestStartedAt));

        const derived = deriveStreamOutcome(stats, params.statusCode, params.isStreaming);
        await sendApiMetrics({
          ...params,
          statusCode: derived.statusCode,
          streamOutcome: derived.streamOutcome ?? params.streamOutcome,
          inferenceProvider: stats?.inference_provider ?? undefined,
          completeRequestMs,
        } satisfies ApiMetricsParams);
      })
  );
}
