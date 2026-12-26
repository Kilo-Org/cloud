import {
  EnkryptUsageBatchWriteResponseSchema,
  EnkryptUsageWriteResponseSchema,
  ExaUsageBatchWriteResponseSchema,
  ExaUsageWriteResponseSchema,
  UsageRecordBatchResponseSchema,
  UsageRecordResponseSchema,
  USAGE_CLASS_LIMIT_HEADER,
  USAGE_CLASS_LIMIT_NON_LLM,
  USAGE_WRITE_SOURCE_HEADER,
  USAGE_WRITE_SOURCES,
  UsageWriterAdmissionRejectionSchema,
  toUsageRecordWireBody,
  type EnkryptUsageBatchWriteResponse,
  type EnkryptUsageWrite,
  type EnkryptUsageWriteResponse,
  type ExaUsageBatchWriteResponse,
  type ExaUsageRecord,
  type ExaUsageWriteResponse,
  type UsageRecordBatchResponse,
  type UsageRecordRequest,
  type UsageRecordResponse,
  type UsageWriteSource,
  type UsageWriterAdmissionRejectionReason,
} from '@kilocode/usage-contracts';
import { readBoundedStream } from './bounded-stream-reader';
import { withTimeoutSignal } from './fetch-timeout';

type AdmissionReason = UsageWriterAdmissionRejectionReason;

/** Exactly one credential: the legacy shared secret or an STS service token, never both. */
export type UsageWriterConfig = {
  url?: string;
  protectionBypass?: string;
  source?: UsageWriteSource;
  traceparent?: string;
  tracestate?: string;
} & ({ secret?: string; serviceToken?: never } | { secret?: never; serviceToken: string });

type UnavailableWrite = {
  kind: 'unavailable';
  reason:
    | 'missing_config'
    | 'http_error'
    | 'invalid_response'
    | 'not_recorded'
    | 'timeout'
    | 'request_failed';
  status?: number;
  admissionReason?: AdmissionReason;
  classOnly?: true;
};

type WriteSettlement<Result, Status extends string> = { kind: Status; result: Result };
type WriterStatus = 'recorded' | 'duplicate' | 'rejected';
type AcknowledgedWrite<Result> = WriteSettlement<Result, 'recorded' | 'duplicate'>;

export type LlmUsageWriteOutcome =
  | AcknowledgedWrite<NonNullable<UsageRecordResponse['result']>>
  | UnavailableWrite;

export type EnkryptUsageWriteOutcome =
  | AcknowledgedWrite<EnkryptUsageWriteResponse>
  | UnavailableWrite;

export type EnkryptUsageBatchWriteOutcome =
  | AcknowledgedWrite<EnkryptUsageBatchWriteResponse>
  | UnavailableWrite;

export type LlmUsageBatchWriteOutcome =
  | AcknowledgedWrite<UsageRecordBatchResponse>
  | UnavailableWrite;

export type ExaUsageBatchWriteOutcome =
  | { kind: 'recorded' | 'duplicate' | 'rejected'; result: ExaUsageBatchWriteResponse }
  | UnavailableWrite;

/**
 * `rejected` is a settled outcome: the writer resolved no payer and recorded nothing, so the
 * delivery is acknowledged and must not be resent.
 */
export type ExaUsageWriteOutcome =
  | WriteSettlement<ExaUsageWriteResponse, 'recorded' | 'duplicate' | 'rejected'>
  | UnavailableWrite;

type WriterRequest<Result, Status extends WriterStatus> = {
  usageId: string;
  usageKind?: 'enkrypt_usage' | 'exa_usage';
  body: unknown;
  acknowledge: (value: unknown) => WriteSettlement<Result, Status> | 'not_recorded' | 'invalid';
};

// The existing writer allows 150 seconds for its database transaction.
export const USAGE_WRITER_TIMEOUT_MS = 160_000;
// Sized for a full 32-record LLM batch response (per-record ids, timestamps and balances).
export const MAX_WRITER_RESPONSE_BYTES = 16_384;

/**
 * Only the error name is logged: transport, parse and stream messages can echo the writer URL or
 * the response body. `DOMException` is not always an `Error` instance across realms.
 */
function errorName(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
    ? error.name
    : typeof error;
}

