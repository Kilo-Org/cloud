import {
  EXPORT_FILE_SCHEMA_VERSION,
  EXPORT_MESSAGE_OPERATION,
  EXPORT_SCHEMA_VERSION,
  ExportQueueMessageSchema,
  type ExportCursor,
  type ExportQueueMessage,
} from './contracts';
import {
  createReplicaDatabase,
  createStateDb,
  type ExportCompletionResult,
  type ExportJob,
  type HyperdriveBinding,
  type PendingOutboxClaim,
  type ReplicaDatabase,
  type StateDb,
} from './databases';
import { SessionTranscriptFetchError, SourceReadError, TerminalExportError } from './errors';
import {
  STS_WEB_USER_DATA_EXPORT_READY,
  webInternalSender,
  webInternalCredential,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { STS_SESSION_INGEST_USER_DATA_EXPORT_READ } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  isUserDataExportSessionTranscriptNotFoundError as isNotFoundError,
  USER_DATA_EXPORT_SESSION_TRANSCRIPT_PATH as TRANSCRIPT_PATH,
  type UserDataExportSessionTranscriptRequest,
} from '@kilocode/worker-utils';
import {
  createSourceAdapters,
  findPresentWarehouseTables,
  warehouseRequirements,
  USER_ONLY_SOURCES,
  type ExportRecord,
  type ExportSubject,
  type SourcePage,
} from './source-adapters';
import type { SourceAdapter, ReplicaQuery } from './source-adapters';
import { uploadGzipStream } from './gzip';
import { logExportEvent, safeError } from './logging';
import { classifyFetchFailure, setSpanFields, withSpan } from './observability';
import {
  readUserDataExportSecret,
  userDataExportBrokerProof,
  type UserDataExportSecretsEnv,
} from './secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { InternalReceiverEnv } from '@kilocode/worker-utils/internal-service-receiver';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import {
  exportIdFromUserDataExportObjectKey,
  USER_DATA_EXPORT_ARCHIVE_CONTENT_DISPOSITION,
  USER_DATA_EXPORT_ARCHIVE_CONTENT_TYPE,
  userDataExportObjectKey,
} from '@kilocode/worker-uts-auth';

/**
 * The wall-clock deadlines, and the reason tuning past this point does not help.
 *
 * These are not the only ceiling a large export runs into. `limits.cpu_ms` in
 * `wrangler.jsonc` is 300,000, which is Cloudflare's MAXIMUM rather than a number we
 * chose, so it cannot be raised. Measured on the organization export of 2026-08-15: 202 s
 * of CPU to write 5.34 M records, or roughly 38 microseconds per record. That puts a hard
 * ceiling near 7.5 M records on any single invocation, whatever the read path costs.
 *
 * So making reads faster moves the binding constraint from this deadline to that cap
 * rather than removing it. The same export had already been sped up 3.2x — 1.65 M records
 * to 5.34 M in the identical 12 minutes — and still died, on the last of its fourteen
 * sources. An organization whose export does not fit needs the work SPLIT across
 * invocations, not made faster inside one.
 *
 * The state columns for that still exist: `current_source`, `source_cursor` and
 * `next_part_number` on `user_data_exports`, which `hasRetiredGeneratorState` below
 * rejects because this generator is one-shot.
 */
const MAX_PROCESSING_MS = 13 * 60 * 1000;
const SOURCE_PROCESSING_MS = 12 * 60 * 1000;
const PART_BYTES = 5 * 1024 * 1024;
/**
 * The page size for every source that does not override it, which is every NARROW source:
 * measured row widths there leave a page of this size inside the byte budget. The sources
 * whose rows are large enough for that to matter set `pageSize` themselves, and the budget
 * all of those are derived from is documented beside them in `source-adapters.ts`.
 *
 * Raised from 1,000 on 2026-08-15. A page costs a few hundred milliseconds of fixed round
 * trip before returning a row, so an export's wall clock tracks page COUNT far more than
 * page size, and an organization export was exhausting the 13-minute deadline on round
 * trips alone.
 */
const PAGE_SIZE = 4_000;

function exportDeadlineError(): TerminalExportError {
  return new TerminalExportError(
    'export_deadline_exceeded',
    'The export was too large to complete within the processing limit.',
    'Export exceeded the 13-minute processing deadline'
  );
}

export function hasRetiredGeneratorState(
  job: Pick<ExportJob, 'current_source' | 'source_cursor' | 'next_part_number'>
): boolean {
  return job.current_source !== null || job.source_cursor !== null || job.next_part_number !== 1;
}

export async function closeReplicaDatabase(input: {
  database: ReplicaDatabase | undefined;
  exportId: string;
  generation: number;
}): Promise<void> {
  if (!input.database) return;
  try {
    await input.database.close();
  } catch (error) {
    // Cleanup must be awaited, but it must not replace the generation outcome. In
    // particular, a close failure after state completion must not retry a ready export.
    logExportEvent('warn', 'export_warehouse_close_failed', {
      exportId: input.exportId,
      generation: input.generation,
      ...safeError(error),
    });
  }
}

export async function handleGenerationFailure(input: {
  error: unknown;
  exportId: string;
  generation: number;
  leaseToken: string;
  phase: string;
  source: string | null;
  markFailed: (input: {
    exportId: string;
    generation: number;
    leaseToken: string;
    failureCode: string;
    redactedMessage: string;
  }) => Promise<void>;
  releaseForRetry: (exportId: string, generation: number, leaseToken: string) => Promise<void>;
}): Promise<'failed' | 'retry'> {
  if (input.error instanceof TerminalExportError) {
    await input.markFailed({
      exportId: input.exportId,
      generation: input.generation,
      leaseToken: input.leaseToken,
      failureCode: input.error.failureCode,
      redactedMessage: input.error.redactedMessage,
    });
    logExportEvent('error', 'export_generation_failed', {
      exportId: input.exportId,
      generation: input.generation,
      phase: input.phase,
      source: input.source,
      terminal: true,
      failureCode: input.error.failureCode,
      ...safeError(input.error),
    });
    return 'failed';
  }

  await input.releaseForRetry(input.exportId, input.generation, input.leaseToken);
  logExportEvent('error', 'export_generation_failed', {
    exportId: input.exportId,
    generation: input.generation,
    phase: input.phase,
    source: input.source,
    terminal: false,
    ...safeError(input.error),
  });
  return 'retry';
}

/**
 * Deployment bindings and vars come from the generated `Cloudflare.Env` so a binding added to
 * `worker-configuration.d.ts` flows through without being listed here. String literals widen to
 * `string` so development and test overrides stay assignable. `wrangler-config.test.ts` checks
 * that every binding and var in `wrangler.jsonc` is declared in the generated file.
 */
type GeneratedDeploymentEnv = {
  [K in keyof Cloudflare.Env]: Cloudflare.Env[K] extends string ? string : Cloudflare.Env[K];
};

