import type { Hono } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { logger } from '../logger.js';
import {
  CONTROL_LOG_ARCHIVE_NAME,
  CONTROL_LOG_MAX_ARCHIVE_BYTES,
  CONTROL_LOG_MAX_BATCH_BYTES,
  controlLogBatchSchema,
  controlLogWrapperIdSchema,
  isAgentBoardStartupDiagnostic,
  isUnreapedOwnedProcessDiagnostic,
  OWNED_PROCESS_CLEANUP_UNREAPED,
  type ControlLogBatch,
  type ControlLogIdentity,
} from '../shared/control-diagnostics.js';
import {
  authorizeTransfer,
  declaredLength,
  mediaType,
  readBoundedBytes,
} from './sandbox-transfer-http.js';

/**
 * Stable Axiom event for a control-log write that did not reach R2. The wrapper
 * retries archives and batches, so one occurrence is not data loss; the fields
 * separate a slow request body from a slow or failing R2 write.
 */
export const CONTROL_LOG_STORE_FAILED = 'cloud_agent_control_log_store_failed';

type ControlLogKind = 'archive' | 'batch';

type StorageFailureFields = {
  bytes: number;
  elapsedMs: number;
  putMs: number;
  clientAborted: boolean;
};

/**
 * The Workers R2 binding reports a numeric R2 error code as a parenthesised
 * suffix on the message (for example `put: ... (10001)`) and does not set
 * `code`. Argument-validation errors carry no code. Return a fixed
 * classification and never copy the message, which can contain object keys.
 */
function describeStorageError(error: unknown): { reason: string; errorCode?: number } {
  if (!(error instanceof Error)) return { reason: 'unclassified' };
  const code = /\((\d{3,6})\)$/.exec(error.message.trimEnd())?.[1];
  if (code === undefined) return { reason: 'unclassified' };
  return { reason: `r2_${code}`, errorCode: Number(code) };
}

function reportStorageFailure(
  kind: ControlLogKind,
  error: unknown,
  fields: StorageFailureFields
): void {
  logger
    .withTags({ path: 'control-log-upload' })
    .withFields({
      kind,
      ...fields,
      ...describeStorageError(error),
    })
    .error(CONTROL_LOG_STORE_FAILED);
}

function reportUnreapedOwnedProcessCleanup(
  identity: ControlLogIdentity,
  batch: ControlLogBatch
): void {
  for (const record of batch.records) {
    if (record.event !== 'session.task' || !isUnreapedOwnedProcessDiagnostic(record)) continue;
    logger
      .withFields({
        logTag: 'owned_process_unreaped',
        sessionId: record.fields.sessionId,
        sandboxId: identity.sandboxId,
      })
      .error(OWNED_PROCESS_CLEANUP_UNREAPED);
  }
}

function reportTerminalFailures(batch: ControlLogBatch): void {
  for (const record of batch.records) {
    if (record.event !== 'control.terminal') continue;
    const { terminalFailureCode, statusCode } = record.fields;
    logger
      .withTags({ path: 'control-log-upload' })
      .withFields({
        code: terminalFailureCode,
        ...(statusCode === undefined ? {} : { statusCode }),
      })
      .warn('cloud_agent_terminal_wrapper_failure');
  }
}

function archivePrefix(identity: ControlLogIdentity): string {
  return `logs/control/${[identity.sandboxId, identity.allocationId, identity.wrapperInstanceId]
    .map(encodeURIComponent)
    .join('/')}/`;
}

function reportAgentBoardStartup(identity: ControlLogIdentity, batch: ControlLogBatch): void {
  for (const record of batch.records) {
    if (record.event !== 'control.request' || !isAgentBoardStartupDiagnostic(record)) continue;
    const { boardRead, elapsedMs, sessionId } = record.fields;
    const log = logger.withFields({
      logTag: 'agent_board_startup',
      boardRead,
      elapsedMs,
      sessionId,
      sandboxId: identity.sandboxId,
    });
    const level = boardRead === 'startup_retry' || boardRead === 'recovered' ? 'info' : 'warn';
    log[level]('Agent board startup read');
  }
}