async function sendUsageWrite<Result, Status extends WriterStatus>(
  request: WriterRequest<Result, Status>,
  config: UsageWriterConfig,
  fetchWriter: typeof fetch
): Promise<WriteSettlement<Result, Status> | UnavailableWrite> {
  const kindField = request.usageKind === undefined ? {} : { usageKind: request.usageKind };
  const unavailable = (
    reason: UnavailableWrite['reason'],
    status?: number,
    admissionReason?: AdmissionReason,
    error?: string
  ): UnavailableWrite => {
    console.warn('usage writer unavailable', {
      usageId: request.usageId,
      ...kindField,
      reason,
      ...(status === undefined ? {} : { status }),
      ...(error === undefined ? {} : { error }),
    });
    return {
      kind: 'unavailable',
      reason,
      ...(status === undefined ? {} : { status }),
      ...(admissionReason === undefined ? {} : { admissionReason }),
    };
  };

  const url = config.url;
  if (!url) return unavailable('missing_config');
  const bearer = config.serviceToken !== undefined;
  const credential = bearer ? config.serviceToken : config.secret;
  if (!credential || (bearer && config.secret !== undefined)) return unavailable('missing_config');

  return withTimeoutSignal(USAGE_WRITER_TIMEOUT_MS, async signal => {
    let response: Response | undefined;
    try {
      const activeResponse = await fetchWriter(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          [bearer ? 'authorization' : 'x-internal-api-key']: bearer
            ? `Bearer ${credential}`
            : credential,
          ...(config.source ? { [USAGE_WRITE_SOURCE_HEADER]: config.source } : {}),
          ...(config.protectionBypass
            ? { 'x-vercel-protection-bypass': config.protectionBypass }
            : {}),
          ...(config.traceparent ? { traceparent: config.traceparent } : {}),
          ...(config.tracestate ? { tracestate: config.tracestate } : {}),
        },
        body: JSON.stringify(request.body),
        signal,
      });
      response = activeResponse;
      if (activeResponse.status === 429) {
        let admissionReason: AdmissionReason | undefined;
        let bodyError: string | undefined;
        try {
          if (activeResponse.body) {
            const body = await readBoundedStream(activeResponse.body, MAX_WRITER_RESPONSE_BYTES);
            if (body.ok) {
              const value: unknown = JSON.parse(
                new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body.bytes)
              );
              const parsed = UsageWriterAdmissionRejectionSchema.safeParse(value);
              if (parsed.success) admissionReason = parsed.data.reason;
            }
          }
        } catch (error) {
          // A partial, slow or malformed rejection remains generic HTTP 429 overload.
          bodyError = errorName(error);
        }
        const rejection = unavailable('http_error', 429, admissionReason, bodyError);
        if (
          request.usageKind !== undefined &&
          admissionReason === 'queue_limit' &&
          activeResponse.headers.get(USAGE_CLASS_LIMIT_HEADER) === USAGE_CLASS_LIMIT_NON_LLM
        )
          return { ...rejection, classOnly: true };
        return rejection;
      }
      if (!activeResponse.ok) return unavailable('http_error', activeResponse.status);
      if (!activeResponse.body) return unavailable('invalid_response');

      const body = await readBoundedStream(activeResponse.body, MAX_WRITER_RESPONSE_BYTES);
      if (!body.ok) return unavailable('invalid_response');
      const value: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body.bytes)
      );
      const acknowledgement = request.acknowledge(value);
      if (acknowledgement === 'not_recorded') return unavailable('not_recorded');
      if (acknowledgement === 'invalid') return unavailable('invalid_response');

      if (config.source !== USAGE_WRITE_SOURCES.QUEUE)
        console.info('usage writer acknowledged', {
          usageId: request.usageId,
          ...kindField,
          outcome: acknowledgement.kind,
        });
      return acknowledgement;
    } catch (error) {
      return unavailable(
        signal.aborted ? 'timeout' : response ? 'invalid_response' : 'request_failed',
        undefined,
        undefined,
        errorName(error)
      );
    } finally {
      // Release unread error bodies without letting cleanup alter the write outcome. A read body is
      // already closed, cancelled or errored, and cancelling an errored stream rejects again.
      if (response && !response.bodyUsed)
        void response.body?.cancel().catch((error: unknown) => {
          console.warn('usage writer response release failed', {
            usageId: request.usageId,
            ...kindField,
            error: errorName(error),
          });
        });
    }
  });
}

export function recordLlmUsage(
  payload: UsageRecordRequest,
  config: UsageWriterConfig,
  fetchWriter: typeof fetch = fetch
): Promise<LlmUsageWriteOutcome> {
  return sendUsageWrite(
    {
      usageId: payload.core.id,
      body: toUsageRecordWireBody(payload),
      acknowledge(value) {
        const parsed = UsageRecordResponseSchema.safeParse(value);
        if (!parsed.success) return 'invalid';
        if (parsed.data.status === 'not_recorded') return 'not_recorded';
        const result = parsed.data.result;
        if (result.usageId !== payload.core.id) return 'invalid';
        return { kind: parsed.data.status, result };
      },
    },
    config,
    fetchWriter
  );
}

