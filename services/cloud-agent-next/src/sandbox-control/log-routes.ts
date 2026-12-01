import { LogUploadReadError, readLogUploadBody } from '../log-upload-policy.js';
import type { Hono, Context } from 'hono';
import { DEFAULT_DO_RETRY_CONFIG } from '@kilocode/worker-utils';
import type { LogUploadKind } from '../control-plane/sandbox/sandbox-do.js';
import type { HonoContext } from '../hono-context.js';
import { logger } from '../logger.js';
import {
  CONTROL_FINAL_LOG_ARCHIVE_NAME,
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
import { authorizeTransfer, declaredLength, mediaType } from './sandbox-transfer-http.js';
import { getSandboxControlStub } from './stub.js';
import { withDORetry } from '../utils/do-retry.js';

/**
 * Why an upload left this route without being stored. The reason names the
 * decision, never a header, a body or a credential.
 */
type ControlLogUploadRejectionReason =
  | 'grant'
  | 'identity_invalid'
  | 'content_type'
  | 'content_encoding'
  | 'content_length'
  | 'body_too_large'
  | 'body_timeout'
  | 'body_invalid'
  | 'missing_body'
  | 'log_identity'
  | 'admission_unavailable'
  | 'quota_unavailable'
  | 'reservation_unknown'
  | 'storage_unavailable';

type ControlLogUploadRejectionStatus = 400 | 403 | 408 | 413 | 415 | 429 | 503;

/**
 * The route owner logs the rejections it decides. A denial the Sandbox DO
 * decided (inactive allocation, exhausted rate) is logged there and returned
 * here without a second line.
 */
function logRejection(status: number, reason: ControlLogUploadRejectionReason): void {
  logger
    .withFields({ logTag: 'control_log_upload', status, reason })
    .warn('Control log upload rejected');
}

function reject(
  c: Context<HonoContext>,
  status: ControlLogUploadRejectionStatus,
  body: string,
  reason: ControlLogUploadRejectionReason
): Response {
  logRejection(status, reason);
  return c.text(body, status);
}

function rejectQuietly(
  c: Context<HonoContext>,
  status: ControlLogUploadRejectionStatus,
  body: string
): Response {
  return c.text(body, status);
}

async function requireActiveAllocation(
  c: Context<HonoContext>,
  identity: ControlLogIdentity
): Promise<Response | undefined> {
  try {
    const allowed = await withDORetry(
      () => getSandboxControlStub(c.env, identity.sandboxId),
      stub => stub.isLogUploadAuthorized(identity),
      'authorizeControlLogUpload',
      { ...DEFAULT_DO_RETRY_CONFIG, scope: { deadlineAt: Date.now() + 5_000 } }
    );
    // The DO logged the denial reason for an inactive allocation.
    if (!allowed) return rejectQuietly(c, 403, 'Log allocation inactive');
  } catch {
    return reject(c, 503, 'Log authorization unavailable', 'admission_unavailable');
  }
}

async function reserveUpload(
  c: Context<HonoContext>,
  identity: ControlLogIdentity,
  bytes: number,
  kind: LogUploadKind
): Promise<Response | undefined> {
  let reservation: unknown;
  try {
    reservation = await withDORetry(
      () => getSandboxControlStub(c.env, identity.sandboxId),
      stub => stub.reserveLogUpload(identity, bytes, kind),
      'reserveControlLogUpload',
      { ...DEFAULT_DO_RETRY_CONFIG, scope: { deadlineAt: Date.now() + 5_000 } }
    );
  } catch {
    return reject(c, 503, 'Log quota unavailable', 'quota_unavailable');
  }
  // Only an explicit admission may continue; every other answer fails closed.
  if (reservation === 'admitted') return undefined;
  // The DO logged the denial reason for an inactive allocation or an exhausted rate.
  if (reservation === 'inactive') return rejectQuietly(c, 403, 'Log allocation inactive');
  if (reservation === 'rate_exhausted') return rejectQuietly(c, 429, 'Log upload rate exceeded');
  return reject(c, 503, 'Log quota unavailable', 'reservation_unknown');
}

/** A valid transfer grant uploads logs only while its allocation is active. */
async function authorizeLogUpload(c: Context<HonoContext>) {
  const authorized = await authorizeTransfer(c, 'logs', { allowLegacyControlLogGrant: true });
  if (authorized instanceof Response) {
    logRejection(authorized.status, authorized.status === 400 ? 'identity_invalid' : 'grant');
    return authorized;
  }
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

function bodyReadRejection(c: Context<HonoContext>, error: unknown): Response {
  if (error instanceof LogUploadReadError) {
    return reject(
      c,
      error.status,
      error.message,
      error.status === 408 ? 'body_timeout' : 'body_too_large'
    );
  }
  return reject(c, 400, 'Invalid request body', 'body_invalid');
}

function registerAt(app: Hono<HonoContext>, base: string, identityPath: string): void {
  async function uploadArchive(c: Context<HonoContext>, archiveName: string): Promise<Response> {
    const authorized = await authorizeLogUpload(c);
    if (authorized instanceof Response) return authorized;
    if (mediaType(c.req.header('Content-Type')) !== 'application/gzip') {
      return reject(c, 415, 'Expected application/gzip', 'content_type');
    }
    const encoding = c.req.header('Content-Encoding');
    if (encoding && encoding !== 'identity') {
      return reject(c, 415, 'Unsupported encoding', 'content_encoding');
    }
    const length = declaredLength(c.req.header('Content-Length'));
    if (length === 'invalid') return reject(c, 400, 'Invalid length', 'content_length');
    if (length !== undefined && length > CONTROL_LOG_MAX_ARCHIVE_BYTES) {
      return reject(c, 413, 'Body too large', 'body_too_large');
    }
    const maxBytes = length ?? CONTROL_LOG_MAX_ARCHIVE_BYTES;
    const quota = await reserveUpload(c, authorized.identity, Math.max(1, maxBytes), 'archive');
    if (quota) return quota;
    let body: Uint8Array;
    try {
      body = await readLogUploadBody(c.req.raw, maxBytes);
    } catch (error) {
      return bodyReadRejection(c, error);
    }
    if (body.byteLength === 0) return reject(c, 400, 'Missing request body', 'missing_body');
    const denied = await requireActiveAllocation(c, authorized.identity);
    if (denied) return denied;
    try {
      await c.env.R2_BUCKET.put(`${archivePrefix(authorized.identity)}${archiveName}`, body, {
        httpMetadata: { contentType: 'application/gzip' },
      });
    } catch {
      return reject(c, 503, 'Log storage unavailable', 'storage_unavailable');
    }
    return c.body(null, 204);
  }

  for (const archiveName of [CONTROL_LOG_ARCHIVE_NAME, CONTROL_FINAL_LOG_ARCHIVE_NAME]) {
    app.put(`${base}${identityPath}/${archiveName}`, c => uploadArchive(c, archiveName));
  }

  app.put(`${base}${identityPath}/:batchId`, async c => {
    const authorized = await authorizeLogUpload(c);
    if (authorized instanceof Response) return authorized;
    const batchId = controlLogWrapperIdSchema.safeParse(c.req.param('batchId'));
    if (!batchId.success) return reject(c, 400, 'Invalid log identity', 'log_identity');

    if (mediaType(c.req.header('Content-Type')) !== 'application/json') {
      return reject(c, 415, 'Expected application/json', 'content_type');
    }
    const encoding = c.req.header('Content-Encoding');
    if (encoding && encoding !== 'identity') {
      return reject(c, 415, 'Unsupported encoding', 'content_encoding');
    }
    const length = declaredLength(c.req.header('Content-Length'));
    if (length === 'invalid') return reject(c, 400, 'Invalid length', 'content_length');
    if (length !== undefined && length > CONTROL_LOG_MAX_BATCH_BYTES) {
      return reject(c, 413, 'Body too large', 'body_too_large');
    }

    const maxBytes = length ?? CONTROL_LOG_MAX_BATCH_BYTES;
    const quota = await reserveUpload(c, authorized.identity, Math.max(1, maxBytes), 'batch');
    if (quota) return quota;
    let parsed: unknown;
    try {
      const bytes = await readLogUploadBody(c.req.raw, maxBytes);
      parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
      );
    } catch (error) {
      return bodyReadRejection(c, error);
    }
    const batch = controlLogBatchSchema.safeParse(parsed);
    if (!batch.success) return reject(c, 400, 'Invalid log batch', 'body_invalid');
    const denied = await requireActiveAllocation(c, authorized.identity);
    if (denied) return denied;
    let stored: unknown;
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
    } catch {
      return reject(c, 503, 'Log storage unavailable', 'storage_unavailable');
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