/**
 * Generated keys this type narrows or makes optional. Every one is required to exist in
 * `worker-configuration.d.ts`, so deleting a configured binding or var is a compile error.
 */
type OverriddenDeploymentEnvKey =
  | 'PRIMARY_STATE_DB'
  | 'EXPORT_WAREHOUSE_DB'
  | 'EXPORT_QUEUE'
  | 'USER_DATA_EXPORT_WEB_URL'
  | 'WORKER_ENV'
  | 'STS_ENVIRONMENT'
  | 'STS_RESOURCE_ORIGIN'
  | 'STS'
  | 'UTS_FEED';

/** Fails typecheck when an overridden key is absent from the generated env. */
type AssertGeneratedEnvKeys<K extends keyof GeneratedDeploymentEnv> = K;

type GeneratedDeployment = Omit<
  GeneratedDeploymentEnv,
  AssertGeneratedEnvKeys<OverriddenDeploymentEnvKey>
>;

export type ExportEnv = UserDataExportSecretsEnv &
  GeneratedDeployment & {
    PRIMARY_STATE_DB: HyperdriveBinding;
    /** Export warehouse. Read only, frozen at its load cutoff. */
    EXPORT_WAREHOUSE_DB: HyperdriveBinding;
    EXPORT_QUEUE: Queue<ExportQueueMessage>;
    USER_DATA_EXPORT_WEB_URL?: string;
    WORKER_ENV?: string;
    STS_ENVIRONMENT?: string;
    STS_RESOURCE_ORIGIN?: string;
    /** The UTS feed Worker's `FeedReader` entrypoint; absent until that Worker is deployed. */
    UTS_FEED?: UtsFeedBinding;
    /** Keys the privacy-safe client network hash in the unauthorized log; absent omits the hash. */
    CLIENT_GEO_HASH_KEY?: string;
  } & WebInternalAuthEnv &
  InternalReceiverEnv;

type SessionTranscriptExportEnv = Pick<ExportEnv, 'API_REQUEST_LOG_BUCKET'> &
  Partial<Pick<ExportEnv, 'SESSION_INGEST' | 'STS' | 'WORKER_ENV' | 'STS_BROKER_CALLER_HMAC_KEY'>>;

/** One transcript read is bounded in wall time and buffered bytes. */
const SESSION_TRANSCRIPT_TIMEOUT_MS = 30_000;
const MAX_SESSION_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/**
 * Read one v2 session transcript from session-ingest over its service binding, minting the
 * purpose-built STS token. A missing or retired transcript is null; a missing credential,
 * refused token, timeout, oversized body, or any non-404 service failure rejects so the source
 * is recorded as failed.
 */