/**
 * The echo is optional in the contract for writers deployed before it, but a queued delivery is
 * acknowledged only by an echo of this record's id.
 */
export function recordEnkryptUsage(
  record: EnkryptUsageWrite,
  config: UsageWriterConfig,
  fetchWriter: typeof fetch = fetch
): Promise<EnkryptUsageWriteOutcome> {
  return sendUsageWrite(
    {
      usageId: record.id,
      usageKind: 'enkrypt_usage',
      body: record,
      acknowledge(value) {
        const parsed = EnkryptUsageWriteResponseSchema.safeParse(value);
        if (!parsed.success || parsed.data.usageId !== record.id) return 'invalid';
        return { kind: parsed.data.status, result: parsed.data };
      },
    },
    config,
    fetchWriter
  );
}

/** Posts a bounded LLM usage batch and requires one matching per-record response. */
export function recordLlmUsageBatch(
  payloads: UsageRecordRequest[],
  config: UsageWriterConfig,
  fetchWriter: typeof fetch = fetch
): Promise<LlmUsageBatchWriteOutcome> {
  return sendUsageWrite(
    {
      usageId: payloads[0].core.id,
      body: { records: payloads.map(toUsageRecordWireBody) },
      acknowledge(value) {
        const parsed = UsageRecordBatchResponseSchema.safeParse(value);
        if (!parsed.success || parsed.data.results.length !== payloads.length) return 'invalid';
        for (let index = 0; index < payloads.length; index++) {
          const result = parsed.data.results[index];
          if (result.status === 'not_recorded') {
            if (result.result !== null) return 'invalid';
            continue;
          }
          if (result.result === null || result.result.usageId !== payloads[index].core.id)
            return 'invalid';
        }
        const settled = parsed.data.results.filter(result => result.status !== 'not_recorded');
        if (settled.length === 0) return 'not_recorded';
        const kind = settled.every(result => result.status === 'duplicate')
          ? 'duplicate'
          : 'recorded';
        return { kind, result: parsed.data };
      },
    },
    config,
    fetchWriter
  );
}

/** Posts a bounded Enkrypt usage batch and requires one matching echo per record. */
export function recordEnkryptUsageBatch(
  records: EnkryptUsageWrite[],
  config: UsageWriterConfig,
  fetchWriter: typeof fetch = fetch
): Promise<EnkryptUsageBatchWriteOutcome> {
  return sendUsageWrite(
    {
      usageId: records[0].id,
      usageKind: 'enkrypt_usage',
      body: { records },
      acknowledge(value) {
        const parsed = EnkryptUsageBatchWriteResponseSchema.safeParse(value);
        if (!parsed.success || parsed.data.results.length !== records.length) return 'invalid';
        for (let index = 0; index < records.length; index++) {
          if (parsed.data.results[index].usageId !== records[index].id) return 'invalid';
        }
        const kind = parsed.data.results.every(result => result.status === 'duplicate')
          ? 'duplicate'
          : 'recorded';
        return { kind, result: parsed.data };
      },
    },
    config,
    fetchWriter
  );
}

/** Posts a bounded Exa usage batch and requires one matching echo per record. */
export function recordExaUsageBatch(
  records: ExaUsageRecord[],
  config: UsageWriterConfig,
  fetchWriter: typeof fetch = fetch
): Promise<ExaUsageBatchWriteOutcome> {
  return sendUsageWrite(
    {
      usageId: records[0].id,
      usageKind: 'exa_usage',
      body: { records },
      acknowledge(value) {
        const parsed = ExaUsageBatchWriteResponseSchema.safeParse(value);
        if (!parsed.success || parsed.data.results.length !== records.length) return 'invalid';
        for (let index = 0; index < records.length; index++) {
          if (parsed.data.results[index].usageId !== records[index].id) return 'invalid';
        }
        const kind = parsed.data.results.every(result => result.status === 'duplicate')
          ? 'duplicate'
          : parsed.data.results.every(result => result.status === 'rejected')
            ? 'rejected'
            : 'recorded';
        return { kind, result: parsed.data };
      },
    },
    config,
    fetchWriter
  );
}

/** A queued delivery is acknowledged only by an echo of this record's id. */
export function recordExaUsage(
  record: ExaUsageRecord,
  config: UsageWriterConfig,
  fetchWriter: typeof fetch = fetch
): Promise<ExaUsageWriteOutcome> {
  return sendUsageWrite(
    {
      usageId: record.id,
      usageKind: 'exa_usage',
      body: record,
      acknowledge(value) {
        const parsed = ExaUsageWriteResponseSchema.safeParse(value);
        if (!parsed.success || parsed.data.usageId !== record.id) return 'invalid';
        return { kind: parsed.data.status, result: parsed.data };
      },
    },
    config,
    fetchWriter
  );
}
