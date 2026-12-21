import { after } from 'next/server';
import { O11Y_SERVICE_URL, STS_URL } from '@kilocode/web-shared/lib/config.server';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-deployment';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { MicrodollarUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { parseInternalServiceUrl } from '@kilocode/web-shared/lib/internal-service-url';
import { ApiMetricsParamsSchema, type ApiMetricsParamsInput } from '@kilocode/worker-utils';
import { resolveApiMetricsSender } from './api-metrics-sender';
import { STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import type { ApiMetricsTokenRead } from './api-metrics-sts';

export type ApiMetricsParams = ApiMetricsParamsInput;

export type ApiMetricsTokens = NonNullable<ApiMetricsParams['tokens']>;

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
    url: baseUrl ? new URL('/ingest/api-metrics', baseUrl) : null,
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

/**
 * This process's send health. A failed send is reported once per failure episode, and recovery
 * once with the number of metrics dropped during it, never per metric.
 */
type SendHealth = { state: 'healthy' } | { state: 'failing'; since: number; dropped: number };

let sendHealth: SendHealth = { state: 'healthy' };

function reportSendSuccess(): void {
  if (sendHealth.state === 'healthy') return;
  console.info('o11y api metrics: sending recovered', {
    dropped: sendHealth.dropped,
    failingMs: Date.now() - sendHealth.since,
  });
  sendHealth = { state: 'healthy' };
}

function reportSendFailure(failure: { errorName: string } | { status: number }): void {
  if (sendHealth.state === 'failing') {
    sendHealth = { ...sendHealth, dropped: sendHealth.dropped + 1 };
    return;
  }
  console.error('o11y api metrics: send failed; dropping metrics until one succeeds', {
    ...failure,
    droppedBefore: 0,
  });
  sendHealth = { state: 'failing', since: Date.now(), dropped: 1 };
}

async function sendApiMetrics(params: ApiMetricsParams): Promise<void> {
  const sender = apiMetricsSender;
  if (sender.kind !== 'sts') return;

  const parsed = ApiMetricsParamsSchema.safeParse(params);
  if (!parsed.success) {
    console.error('o11y api metrics: invalid metric; dropping', {
      paths: parsed.error.issues.map(issue => issue.path.map(String).join('.')),
    });
    return;
  }

  const credential = await stsAuthorization(sender.environment);
  if (credential === null) return;

  try {
    const response = await fetch(sender.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...credential,
      },
      body: JSON.stringify(params),
      // The credential is for this origin only; a redirect never carries it elsewhere.
      redirect: 'error',
    });
    if (!response.ok) {
      reportSendFailure({ status: response.status });
      return;
    }
    reportSendSuccess();
  } catch (error) {
    // Best-effort only; never fail the caller request.
    reportSendFailure({ errorName: error instanceof Error ? error.name : typeof error });
  }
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
  statsPromise: Promise<Pick<MicrodollarUsageStats, 'inference_provider'> | null>,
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

        await sendApiMetrics({
          ...params,
          inferenceProvider: stats?.inference_provider ?? undefined,
          completeRequestMs,
        } satisfies ApiMetricsParams);
      })
  );
}