async function fetchSessionTranscript(
  env: SessionTranscriptExportEnv,
  input: UserDataExportSessionTranscriptRequest
): Promise<string | null> {
  if (!env.SESSION_INGEST) {
    throw new SessionTranscriptFetchError(
      'TRANSCRIPT_BINDING_MISSING',
      'binding_unavailable',
      'session transcript service binding unavailable'
    );
  }
  const read = await readStsToken(env.STS, STS_SESSION_INGEST_USER_DATA_EXPORT_READ, undefined, {
    brokerProof: userDataExportBrokerProof(env),
  });
  if (read.kind !== 'token') {
    throw new SessionTranscriptFetchError(
      'TRANSCRIPT_CREDENTIAL_UNAVAIL',
      read.reason,
      'session transcript credential unavailable'
    );
  }

  const signal = AbortSignal.timeout(SESSION_TRANSCRIPT_TIMEOUT_MS);
  const response = await env.SESSION_INGEST.fetch(
    new Request(`https://session-ingest${TRANSCRIPT_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${read.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
      redirect: 'manual',
      signal,
    })
  ).catch((error: unknown) => {
    const reason = classifyFetchFailure(error);
    const code =
      reason === 'timeout'
        ? 'TRANSCRIPT_TIMEOUT'
        : reason === 'aborted'
          ? 'TRANSCRIPT_ABORTED'
          : 'TRANSCRIPT_FETCH_FAILED';
    throw new SessionTranscriptFetchError(code, reason, 'session transcript request failed');
  });
  if (response.status !== 404 && response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new SessionTranscriptFetchError(
      'TRANSCRIPT_HTTP_ERROR',
      'http_status',
      `session transcript service responded ${response.status}`,
      response.status
    );
  }
  const body = response.body
    ? await readBoundedBody(response.body, MAX_SESSION_TRANSCRIPT_BYTES, { signal })
    : ({ ok: true, bytes: new Uint8Array() } as const);
  if (!body.ok) {
    if (body.reason === 'too_large') {
      throw new SessionTranscriptFetchError(
        'TRANSCRIPT_RESPONSE_TOO_LARGE',
        'too_large',
        'session transcript response exceeded the size limit',
        response.status
      );
    }
    if (body.reason === 'aborted' || body.reason === 'timeout') {
      const reason =
        body.reason === 'timeout' || classifyFetchFailure(signal.reason) === 'timeout'
          ? 'timeout'
          : 'aborted';
      throw new SessionTranscriptFetchError(
        reason === 'timeout' ? 'TRANSCRIPT_TIMEOUT' : 'TRANSCRIPT_ABORTED',
        reason,
        'session transcript request timed out',
        response.status
      );
    }
    throw new SessionTranscriptFetchError(
      'TRANSCRIPT_READ_FAILED',
      'read_failed',
      'session transcript response read failed',
      response.status
    );
  }
  const text = new TextDecoder().decode(body.bytes);

  if (response.status === 404) {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new SessionTranscriptFetchError(
        'TRANSCRIPT_UNEXPECTED_404',
        'unexpected_not_found',
        'session transcript service returned an unexpected not-found response',
        404
      );
    }
    if (
      typeof payload === 'object' &&
      payload !== null &&
      isNotFoundError((payload as { error?: unknown }).error)
    ) {
      return null;
    }
    throw new SessionTranscriptFetchError(
      'TRANSCRIPT_UNEXPECTED_404',
      'unexpected_not_found',
      'session transcript service returned an unexpected not-found response',
      404
    );
  }
  return text;
}

export function createExportSourceAdapters(
  env: SessionTranscriptExportEnv,
  warehouseQuery: ReplicaQuery
) {
  return createSourceAdapters({
    warehouseQuery,
    readApiRequestLogBlob: async key => {
      const object = await env.API_REQUEST_LOG_BUCKET.get(key);
      return object ? object.text() : null;
    },
    readSessionTranscript: input => fetchSessionTranscript(env, input),
  });
}

function isMissingMultipartUpload(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const value = error as { code?: unknown; name?: unknown };
  return value.code === 10024 || value.name === 'NoSuchUpload';
}

async function abortMultipartUpload(upload: Pick<R2MultipartUpload, 'abort'>): Promise<void> {
  try {
    await upload.abort();
  } catch (error) {
    if (!isMissingMultipartUpload(error)) throw error;
  }
}

export const exportArtifact = {
  contentDisposition: USER_DATA_EXPORT_ARCHIVE_CONTENT_DISPOSITION,
  contentType: USER_DATA_EXPORT_ARCHIVE_CONTENT_TYPE,
} as const;

export function isAllowedWebCallbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' && url.hostname === 'api.kilo.ai') ||
      (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))
    );
  } catch {
    return false;
  }
}

/**
 * The source after this one, or null at the end. One rule, because the failure path and
 * the completion path both advance and must agree on what comes next; when they were
 * written out separately a change to either was a change to only half the loop.
 */
export function nextReadableAdapter(
  adapters: SourceAdapter[],
  from: SourceAdapter
): SourceAdapter | null {
  return adapters.slice(adapters.indexOf(from) + 1).find(item => item.readPage) ?? null;
}

export function resolveSourceAdapter(adapters: SourceAdapter[]): SourceAdapter | undefined {
  return adapters.find(adapter => adapter.readPage);
}
export async function attachNewMultipartUpload(input: {
  upload: Pick<R2MultipartUpload, 'uploadId' | 'abort'>;
  exportId: string;
  generation: number;
  leaseToken: string;
  attach: (input: {
    exportId: string;
    generation: number;
    leaseToken: string;
    multipartUploadId: string;
  }) => Promise<'attached' | 'deleted' | 'lost_lease'>;
}): Promise<'attached' | 'deleted' | 'lost_lease'> {
  try {
    const result = await input.attach({
      exportId: input.exportId,
      generation: input.generation,
      leaseToken: input.leaseToken,
      multipartUploadId: input.upload.uploadId,
    });
    if (result !== 'attached') await input.upload.abort();
    return result;
  } catch (error) {
    await input.upload.abort().catch(() => undefined);
    throw error;
  }
}

export async function recoverInterruptedMultipartUpload(input: {
  upload: Pick<R2MultipartUpload, 'abort'>;
  clear: () => Promise<boolean>;
}): Promise<boolean> {
  await abortMultipartUpload(input.upload);
  return input.clear();
}
export async function persistCompletedExport(input: {
  complete: () => Promise<ExportCompletionResult>;
  completedObjectMatches: () => Promise<boolean>;
}): Promise<ExportCompletionResult> {
  try {
    return await input.complete();
  } catch (error) {
    if (await input.completedObjectMatches()) return 'already_completed';
    throw error;
  }
}

export async function handleFencedCompletion(input: {
  exportId: string;
  generation: number;
  scheduleObjectDeletion: () => Promise<boolean>;
}): Promise<boolean> {
  const cleanupScheduled = await input.scheduleObjectDeletion();
  logExportEvent('warn', 'export_completion_fenced', {
    exportId: input.exportId,
    generation: input.generation,
    reason: 'lost_lease_or_terminal_state',
    cleanupScheduled,
  });
  return cleanupScheduled;
}

function jsonLine(record: ExportRecord): string {
  return `${JSON.stringify(record)}\n`;
}

/**
 * Target size, in UTF-16 code units, of a serialized JSONL chunk. Buffering up to
 * this many characters before encoding keeps TextEncoder and stream writes
 * proportional to the export size rather than the record count, while bounding peak
 * buffered memory and keeping stream backpressure and deadline aborts responsive.
 */
export const EXPORT_CHUNK_CHARS = 65_536;

export type ExportChunkWriter = { write(chunk: Uint8Array): Promise<unknown> };

/**
 * Serialize records as JSONL and write them to `writer` in bounded chunks, returning
 * the exact number of UTF-8 bytes written.
 *
 * Output is byte-for-byte identical to encoding each `jsonLine(record)` on its own.
 * Lines are flushed before adding a record that would push the buffer past
 * `maxChunkChars`, and a single record larger than the bound is flushed on its own
 * rather than splitting a line. Writer rejections propagate unchanged.
 */
export async function writeExportRecords(
  records: Iterable<ExportRecord>,
  writer: ExportChunkWriter,
  options: { encoder?: TextEncoder; maxChunkChars?: number } = {}
): Promise<number> {
  const encoder = options.encoder ?? new TextEncoder();
  const maxChunkChars = options.maxChunkChars ?? EXPORT_CHUNK_CHARS;
  let buffered = '';
  let bufferedChars = 0;
  let writtenBytes = 0;
  const flush = async () => {
    if (bufferedChars === 0) return;
    const bytes = encoder.encode(buffered);
    await writer.write(bytes);
    writtenBytes += bytes.byteLength;
    buffered = '';
    bufferedChars = 0;
  };
  for (const record of records) {
    const line = jsonLine(record);
    if (bufferedChars > 0 && bufferedChars + line.length > maxChunkChars) {
      await flush();
    }
    buffered += line;
    bufferedChars += line.length;
    if (bufferedChars >= maxChunkChars) {
      await flush();
    }
  }
  await flush();
  return writtenBytes;
}

function strictIsoTimestamp(value: string): string {
  return new Date(value).toISOString();
}

/**
 * The subject a job reads for, derived from persisted state rather than passed in.
 *
 * A row that says 'organization' without an id cannot be scoped to anything, and
 * falling back to the requester would silently hand them a personal export they did
 * not ask for. The database CHECK makes this unreachable; this raises terminally if it
 * ever is, because no retry can add the missing id.
 */
export function exportSubject(job: ExportJob): ExportSubject {
  if (job.subject_type === 'organization') {
    if (!job.organization_id) {
      throw new TerminalExportError(
        'export_subject_incomplete',
        'This export could not be prepared. Please request it again.',
        'Organization export job has no organization_id'
      );
    }
    return { type: 'organization', organizationId: job.organization_id };
  }
  return { type: 'user', kiloUserId: job.kilo_user_id };
}

/**
 * Sources that produce records for a subject, split by whether their table exists.
 *
 * An organization export has no identity section — the warehouse holds no organization
 * record — so `kilocode_users` is dropped from it entirely rather than reported missing.
 * That is a property of the subject, not of the warehouse's load state, and conflating
 * the two would tell an org admin their identity data was unavailable when no such
 * section was ever going to exist. `enrichment_data` is dropped on the same basis: its
 * table carries no organization column at all, so there is no organization reading of it
 * to report as anything.
 *
 * Both are named in `USER_ONLY_SOURCES` rather than checked by name here, so a source
 * that has no organization form says so once, beside the query that lacks one.
 *
 * Everything else is classified by the probe. The warehouse loads table by table and the
 * export ships ahead of it, so a source whose table has not landed is expected.
 */
export function partitionSources(
  adapters: SourceAdapter[],
  subjectType: ExportJob['subject_type'],
  presentTables: Set<string>
): { available: SourceAdapter[]; unavailable: string[] } {
  const applicable = adapters.filter(
    adapter => !(subjectType === 'organization' && USER_ONLY_SOURCES.has(adapter.name))
  );
  const available: SourceAdapter[] = [];
  const unavailable: string[] = [];
  for (const adapter of applicable) {
    if (!adapter.warehouseTable || presentTables.has(adapter.warehouseTable)) {
      available.push(adapter);
    } else {
      unavailable.push(adapter.name);
    }
  }
  return { available, unavailable };
}

export function exportHeader(
  job: ExportJob,
  sources: { available: SourceAdapter[]; unavailable: string[] }
): string {
  return `${JSON.stringify({
    type: 'header',
    schemaVersion: EXPORT_FILE_SCHEMA_VERSION,
    exportId: job.id,
    requestedAt: strictIsoTimestamp(job.requested_at),
    generatedAt: new Date().toISOString(),
    // Names the subject explicitly rather than leaving a consumer to infer it from
    // which sections are present. An organization export and a personal one are
    // otherwise the same shape.
    subjectType: job.subject_type,
    organizationId: job.organization_id,
    includedSources: sources.available.map(adapter => adapter.name),
    // Named rather than silently absent, so "we hold nothing for you here" is
    // distinguishable from "this has not been exported yet". Empty on a complete run.
    unavailableSources: sources.unavailable,
    snapshotAt: strictIsoTimestamp(job.snapshot_at),
  })}\n`;
}

/**
 * The last line of every file, naming any source that failed while being read.
 *
 * A trailer rather than a header field, because the header is written before the first
 * source is read and cannot be amended once a part has been uploaded. A read failure is
 * only knowable afterwards, so the only honest place to record it is at the end.
 *
 * It is written unconditionally, empty list and all. That gives a consumer something the
 * file did not previously have: proof it is complete. A file that ends without a trailer
 * was truncated — the generator died, the deadline fired, R2 rejected a part — and until
 * now that was indistinguishable from a file that simply had no more to say.
 *
 * `failedSources` names the source and nothing else. The underlying error is logged, not
 * exported: a driver message can carry a table name, a column, or a fragment of a query,
 * and none of that belongs in a file handed to the person the export is about.
 */
export function exportTrailer(failedSources: string[]): string {
  return `${JSON.stringify({
    type: 'trailer',
    complete: failedSources.length === 0,
    failedSources,
  })}\n`;
}

export type StreamExportSourcesInput = {
  adapters: SourceAdapter[];
  initialAdapter: SourceAdapter;
  subject: ExportSubject;
  writer: ExportChunkWriter;
  encoder: TextEncoder;
  processingStartedAt: number;
  deadlineError?: () => TerminalExportError | undefined;
  now?: () => number;
  onActiveSource?: (source: string) => void;
  onSourceFailed?: (source: string, cause: unknown) => void;
};

export type StreamExportSourcesResult = {
  failedSources: string[];
  pageCount: number;
  recordCount: number;
  uncompressedBytes: number;
};

type SourceReadTarget = {
  adapter: SourceAdapter;
  cursor: ExportCursor | null;
};

type PageReadOutcome = { ok: true; page: SourcePage } | { ok: false; error: unknown };

type StartedPageResult = { page: SourcePage; pageBytes: number };

type StartedPageRead = {
  adapter: SourceAdapter;
  sourceName: string;
  pageNumber: number;
  outcome: Promise<PageReadOutcome>;
  process: () => Promise<StartedPageResult>;
};

/**
 * Read every selected source page into `writer`, keeping one page read in flight while
 * the previous page is serialized, compressed, and uploaded. The lookahead is bounded to
 * a single page and a single warehouse query, so it never contends for the warehouse's
 * one-connection pool or buffers more than one page.
 */
export async function streamExportSources(
  input: StreamExportSourcesInput
): Promise<StreamExportSourcesResult> {
  const { adapters, subject, writer, encoder } = input;
  const now = input.now ?? Date.now;
  const failedSources: string[] = [];
  let pageCount = 0;
  let recordCount = 0;
  let uncompressedBytes = 0;

  const deadlineTriggered = () => input.deadlineError?.();
  const sourceDeadlineExceeded = () => now() - input.processingStartedAt >= SOURCE_PROCESSING_MS;

  const beginPageRead = (
    adapter: SourceAdapter,
    cursor: ExportCursor | null,
    pageNumber: number
  ): StartedPageRead => {
    const readPage = adapter.readPage;
    if (!readPage) throw new Error('Export job has an invalid current source');
    const sourceName = adapter.name;
    const pageLimit = adapter.pageSize ?? PAGE_SIZE;
    // The read runs outside any page span: a lookahead read overlaps the previous
    // page's write, so a span opened here would overlap the previous page's span and
    // could outlive the export if the read hung after the loop exited. Every rejection
    // is folded into an outcome so an abandoned lookahead can never surface as an
    // unhandled rejection when a write fails or the deadline fires.
    const outcome = (async (): Promise<PageReadOutcome> => {
      try {
        return {
          ok: true,
          page: await readPage({ subject, cursor, limit: pageLimit }),
        };
      } catch (error) {
        return { ok: false, error };
      }
    })();

    return {
      adapter,
      sourceName,
      pageNumber,
      outcome,
      // The span covers only the page's own processing, so page spans never overlap
      // even though the read of the next page runs in parallel with this write. The
      // loop awaits the outcome before calling this, so there is no read wait inside
      // the span.
      process: () =>
        withSpan(
          'export_source_page',
          { 'export.source': sourceName, 'export.page.number': pageNumber },
          async (span): Promise<StartedPageResult> => {
            const read = await outcome;
            if (!read.ok) {
              if (deadlineTriggered()) throw deadlineTriggered();
              // A terminal error is a decision the adapter has already made about the
              // whole export — `kilocode_users` raises one when the subject is absent
              // from the snapshot, carrying the message the requester is meant to see.
              // Wrapping it would demote that to a skipped source and hand back a file
              // missing its identity section with nothing saying why.
              if (read.error instanceof TerminalExportError) throw read.error;
              span.setAttribute('export.page.failed', true);
              setSpanFields(span, safeError(read.error));
              throw new SourceReadError(sourceName, read.error);
            }
            // Only the read is wrapped: a failure there is one source's problem and the
            // export moves on without it. Everything below writes to the stream, and a
            // stream that cannot be written to is the export's problem, so those throw
            // bare and stay fatal. See `SourceReadError`.
            const result = read.page;
            const pageBytes = await writeExportRecords(result.records, writer, { encoder });
            // Records, not database rows: an adapter can fan one row out to several
            // records, so this deliberately differs from db.response.returned_rows on the
            // nested read span.
            span.setAttribute('export.page.records', result.records.length);
            span.setAttribute('export.page.uncompressed_bytes', pageBytes);
            span.setAttribute('export.page.has_more', result.nextCursor !== null);
            return { page: result, pageBytes };
          }
        ),
    };
  };

  let nextTarget: SourceReadTarget | null = { adapter: input.initialAdapter, cursor: null };
  let pending: StartedPageRead | undefined;

  while (nextTarget || pending) {
    const expired = deadlineTriggered();
    if (expired) throw expired;
    if (sourceDeadlineExceeded()) {
      throw deadlineTriggered() ?? exportDeadlineError();
    }
    if (!pending) {
      if (!nextTarget) break;
      pending = beginPageRead(nextTarget.adapter, nextTarget.cursor, pageCount + 1);
      nextTarget = null;
    }
    const current = pending;
    pending = undefined;
    input.onActiveSource?.(current.sourceName);
    const outcome = await current.outcome;
    if (outcome.ok) {
      let continuation: SourceReadTarget | null;
      if (outcome.page.nextCursor) {
        continuation = { adapter: current.adapter, cursor: outcome.page.nextCursor };
      } else {
        const nextAdapter = nextReadableAdapter(adapters, current.adapter);
        continuation =
          nextAdapter && nextAdapter.readPage ? { adapter: nextAdapter, cursor: null } : null;
      }
      if (continuation) {
        if (!deadlineTriggered() && !sourceDeadlineExceeded()) {
          pending = beginPageRead(
            continuation.adapter,
            continuation.cursor,
            current.pageNumber + 1
          );
        } else {
          nextTarget = continuation;
        }
      }
    }
    // One span per page rather than per source: the loop advances cursors and adapters
    // with continue/break, so a per-source span cannot wrap it without restructuring
    // the control flow. Group by export.source to get per-source totals.
    //
    // Every key below stays a leaf under the export.page object. Setting a scalar at
    // export.page alongside export.page.* silently loses the nested keys, because
    // dotted attribute names are expanded into nested objects on export and a scalar
    // cannot also be an object.
    const processed = await current.process().catch(error => {
      // A deadline is the export's, not a source's, and must not be absorbed here: the
      // loop would carry on past it, one source at a time, until the outer timer fired.
      if (deadlineTriggered()) throw deadlineTriggered();
      if (!(error instanceof SourceReadError)) throw error;
      failedSources.push(current.sourceName);
      // The error itself never reaches the file; it is recorded here instead.
      input.onSourceFailed?.(current.sourceName, error.cause);
      const afterFailed = nextReadableAdapter(adapters, current.adapter);
      nextTarget =
        afterFailed && afterFailed.readPage ? { adapter: afterFailed, cursor: null } : null;
      return null;
    });
    if (!processed) continue;

    pageCount += 1;
    recordCount += processed.page.records.length;
    uncompressedBytes += processed.pageBytes;
  }

  return { failedSources, pageCount, recordCount, uncompressedBytes };
}

export async function processGenerateMessage(
  env: ExportEnv,
  message: ExportQueueMessage
): Promise<void> {
  const state = createStateDb(env.PRIMARY_STATE_DB);
  const leaseToken = crypto.randomUUID();
  const job = await withSpan('export_claim', {}, async span => {
    const claimed = await state.claim(message.exportId, message.generation, leaseToken);
    span.setAttribute('export.claimed', claimed !== null);
    return claimed;
  });
  if (!job) {
    logExportEvent('info', 'export_generation_skipped', {
      exportId: message.exportId,
      generation: message.generation,
      reason: 'not_claimable',
    });
    return;
  }
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let uploadParts:
    | Promise<Array<{ partNumber: number; etag: string; sizeBytes: number }>>
    | undefined;
  let upload: R2MultipartUpload | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let deadlineError: TerminalExportError | undefined;
  let objectCompletionAttempted = false;
  let phase = 'claim';
  let activeSource = job.current_source;
  let warehouse: ReplicaDatabase | undefined;

  try {
    if (hasRetiredGeneratorState(job)) {
      throw new TerminalExportError(
        'retired_multipart_export',
        'This export was created by an older generator and must be requested again.',
        'Existing multipart export cannot be resumed by the one-shot generator'
      );
    }

    if (job.multipart_upload_id) {
      const multipartUploadId = job.multipart_upload_id;
      phase = 'orphan_cleanup';
      const recovered = await withSpan('export_orphan_cleanup', {}, async span => {
        const cleared = await recoverInterruptedMultipartUpload({
          upload: env.EXPORT_BUCKET.resumeMultipartUpload(
            userDataExportObjectKey(job.id),
            multipartUploadId
          ),
          clear: () =>
            state.clearClaimedMultipartUpload({
              exportId: job.id,
              generation: job.dispatch_generation,
              leaseToken,
              multipartUploadId,
            }),
        });
        span.setAttribute('export.lease_retained', cleared);
        return cleared;
      });
      if (!recovered) {
        logExportEvent('info', 'export_generation_skipped', {
          exportId: job.id,
          generation: job.dispatch_generation,
          reason: 'lost_lease_during_orphan_cleanup',
        });
        return;
      }
      job.multipart_upload_id = null;
      phase = 'claim';
    }

    // Resolved once, from persisted state, and reused for every page. Deriving it per
    // page would let a single mis-set field change scope midway through a file.
    const subject = exportSubject(job);
    warehouse = createReplicaDatabase(env.EXPORT_WAREHOUSE_DB, 'warehouse');
    const activeWarehouse = warehouse;
    const allAdapters = createExportSourceAdapters(env, activeWarehouse.query);

    // Before anything is written, because the header names what is missing and cannot
    // be amended once the first part has been uploaded. One query, not one per source.
    phase = 'source_probe';
    const sources = await withSpan('export_source_probe', {}, async span => {
      const present = await findPresentWarehouseTables(
        activeWarehouse.query,
        warehouseRequirements(allAdapters, job.subject_type)
      );
      const partitioned = partitionSources(allAdapters, job.subject_type, present);
      span.setAttribute('export.sources.available', partitioned.available.length);
      span.setAttribute('export.sources.unavailable', partitioned.unavailable.length);
      return partitioned;
    });
    if (sources.unavailable.length > 0) {
      // Expected while the warehouse is still loading, so info rather than warn — but
      // recorded, because it is also how a table silently disappearing would show up.
      logExportEvent('info', 'export_sources_unavailable', {
        exportId: job.id,
        generation: job.dispatch_generation,
        sources: sources.unavailable.join(','),
        sourceCount: sources.unavailable.length,
      });
    }
    const adapters = sources.available;
    if (adapters.length === 0) {
      throw new TerminalExportError(
        'export_no_sources_available',
        'Your data could not be exported right now. Please try again later.',
        'No export source tables are present in the warehouse'
      );
    }

    const adapter = resolveSourceAdapter(adapters);
    if (!adapter) {
      throw new Error('Export job has an invalid current source');
    }
    activeSource = adapter.name;

    const key = userDataExportObjectKey(job.id);
    phase = 'multipart';
    upload = await env.EXPORT_BUCKET.createMultipartUpload(key, {
      httpMetadata: {
        contentType: exportArtifact.contentType,
        contentDisposition: exportArtifact.contentDisposition,
      },
    });
    // Bound to a const so the closure below keeps the non-undefined narrowing, matching
    // how activeUpload is captured for the part uploader further down.
    const attachingUpload = upload;
    // R2's createMultipartUpload above is auto-instrumented; the state write that binds
    // the upload id to the job is not, and it is what decides whether this attempt owns
    // the export or has been fenced.
    const attachResult = await withSpan('export_multipart_attach', {}, async span => {
      const result = await attachNewMultipartUpload({
        upload: attachingUpload,
        exportId: job.id,
        generation: job.dispatch_generation,
        leaseToken,
        attach: input => state.attachMultipartUpload(input),
      });
      span.setAttribute('export.attach_result', result);
      return result;
    });
    if (attachResult !== 'attached') return;
    logExportEvent('info', 'export_generation_attempt_started', {
      exportId: job.id,
      generation: job.dispatch_generation,
      source: adapter.name,
      subjectType: job.subject_type,
      uploadMode: 'single_invocation_multipart',
    });
    const encoder = new TextEncoder();
    const compressor = new CompressionStream('gzip');
    const processingStartedAt = Date.now();
    const activeUpload = upload;
    uploadParts = uploadGzipStream({
      stream: compressor.readable,
      partBytes: PART_BYTES,
      uploadPart: (partNumber, value) => activeUpload.uploadPart(partNumber, value),
    });
    writer = compressor.writable.getWriter();
    // Same reason as activeUpload: the spans below are closures, where the non-undefined
    // narrowing on the outer `writer` and `uploadParts` bindings does not survive.
    const activeWriter = writer;
    const activeUploadParts = uploadParts;
    deadline = setTimeout(() => {
      deadlineError = exportDeadlineError();
      void writer?.abort(deadlineError).catch(() => undefined);
    }, MAX_PROCESSING_MS);
    let uncompressedSize = 0;
    const header = encoder.encode(exportHeader(job, sources));
    await writer.write(header);
    uncompressedSize += header.byteLength;
    // What could be read at all, which is what "everything failed" has to be measured
    // against. See the guard after the loop.
    const readableAdapters = adapters.filter(item => item.readPage);
    phase = 'source_read';
    const streamed = await streamExportSources({
      adapters,
      initialAdapter: adapter,
      subject,
      writer: activeWriter,
      encoder,
      processingStartedAt,
      deadlineError: () => deadlineError,
      onActiveSource: source => {
        activeSource = source;
      },
      onSourceFailed: (source, cause) => {
        logExportEvent('warn', 'export_source_failed', {
          exportId: job.id,
          generation: job.dispatch_generation,
          source,
          // The error itself never reaches the file; it is recorded here instead.
          ...safeError(cause),
        });
      },
    });
    uncompressedSize += streamed.uncompressedBytes;
    const { pageCount, recordCount, failedSources } = streamed;
    // Every source failing is not a partial export, it is a broken one. Completing here
    // would hand someone an empty file that claims to be their data, which is a worse
    // outcome than the failure the retry path exists for.
    //
    // Counted against the READABLE adapters rather than all of them. `readPage` is
    // optional on the type and every other advance here filters on it, so comparing
    // against the full list would let a single reader-less adapter make this condition
    // unreachable and turn a total failure into a silently empty file.
    if (failedSources.length > 0 && failedSources.length === readableAdapters.length) {
      throw new Error('Every export source failed to read');
    }
    const trailer = encoder.encode(exportTrailer(failedSources));
    await writer.write(trailer);
    uncompressedSize += trailer.byteLength;
    phase = 'compression_finalize';
    // Draining the compressor is where any part uploads still in flight are awaited, so
    // this span is the wait-on-R2 tail of the export rather than compression cost alone.
    const parts = await withSpan('export_compression_finalize', {}, async span => {
      await activeWriter.close();
      const uploaded = await activeUploadParts;
      span.setAttribute('export.parts', uploaded.length);
      return uploaded;
    });
    if (parts.length === 0) throw new Error('Compressed export produced no multipart data');
    if (deadlineError) throw deadlineError;
    if (deadline) {
      clearTimeout(deadline);
      deadline = undefined;
    }
    phase = 'object_finalize';
    objectCompletionAttempted = true;
    const object = await upload.complete(
      parts.map(part => ({ partNumber: part.partNumber, etag: part.etag }))
    );
    phase = 'state_update';
    const completion = await withSpan(
      'export_state_update',
      { 'export.rows': recordCount, 'export.size_bytes': object.size },
      async span => {
        const result = await persistCompletedExport({
          complete: () =>
            state.complete({
              exportId: job.id,
              leaseToken,
              rowCount: recordCount,
              objectKey: key,
              etag: object.etag,
              sizeBytes: object.size,
            }),
          completedObjectMatches: () =>
            state.completedObjectMatches({ exportId: job.id, objectKey: key, etag: object.etag }),
        });
        span.setAttribute('export.completion', result);
        return result;
      }
    );
    if (completion === 'fenced') {
      await handleFencedCompletion({
        exportId: job.id,
        generation: job.dispatch_generation,
        scheduleObjectDeletion: () =>
          state.scheduleTerminalObjectDeletion({ exportId: job.id, objectKey: key }),
      });
      return;
    }

    logExportEvent('info', 'export_completed', {
      exportId: job.id,
      generation: job.dispatch_generation,
      pageCount,
      rowCount: recordCount,
      uncompressedBytes: uncompressedSize,
      sizeBytes: object.size,
    });
  } catch (error) {
    const failure = deadlineError ?? error;
    await writer?.abort(failure).catch(() => undefined);
    await uploadParts?.catch(() => undefined);
    if (upload && !objectCompletionAttempted) {
      try {
        await abortMultipartUpload(upload);
        await state.clearClaimedMultipartUpload({
          exportId: job.id,
          generation: job.dispatch_generation,
          leaseToken,
          multipartUploadId: upload.uploadId,
        });
      } catch {
        // Preserve multipart_upload_id so reclaim or scheduled cleanup can retry the abort.
      }
    }
    const outcome = await handleGenerationFailure({
      error: failure,
      exportId: job.id,
      generation: job.dispatch_generation,
      leaseToken,
      phase,
      source: activeSource,
      markFailed: input => state.markLeasedExportFailed(input),
      releaseForRetry: (exportId, generation, token) =>
        state.releaseForRetry(exportId, generation, token),
    });
    if (outcome === 'retry') throw failure;
  } finally {
    if (deadline) clearTimeout(deadline);
    await closeReplicaDatabase({
      database: warehouse,
      exportId: job.id,
      generation: job.dispatch_generation,
    });
  }
}

export async function consumeExportBatch(
  batch: MessageBatch<unknown>,
  env: ExportEnv,
  processMessage: (
    env: ExportEnv,
    message: ExportQueueMessage
  ) => Promise<void> = processGenerateMessage
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = ExportQueueMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      logExportEvent('warn', 'export_queue_message_invalid', {
        validationIssueCount: parsed.error.issues.length,
      });
      message.ack();
      continue;
    }
    try {
      // Wrapped here rather than inside processGenerateMessage so the span covers the
      // whole attempt, including the retry decision below, and so every span the
      // generator opens inherits the export id and attempt number as ancestors.
      await withSpan(
        'export_generate',
        {
          'export.id': parsed.data.exportId,
          'export.generation': parsed.data.generation,
          'export.attempt': message.attempts,
        },
        () => processMessage(env, parsed.data)
      );
      message.ack();
    } catch (error) {
      logExportEvent('warn', 'export_queue_retry_requested', {
        exportId: parsed.data.exportId,
        generation: parsed.data.generation,
        attempt: message.attempts,
        ...safeError(error),
      });
      message.retry({ delaySeconds: 60 });
    }
  }
}

export async function consumeDeadLetterBatch(
  batch: { messages: ReadonlyArray<Pick<Message<unknown>, 'body' | 'ack'>> },
  env: ExportEnv,
  state: Pick<ReturnType<typeof createStateDb>, 'markFailed'> = createStateDb(env.PRIMARY_STATE_DB)
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = ExportQueueMessageSchema.safeParse(message.body);
    if (parsed.success) {
      await state.markFailed(parsed.data.exportId, parsed.data.generation);
      logExportEvent('error', 'export_message_dead_lettered', {
        exportId: parsed.data.exportId,
        generation: parsed.data.generation,
      });
    } else {
      logExportEvent('error', 'export_dead_letter_message_invalid', {
        validationIssueCount: parsed.error.issues.length,
      });
    }
    message.ack();
  }
}

/**
 * The cron runs every five minutes and its four stages are sequential, so without spans
 * per stage a slow sweep is indistinguishable from a slow lease expiry query.
 */
export async function reconcile(env: ExportEnv, ctx?: SecretsExecutionContext): Promise<void> {
  const state = createStateDb(env.PRIMARY_STATE_DB);
  await withSpan('reconcile_leases', {}, () => state.reconcile());
  await withSpan('reconcile_object_deletions', {}, () =>
    deletePendingObjects(env.EXPORT_BUCKET, state)
  );
  await withSpan('reconcile_scheduled_work', {}, () => processScheduledExportWork(env, state));
  await withSpan('reconcile_notifications', {}, () => dispatchReadyNotifications(env, state, ctx));
}

const MULTIPART_ABORT_CONCURRENCY = 8;
const NOTIFICATION_DISPATCH_CONCURRENCY = 8;

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];
      if (item === undefined) break;
      await worker(item);
    }
  });
  await Promise.all(workers);
}

export async function processScheduledExportWork(
  env: {
    EXPORT_BUCKET: Pick<R2Bucket, 'delete' | 'resumeMultipartUpload'>;
    EXPORT_QUEUE: Pick<Queue<ExportQueueMessage>, 'sendBatch'>;
  },
  state: Pick<
    ReturnType<typeof createStateDb>,
    | 'expiredObjects'
    | 'markExportsExpired'
    | 'failedMultipartUploads'
    | 'clearMultipartUploads'
    | 'claimPendingOutbox'
    | 'completeOutboxClaims'
    | 'releaseOutboxClaims'
  >
): Promise<void> {
  const expired = await state.expiredObjects();
  if (expired.length > 0) {
    let stage = 'r2_delete';
    try {
      await env.EXPORT_BUCKET.delete(expired.map(item => item.r2_object_key));
      stage = 'state_update';
      await state.markExportsExpired(expired.map(item => item.id));
      for (const item of expired) {
        logExportEvent('info', 'export_expired_object_deleted', { exportId: item.id });
      }
    } catch (error) {
      for (const item of expired) {
        logExportEvent('warn', 'export_expiry_cleanup_failed', {
          exportId: item.id,
          stage,
          ...safeError(error),
        });
      }
    }
  }
  const uploads = await state.failedMultipartUploads();
  if (uploads.length > 0) {
    const abortedIds = new Set<string>();
    await runWithConcurrency(uploads, MULTIPART_ABORT_CONCURRENCY, async item => {
      try {
        const objectPath = userDataExportObjectKey(item.id);
        await abortMultipartUpload(
          env.EXPORT_BUCKET.resumeMultipartUpload(objectPath, item.multipart_upload_id)
        );
        abortedIds.add(item.id);
      } catch (error) {
        logExportEvent('warn', 'failed_export_multipart_cleanup_failed', {
          exportId: item.id,
          stage: 'multipart_abort',
          ...safeError(error),
        });
      }
    });
    const clearedIds = uploads.filter(item => abortedIds.has(item.id)).map(item => item.id);
    if (clearedIds.length > 0) {
      try {
        await state.clearMultipartUploads(clearedIds);
        for (const exportId of clearedIds) {
          logExportEvent('info', 'failed_export_multipart_deleted', { exportId });
        }
      } catch (error) {
        for (const exportId of clearedIds) {
          logExportEvent('warn', 'failed_export_multipart_cleanup_failed', {
            exportId,
            stage: 'state_update',
            ...safeError(error),
          });
        }
      }
    }
  }
  const claimed = await state.claimPendingOutbox();
  if (claimed.length === 0) return;
  const messages: ExportQueueMessage[] = claimed.map(item => ({
    version: EXPORT_SCHEMA_VERSION,
    operation: EXPORT_MESSAGE_OPERATION,
    exportId: item.export_id,
    generation: item.generation,
  }));

  const releaseClaims = async (items: PendingOutboxClaim[]): Promise<void> => {
    try {
      await state.releaseOutboxClaims(items.map(item => ({ id: item.id, version: item.version })));
    } catch (error) {
      for (const item of items) {
        logExportEvent('warn', 'export_outbox_dispatch_failed', {
          exportId: item.export_id,
          generation: item.generation,
          stage: 'release',
          ...safeError(error),
        });
      }
    }
  };
  const completeClaims = async (items: PendingOutboxClaim[]): Promise<boolean> => {
    try {
      await state.completeOutboxClaims(items.map(item => ({ id: item.id, version: item.version })));
      return true;
    } catch (error) {
      for (const item of items) {
        logExportEvent('warn', 'export_outbox_dispatch_failed', {
          exportId: item.export_id,
          generation: item.generation,
          stage: 'complete',
          ...safeError(error),
        });
      }
      return false;
    }
  };

  try {
    for (let index = 0; index < messages.length; index += 100) {
      await env.EXPORT_QUEUE.sendBatch(messages.slice(index, index + 100).map(body => ({ body })));
    }
  } catch (error) {
    await releaseClaims(claimed);
    for (const item of claimed) {
      logExportEvent('warn', 'export_outbox_dispatch_failed', {
        exportId: item.export_id,
        generation: item.generation,
        ...safeError(error),
      });
    }
    return;
  }
  if (!(await completeClaims(claimed))) return;
  for (const item of claimed) {
    logExportEvent('info', 'export_outbox_dispatched', {
      exportId: item.export_id,
      generation: item.generation,
    });
  }
}

export async function deletePendingObjects(
  bucket: Pick<R2Bucket, 'delete' | 'resumeMultipartUpload'>,
  state: Pick<
    ReturnType<typeof createStateDb>,
    'pendingObjectDeletions' | 'completeObjectDeletions' | 'recordObjectDeletionFailures'
  >
): Promise<void> {
  const items = await state.pendingObjectDeletions();
  if (items.length === 0) return;

  const failedAbortKeys = new Set<string>();
  const abortable = items.filter(
    (item): item is (typeof items)[number] & { multipart_upload_id: string } =>
      item.multipart_upload_id !== null
  );
  await runWithConcurrency(abortable, MULTIPART_ABORT_CONCURRENCY, async item => {
    try {
      await abortMultipartUpload(
        bucket.resumeMultipartUpload(item.object_key, item.multipart_upload_id)
      );
    } catch (error) {
      failedAbortKeys.add(item.object_key);
      logExportEvent('warn', 'account_export_object_cleanup_failed', {
        exportId: exportIdFromUserDataExportObjectKey(item.object_key),
        stage: 'multipart_abort',
        ...safeError(error),
      });
    }
  });
  if (failedAbortKeys.size > 0) {
    await state.recordObjectDeletionFailures([...failedAbortKeys]);
  }

  const ready = items.filter(item => !failedAbortKeys.has(item.object_key));
  if (ready.length === 0) return;
  const keys = ready.map(item => item.object_key);
  try {
    await bucket.delete(keys);
  } catch (error) {
    await state.recordObjectDeletionFailures(keys);
    for (const item of ready) {
      logExportEvent('warn', 'account_export_object_cleanup_failed', {
        exportId: exportIdFromUserDataExportObjectKey(item.object_key),
        stage: 'r2_delete',
        ...safeError(error),
      });
    }
    return;
  }

  try {
    await state.completeObjectDeletions(keys);
  } catch (error) {
    await state.recordObjectDeletionFailures(keys);
    for (const item of ready) {
      logExportEvent('warn', 'account_export_object_cleanup_failed', {
        exportId: exportIdFromUserDataExportObjectKey(item.object_key),
        stage: 'state_update',
        ...safeError(error),
      });
    }
    return;
  }
  for (const item of ready) {
    logExportEvent('info', 'account_export_object_deleted', {
      exportId: exportIdFromUserDataExportObjectKey(item.object_key),
    });
  }
}

/**
 * Extract only the host of a redirect target for diagnostics. Never returns the
 * path or query (which could carry tokens), and never causes the redirect to be
 * followed.
 */
export function redirectTargetHost(response: Response, requestUrl: URL): string {
  const location = response.headers.get('location');
  if (!location) return 'unknown';
  try {
    return new URL(location, requestUrl).host;
  } catch {
    return 'unparseable';
  }
}

export async function dispatchReadyNotifications(
  env: Pick<ExportEnv, 'USER_DATA_EXPORT_WEB_URL'> & UserDataExportSecretsEnv & WebInternalAuthEnv,
  state: Pick<StateDb, 'pendingNotifications'>,
  ctx?: SecretsExecutionContext
): Promise<void> {
  if (!env.USER_DATA_EXPORT_WEB_URL) return;
  if (!isAllowedWebCallbackUrl(env.USER_DATA_EXPORT_WEB_URL)) {
    logExportEvent('warn', 'export_notification_callback_url_invalid');
    return;
  }
  const baseUrl = new URL(env.USER_DATA_EXPORT_WEB_URL);
  const callbackUrl = new URL('/api/internal/user-data-exports/ready', baseUrl);
  const pending = await state.pendingNotifications();
  // Nothing to send is the common cron run, and it must not fail on a secret read.
  if (pending.length === 0) return;
  const production = env.WORKER_ENV === 'production';
  const authEnv = webInternalSender(env, production);
  // Only non-production legacy sends read the shared key, once per sweep.
  let sharedKey: Promise<string> | undefined;
  const legacy = {
    header: 'x-internal-api-key',
    secret: production
      ? async () => undefined
      : () => (sharedKey ??= readUserDataExportSecret(env, 'INTERNAL_API_SECRET', ctx)),
  };
  let stopDispatch = false;
  await runWithConcurrency(pending, NOTIFICATION_DISPATCH_CONCURRENCY, async item => {
    if (stopDispatch) return;
    // Per item: a held STS token is a memory read, and a long sweep presents a fresh one.
    let credential: Awaited<ReturnType<typeof webInternalCredential>>;
    try {
      credential = await webInternalCredential(
        authEnv,
        STS_WEB_USER_DATA_EXPORT_READY,
        legacy,
        callbackUrl.href,
        { brokerProof: () => userDataExportBrokerProof(env) }
      );
    } catch (error) {
      // An unreadable shared key is a credential problem, not a failed sweep: report it the way the
      // unavailable path does and leave every item for the next run.
      stopDispatch = true;
      logExportEvent('warn', 'export_notification_callback_failed', {
        exportId: item.id,
        reason: 'credential_unavailable',
        ...safeError(error),
      });
      return;
    }
    if (credential.kind === 'unavailable') {
      logExportEvent('warn', 'export_notification_callback_failed', {
        exportId: item.id,
        reason: 'credential_unavailable',
      });
      if (production) return;
      stopDispatch = true;
      return;
    }
    try {
      // redirect: 'manual' is fail-closed — we never follow a redirect and therefore
      // never re-send the credential to the redirect target. We still capture the
      // redirect's target host (no path/query, so no secrets) to diagnose an
      // unexpected 3xx on the api.kilo.ai callback path.
      const response = await fetch(callbackUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          [credential.header]: credential.value,
        },
        body: JSON.stringify({ exportId: item.id }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status >= 300 && response.status < 400) {
        logExportEvent('warn', 'export_notification_callback_failed', {
          exportId: item.id,
          reason: 'redirect',
          status: response.status,
          redirectHost: redirectTargetHost(response, callbackUrl),
        });
        return;
      }
      logExportEvent(response.ok ? 'info' : 'warn', 'export_notification_callback_completed', {
        exportId: item.id,
        status: response.status,
      });
    } catch (error) {
      // The database-backed email lease remains authoritative for later sweeps.
      // reason distinguishes a disallowed redirect / timeout / dropped connection,
      // which safeError alone flattens into an opaque TypeError.
      logExportEvent('warn', 'export_notification_callback_failed', {
        exportId: item.id,
        reason: classifyFetchFailure(error),
        ...safeError(error),
      });
    }
  });
}