function registerAt(app: Hono<HonoContext>, base: string, identityPath: string): void {
  app.put(`${base}${identityPath}/${CONTROL_LOG_ARCHIVE_NAME}`, async c => {
    const startedAt = Date.now();
    const authorized = await authorizeTransfer(c, 'logs', { allowLegacyControlLogGrant: true });
    if (authorized instanceof Response) return authorized;
    if (mediaType(c.req.header('Content-Type')) !== 'application/gzip') {
      return c.text('Expected application/gzip', 415);
    }
    const encoding = c.req.header('Content-Encoding');
    if (encoding && encoding !== 'identity') return c.text('Unsupported encoding', 415);
    const length = declaredLength(c.req.header('Content-Length'));
    if (length === 'invalid') return c.text('Invalid length', 400);
    if (length !== undefined && length > CONTROL_LOG_MAX_ARCHIVE_BYTES) {
      return c.text('Body too large', 413);
    }
    const body = await readBoundedBytes(c.req.raw, CONTROL_LOG_MAX_ARCHIVE_BYTES);
    if (body === undefined) return c.text('Body too large', 413);
    if (body.byteLength === 0) return c.text('Missing request body', 400);
    const putStartedAt = Date.now();
    try {
      await c.env.R2_BUCKET.put(
        `${archivePrefix(authorized.identity)}${CONTROL_LOG_ARCHIVE_NAME}`,
        body,
        { httpMetadata: { contentType: 'application/gzip' } }
      );
    } catch (error) {
      reportStorageFailure('archive', error, {
        bytes: body.byteLength,
        elapsedMs: Date.now() - startedAt,
        putMs: Date.now() - putStartedAt,
        clientAborted: c.req.raw.signal.aborted,
      });
      return c.text('Log storage unavailable', 503);
    }
    return c.body(null, 204);
  });

  app.put(`${base}${identityPath}/:batchId`, async c => {
    const startedAt = Date.now();
    const authorized = await authorizeTransfer(c, 'logs', { allowLegacyControlLogGrant: true });
    if (authorized instanceof Response) return authorized;
    const batchId = controlLogWrapperIdSchema.safeParse(c.req.param('batchId'));
    if (!batchId.success) return c.text('Invalid log identity', 400);

    if (mediaType(c.req.header('Content-Type')) !== 'application/json') {
      return c.text('Expected application/json', 415);
    }
    const encoding = c.req.header('Content-Encoding');
    if (encoding && encoding !== 'identity') return c.text('Unsupported encoding', 415);
    const length = declaredLength(c.req.header('Content-Length'));
    if (length === 'invalid') return c.text('Invalid length', 400);
    if (length !== undefined && length > CONTROL_LOG_MAX_BATCH_BYTES) {
      return c.text('Body too large', 413);
    }

    let parsed: unknown;
    let bodyBytes = 0;
    try {
      const bytes = await readBoundedBytes(c.req.raw, CONTROL_LOG_MAX_BATCH_BYTES);
      if (bytes === undefined) return c.text('Body too large', 413);
      bodyBytes = bytes.byteLength;
      parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
      );
    } catch {
      return c.text('Invalid log batch', 400);
    }
    const batch = controlLogBatchSchema.safeParse(parsed);
    if (!batch.success) return c.text('Invalid log batch', 400);
    let stored: unknown;
    const putStartedAt = Date.now();
    try {
      stored = await c.env.R2_BUCKET.put(
        `${archivePrefix(authorized.identity)}${batchId.data}.json`,
        JSON.stringify(batch.data),
        {
          onlyIf: { etagDoesNotMatch: '*' },
          httpMetadata: { contentType: 'application/json' },
          customMetadata: { sequence: String(batch.data.sequence) },
        }
      );
    } catch (error) {
      reportStorageFailure('batch', error, {
        bytes: bodyBytes,
        elapsedMs: Date.now() - startedAt,
        putMs: Date.now() - putStartedAt,
        clientAborted: c.req.raw.signal.aborted,
      });
      return c.text('Log storage unavailable', 503);
    }
    if (stored) {
      reportUnreapedOwnedProcessCleanup(authorized.identity, batch.data);
      reportAgentBoardStartup(authorized.identity, batch.data);
      reportTerminalFailures(batch.data);
    }
    return c.body(null, 204);
  });
}

export function registerControlLogRoutes(app: Hono<HonoContext>): void {
  registerAt(app, '/sandbox-logs', '/:sandboxId/:allocationId/:wrapperInstanceId');
  registerAt(app, '/sandbox-transfer', '/:sandboxId/:allocationId/:wrapperInstanceId/logs');
}
