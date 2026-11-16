import { LogUploadReadError, readLogUploadBody } from '../log-upload-policy.js';
import type { Hono, Context } from 'hono';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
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
import { CONTROL_LOG_STORE_FAILED, reportStorageFailure } from './storage-failure.js';
import { authorizeTransfer, declaredLength, mediaType } from './sandbox-transfer-http.js';

async function requireActiveAllocation(
  c: Context<HonoContext>,
  identity: ControlLogIdentity
): Promise<Response | undefined> {
  try {
    const deadlineAt = Date.now() + 5_000;
    const allowed = await withCallScope({ deadlineAt }, () =>
      c.env.SANDBOX_CONTROL.getByName(identity.sandboxId, {
        retry: stubRetryForDeadline(deadlineAt),
      }).isLogUploadAuthorized(identity)
    );
    if (!allowed) return c.text('Log allocation inactive', 403);
  } catch {
    return c.text('Log authorization unavailable', 503);
  }
}

async function reserveUpload(
  c: Context<HonoContext>,
  identity: ControlLogIdentity,
  bytes: number
): Promise<Response | undefined> {
  try {
    const deadlineAt = Date.now() + 5_000;
    const allowed = await withCallScope({ deadlineAt }, () =>
      c.env.SANDBOX_CONTROL.getByName(identity.sandboxId, {
        retry: stubRetryForDeadline(deadlineAt),
      }).reserveLogUpload(identity, bytes)
    );
    if (!allowed) return c.text('Log upload budget exhausted or allocation inactive', 429);
  } catch {
    return c.text('Log quota unavailable', 503);
  }
}

/** A valid transfer grant uploads logs only while its allocation is active. */
async function authorizeLogUpload(c: Context<HonoContext>) {
  const authorized = await authorizeTransfer(c, 'logs', { allowLegacyControlLogGrant: true });
  if (authorized instanceof Response) return authorized;
  return (await requireActiveAllocation(c, authorized.identity)) ?? authorized;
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
    const authorized = await authorizeLogUpload(c);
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
    const maxBytes = length ?? CONTROL_LOG_MAX_ARCHIVE_BYTES;
    const quota = await reserveUpload(c, authorized.identity, Math.max(1, maxBytes));
    if (quota) return quota;
    let body: Uint8Array;
    try {
      body = await readLogUploadBody(c.req.raw, maxBytes);
    } catch (error) {
      return error instanceof LogUploadReadError
        ? c.text(error.message, error.status)
        : c.text('Invalid request body', 400);
    }
    if (body.byteLength === 0) return c.text('Missing request body', 400);
    const denied = await requireActiveAllocation(c, authorized.identity);
    if (denied) return denied;
    const putStartedAt = Date.now();
    try {
      await c.env.R2_BUCKET.put(
        `${archivePrefix(authorized.identity)}${CONTROL_LOG_ARCHIVE_NAME}`,
        body,
        { httpMetadata: { contentType: 'application/gzip' } }
      );
    } catch (error) {
      reportStorageFailure(CONTROL_LOG_STORE_FAILED, 'control-log-upload', 'archive', error, {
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
    const authorized = await authorizeLogUpload(c);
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

    const maxBytes = length ?? CONTROL_LOG_MAX_BATCH_BYTES;
    const quota = await reserveUpload(c, authorized.identity, Math.max(1, maxBytes));
    if (quota) return quota;
    let parsed: unknown;
    let bodyBytes = 0;
    try {
      const bytes = await readLogUploadBody(c.req.raw, maxBytes);
      bodyBytes = bytes.byteLength;
      parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
      );
    } catch (error) {
      if (error instanceof LogUploadReadError) return c.text(error.message, error.status);
      return c.text('Invalid log batch', 400);
    }
    const batch = controlLogBatchSchema.safeParse(parsed);
    if (!batch.success) return c.text('Invalid log batch', 400);
    const denied = await requireActiveAllocation(c, authorized.identity);
    if (denied) return denied;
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
      reportStorageFailure(CONTROL_LOG_STORE_FAILED, 'control-log-upload', 'batch', error, {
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
