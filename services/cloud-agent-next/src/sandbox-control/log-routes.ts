import type { Context, Hono } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { logger } from '../logger.js';
import {
  CONTROL_LOG_ARCHIVE_NAME,
  CONTROL_LOG_MAX_ARCHIVE_BYTES,
  CONTROL_LOG_MAX_BATCH_BYTES,
  controlLogBatchSchema,
  controlLogWrapperIdSchema,
  isAgentBoardStartupDiagnostic,
  isQuietDrainInventoryDiagnostic,
  isUnreapedOwnedProcessDiagnostic,
  OWNED_PROCESS_CLEANUP_UNREAPED,
  type ControlLogBatch,
  type ControlLogIdentity,
} from '../shared/control-diagnostics.js';
import {
  authorizeTransfer,
  declaredLength,
  mediaType,
  readBoundedBytesResult,
  type BoundedBodyReadResult,
} from './sandbox-transfer-http.js';
import { CONTROL_LOG_STORE_FAILED, reportStorageFailure } from './storage-failure.js';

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

/**
 * A preparation failure with its closed step and failure subtype, projected to
 * the Axiom log push. The free-text error stays in the archived file log.
 */
function reportPrepareFailures(identity: ControlLogIdentity, batch: ControlLogBatch): void {
  for (const record of batch.records) {
    if (record.event !== 'wrapper.lifecycle' || record.fields.phase !== 'prepare_failed') continue;
    const { preparationStep, subtype } = record.fields;
    logger
      .withFields({
        logTag: 'wrapper_prepare_failed',
        sandboxId: identity.sandboxId,
        ...(preparationStep === undefined ? {} : { preparationStep }),
        ...(subtype === undefined ? {} : { subtype }),
      })
      .warn('Wrapper preparation failed');
  }
}

/**
 * One Axiom record per bounded startup catalog recovery attempt, with the
 * settled failure subtype and outcome. Cancellation is its own outcome, not a
 * restart failure or a catalog failure.
 */
function reportCatalogRecoveries(identity: ControlLogIdentity, batch: ControlLogBatch): void {
  for (const record of batch.records) {
    if (record.event !== 'wrapper.lifecycle' || record.fields.phase !== 'catalog_recovery')
      continue;
    const {
      catalogRecoveryOutcome,
      catalogFailureKind,
      catalogFailureStatus,
      sessionId,
      kiloSessionId,
    } = record.fields;
    if (catalogRecoveryOutcome === undefined) continue;
    const level =
      catalogRecoveryOutcome === 'recovered' || catalogRecoveryOutcome === 'cancelled'
        ? 'info'
        : 'warn';
    const log = logger.withFields({
      logTag: 'kilo_catalog_recovery',
      catalogRecoveryOutcome,
      ...(catalogFailureKind === undefined ? {} : { catalogFailureKind }),
      ...(catalogFailureStatus === undefined ? {} : { catalogFailureStatus }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(kiloSessionId === undefined ? {} : { kiloSessionId }),
      sandboxId: identity.sandboxId,
    });
    log[level]('Kilo catalog recovery outcome');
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

/**
 * One bounded background inventory per expired quiet drain, projected to the
 * Axiom log push so a monitor can count the failure by background kind.
 */
function reportQuietDrainInventory(identity: ControlLogIdentity, batch: ControlLogBatch): void {
  for (const record of batch.records) {
    if (record.event !== 'session.execution' || !isQuietDrainInventoryDiagnostic(record)) continue;
    const {
      attemptId,
      atLimit,
      errorKind,
      kiloSessionId,
      messageId,
      observation,
      runningJobs,
      sessionId,
      sessionsInTree,
      shellJobs,
      status,
      subagentJobs,
      waits,
    } = record.fields;
    logger
      .withFields({
        logTag: 'quiet_drain_inventory',
        sessionId,
        kiloSessionId,
        messageId,
        status,
        ...(attemptId === undefined ? {} : { attemptId }),
        ...(errorKind === undefined ? {} : { errorKind }),
        ...(observation === undefined ? {} : { observation }),
        ...(runningJobs === undefined ? {} : { runningJobs }),
        ...(shellJobs === undefined ? {} : { shellJobs }),
        ...(subagentJobs === undefined ? {} : { subagentJobs }),
        ...(sessionsInTree === undefined ? {} : { sessionsInTree }),
        ...(waits === undefined ? {} : { waits }),
        ...(atLimit === undefined ? {} : { atLimit }),
        sandboxId: identity.sandboxId,
      })
      .warn('Quiet drain background inventory');
  }
}

/**
 * Authorizes one upload and charges it to the sandbox's rate limit. The sandbox chooses its batch
 * ids, so without the limit it could store any number of objects. The wrapper keeps a refused
 * batch and sends it again.
 */
async function admitUpload(
  c: Context<HonoContext>
): Promise<{ identity: ControlLogIdentity } | Response> {
  const authorized = await authorizeTransfer(c, 'logs', { allowLegacyControlLogGrant: true });
  if (authorized instanceof Response) return authorized;
  const limiter = c.env.CONTROL_LOG_LIMITER;
  if (limiter && !(await limiter.limit({ key: authorized.identity.sandboxId })).success) {
    return c.text('Too many log uploads', 429, { 'Retry-After': '60' });
  }
  return authorized;
}

function bodyReadFailureResponse(
  c: Context<HonoContext>,
  failure: Extract<BoundedBodyReadResult, { ok: false }>
): Response {
  if (failure.reason === 'too_large') return c.text('Body too large', 413);
  if (failure.reason === 'timeout') return c.text('Request body timeout', 408);
  return c.text(failure.reason === 'aborted' ? 'Request aborted' : 'Invalid request body', 400);
}

function registerAt(app: Hono<HonoContext>, base: string, identityPath: string): void {
  app.put(`${base}${identityPath}/${CONTROL_LOG_ARCHIVE_NAME}`, async c => {
    const startedAt = Date.now();
    const authorized = await admitUpload(c);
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
    const read = await readBoundedBytesResult(c.req.raw, CONTROL_LOG_MAX_ARCHIVE_BYTES);
    if (!read.ok) return bodyReadFailureResponse(c, read);
    const body = read.bytes;
    if (body.byteLength === 0) return c.text('Missing request body', 400);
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
    const authorized = await admitUpload(c);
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

    const read = await readBoundedBytesResult(c.req.raw, CONTROL_LOG_MAX_BATCH_BYTES);
    if (!read.ok) return bodyReadFailureResponse(c, read);
    const bodyBytes = read.bytes.byteLength;
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes)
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
      reportQuietDrainInventory(authorized.identity, batch.data);
      reportTerminalFailures(batch.data);
      reportPrepareFailures(authorized.identity, batch.data);
      reportCatalogRecoveries(authorized.identity, batch.data);
    }
    return c.body(null, 204);
  });
}

export function registerControlLogRoutes(app: Hono<HonoContext>): void {
  registerAt(app, '/sandbox-logs', '/:sandboxId/:allocationId/:wrapperInstanceId');
  registerAt(app, '/sandbox-transfer', '/:sandboxId/:allocationId/:wrapperInstanceId/logs');
}
