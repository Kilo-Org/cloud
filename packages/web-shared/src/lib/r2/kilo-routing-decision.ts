import type { EnkryptGuardrailReport } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import type {
  RouteFailoverAttempt,
  KiloRoutingDecisionRecord,
  ProviderRoutingDecision,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  aiProviderMetadataKey,
  aiProviderMetadataBucketName,
  scheduleAiProviderMetadataArchive,
} from '@kilocode/web-shared/lib/r2/ai-provider-metadata-bucket';
import {
  createUpstreamIdFallback,
  kiloRequestFacts,
  type UpstreamIdCapture,
} from '@kilocode/web-shared/lib/r2/upstream-id';
import { createVercelProviderMetadataCollector } from '@kilocode/web-shared/lib/r2/vercel-provider-metadata';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const LOG_SOURCE = 'kilo-routing-decision';

export type AiProviderMetadataCapture = UpstreamIdCapture & {
  /**
   * With `replace: true` the record is rebuilt from the new decision and keeps only `created_at`;
   * other record-level fields, such as `upstream_error_code`, are cleared.
   */
  captureRoutingDecision: (
    decision: ProviderRoutingDecision,
    options?: { replace?: boolean }
  ) => void;
  captureVercelMetadata: (value: unknown) => void;
  /** Called at upload time, after the response. */
  captureEnkryptReport: (report: () => Promise<EnkryptGuardrailReport | null>) => void;
  /** Awaited at upload time, after the response. */
  captureRouteFailoverAttempts: (attempts: Promise<readonly RouteFailoverAttempt[]>) => void;
  captureUpstreamErrorCode: (
    code: NonNullable<KiloRoutingDecisionRecord['upstream_error_code']>
  ) => void;
  waitFor: (promise: Promise<unknown>) => void;
};

export function createAiProviderMetadataCapture(
  usageId: string,
  vercelRequestId: string | null,
  maxTokens?: unknown
): AiProviderMetadataCapture | undefined {
  const bucket = aiProviderMetadataBucketName(LOG_SOURCE);
  if (!bucket) return undefined;

  const vercel = createVercelProviderMetadataCollector();
  let record: KiloRoutingDecisionRecord | undefined;
  let parsing: Promise<void> | undefined;
  let enkryptReport: (() => Promise<EnkryptGuardrailReport | null>) | undefined;
  let routeFailoverAttempts: (() => Promise<readonly RouteFailoverAttempt[]>) | undefined;
  let upstreamId: string | undefined;
  const upstreamIdFallback = createUpstreamIdFallback();
  const readReport = async <T>(name: string, report: (() => Promise<T>) | undefined) =>
    report?.().catch((error: unknown) => {
      errorExceptInTest(`[${LOG_SOURCE}] ${name} failed; archived without it`, {
        usageId,
        errorType: error instanceof Error ? error.name : 'unknown',
      });
      return null;
    });

  return {
    captureRoutingDecision(decision, options) {
      if (record && !options?.replace) return;
      const alreadyScheduled = record !== undefined;
      record = {
        schema_version: 1,
        usage_id: usageId,
        created_at: record?.created_at ?? new Date().toISOString(),
        ...decision,
      };
      if (alreadyScheduled) return;
      scheduleAiProviderMetadataArchive({
        bucket,
        logSource: LOG_SOURCE,
        logContext: { usageId },
        key: aiProviderMetadataKey(usageId),
        body: async () => {
          if (parsing) await Promise.race([parsing, vercel.completed]);
          if (upstreamId === undefined) {
            // The rewrite may capture an id while this awaits, and that id wins.
            const fallbackId = await upstreamIdFallback.read();
            upstreamId ??= fallbackId;
          }
          const kilo = kiloRequestFacts(upstreamId, vercelRequestId, maxTokens);
          const metadata = vercel.snapshot();
          const [enkrypt, failoverAttempts] = await Promise.all([
            readReport('Enkrypt report', enkryptReport),
            readReport('route failover attempts', routeFailoverAttempts),
          ]);
          return JSON.stringify({
            ...record,
            ...(kilo ? { kilo } : {}),
            ...(metadata ? { vercel: { metadata } } : {}),
            ...(enkrypt ? { enkrypt } : {}),
            ...(failoverAttempts?.length ? { byok_failover_attempts: failoverAttempts } : {}),
          });
        },
      });
    },
    captureVercelMetadata(value) {
      vercel.capture(value, record?.api_kind);
    },
    captureEnkryptReport(report) {
      enkryptReport = report;
    },
    captureRouteFailoverAttempts(attempts) {
      routeFailoverAttempts = () => attempts;
    },
    captureUpstreamErrorCode(code) {
      if (record) record.upstream_error_code = code;
    },
    captureUpstreamId(id) {
      upstreamId ??= id;
    },
    captureUpstreamIdFallback: upstreamIdFallback.capture,
    waitFor(promise) {
      parsing = promise.then(
        () => {},
        () => {}
      );
    },
  };
}
