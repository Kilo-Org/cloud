import {
  admitOperation,
  classifyExistingOperationRow,
  formatSandboxV1OperationKey,
  getOperation,
  MAX_CANONICAL_RESULT_BYTES,
  settleOperation,
  type ExistingOperationClassification,
} from '@kilocode/db/operation-ledger';
import { z } from 'zod';
import { hashToSandboxId } from '../sandbox-id.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import { getPgDb } from '../db/pg.js';
import type { Env } from '../types.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import { V1Failure, conflict } from './errors.js';

/** The published replay window: one key answers replays for 24 hours. */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_CLAIM_MS = 2 * 60_000;
const KEY_PATTERN = /^[\x20-\x7e]{1,255}$/;

/** Finite bounds for artifact storage work after the external operation has run. */
const ARTIFACT_IO_DEADLINE_MS = 10_000;
const ARTIFACT_CLEANUP_DEADLINE_MS = 2_000;

class ArtifactDeadlineExceeded extends Error {
  constructor() {
    super('Idempotency artifact deadline exceeded');
    this.name = 'ArtifactDeadlineExceeded';
  }
}

function withDeadline<T>(
  deadlineAt: number,
  operation: () => Promise<T>,
  onTimeout?: () => void
): Promise<T> {
  if (!Number.isFinite(deadlineAt)) {
    return Promise.reject(new RangeError('Idempotency artifact deadline must be finite'));
  }
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) return Promise.reject(new ArtifactDeadlineExceeded());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // Timeout cleanup must not mask the bounded failure.
      }
      reject(new ArtifactDeadlineExceeded());
    }, remainingMs);
    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      complete();
    };
    Promise.resolve()
      .then(operation)
      .then(
        value => settle(() => resolve(value)),
        error => settle(() => reject(error))
      );
  });
}

function cancelArtifactBody(artifact: unknown): void {
  if (artifact === null || typeof artifact !== 'object') return;
  const body = (artifact as { body?: { cancel?: () => Promise<unknown> | void } }).body;
  if (typeof body?.cancel !== 'function') return;
  try {
    void Promise.resolve(body.cancel()).catch(() => {});
  } catch {
    // Ignore cancellation failures; the deadline still bounds the read.
  }
}

async function deleteArtifactBestEffort(env: Env, key: string): Promise<void> {
  try {
    await withDeadline(Date.now() + ARTIFACT_CLEANUP_DEADLINE_MS, () =>
      env.WORKSPACE_ARTIFACTS_BUCKET.delete(key)
    );
  } catch {
    // The queued expiry sweep owns removal when this best-effort delete fails.
  }
}

export type IdempotencyRequest = {
  userId: string;
  orgId: string | null;
  operation: string;
  /** The resource a request acts on: a sandbox id for a create, or empty. */
  parentId?: string;
  key: string;
  /** A proposed stable identity for any side effect the claim can dispatch. */
  resourceId?: string;
  activeForMs?: number;
  /** The canonical client intent, before any server-resolved default. */
  intent: unknown;
  /**
   * Called with the stored resource id before a settled answer is read. A route
   * owns access to the resource, so it refuses a deleted or foreign resource
   * before any stored artifact is fetched.
   */
  beforeReplay?: (resourceId: string | null) => Promise<void>;
};

export type IdempotencyClaim =
  | {
      kind: 'fresh';
      resourceId: string;
      /** True only for a newly admitted claim whose resource id was generated here. */
      isNew: boolean;
      complete: (response: { status: number; body: unknown; resourceId?: string }) => Promise<void>;
      fail: () => Promise<void>;
    }
  | { kind: 'replay'; status: number; body: unknown; resourceId: string | null };

/** Stable JSON: object keys sorted at every level, so equal intent hashes equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function requestHash(intent: unknown): Promise<string> {
  return sha256(canonicalJson(intent));
}

/** UTF-8 byte length without allocating a buffer; matches TextEncoder for well-formed input. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const textEncoder = new TextEncoder();

async function sha256Bytes(bytes: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256(text: string): Promise<string> {
  return sha256Bytes(textEncoder.encode(text));
}

export function readIdempotencyKey(request: Request): string | null {
  const key = request.headers.get('idempotency-key');
  if (key === null) return null;
  if (!KEY_PATTERN.test(key)) {
    throw new V1Failure(
      400,
      'invalid_idempotency_key',
      'Idempotency-Key must be 1 to 255 printable ASCII characters'
    );
  }
  return key;
}

type ExistingAdmission = Extract<
  Awaited<ReturnType<typeof admitOperation>>,
  {
    admission: 'duplicate_settled' | 'duplicate_in_flight' | 'duplicate_reconcile_in_progress';
  }
>;

function duplicateFromClassification(
  row: NonNullable<Awaited<ReturnType<typeof getOperation>>>,
  classification: ExistingOperationClassification
): ExistingAdmission | null {
  switch (classification) {
    case 'duplicate_settled':
      return { admission: 'duplicate_settled', row };
    case 'duplicate_in_flight':
      return { admission: 'duplicate_in_flight', row };
    case 'duplicate_reconcile_in_progress':
      return { admission: 'duplicate_reconcile_in_progress', row };
    default:
      return null;
  }
}

/**
 * Claims one idempotency key. A fresh claim runs the operation and stores its answer in the same
 * 24-hour window; a repeated key replays that answer only when the client intent hashes equal,
 * and answers `409` otherwise. The row is written before any resource exists, so two concurrent
 * creates can never both proceed.
 */
export async function claimIdempotency(
  env: Env,
  request: IdempotencyRequest
): Promise<IdempotencyClaim> {
  const db = getPgDb(env);
  const requestSha256 = await requestHash(request.intent);
  const operationKey = formatSandboxV1OperationKey({ ...request, idempotencyKey: request.key });
  const existing = await getOperation(db, {
    userId: request.userId,
    domain: 'sandbox_v1',
    operationKey,
  });
  if (existing) {
    const classification = classifyExistingOperationRow(existing, {
      orgId: request.orgId ?? null,
      expectedCanonicalField: { key: 'requestSha256', value: requestSha256 },
      retryFailed: true,
      now: new Date(Date.now()),
    });
    const duplicate = duplicateFromClassification(existing, classification);
    if (duplicate) return duplicateClaim(env, request, duplicate);
  }

  const claimToken = crypto.randomUUID();
  const claim = await admitOperation(db, {
    userId: request.userId,
    orgId: request.orgId,
    domain: 'sandbox_v1',
    intent: request.operation,
    operationKey,
    resourceKey: request.parentId,
    taxonomy: 'reconcile-first',
    leaseSeconds: Math.ceil((request.activeForMs ?? STALE_CLAIM_MS) / 1000),
    retentionSeconds: IDEMPOTENCY_WINDOW_MS / 1000,
    initialCanonicalResult: {
      requestSha256,
      resourceId: request.resourceId ?? crypto.randomUUID(),
    },
    expectedCanonicalField: { key: 'requestSha256', value: requestSha256 },
    claimToken,
    retryFailed: true,
  });

  return handleAdmission(env, db, request, claimToken, requestSha256, claim);
}

async function duplicateClaim(
  env: Env,
  request: IdempotencyRequest,
  claim: ExistingAdmission
): Promise<IdempotencyClaim> {
  switch (claim.admission) {
    case 'duplicate_settled': {
      const parsed = replayReceipt.safeParse(claim.row.canonical_result);
      if (!parsed.success) throw replayUnavailable();
      const receipt = parsed.data;
      // Authorize the stored resource before the stored answer is read: a
      // deleted sandbox answers 404 even when its artifact is already gone.
      await request.beforeReplay?.(receipt.responseResourceId);
      const body =
        'responseArtifactKey' in receipt
          ? await readArtifact(env, receipt.responseArtifactKey, receipt.responseArtifactSha256)
          : receipt.responseBody;
      return {
        kind: 'replay',
        status: receipt.responseStatus,
        body,
        resourceId: receipt.responseResourceId,
      };
    }
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      throw inFlight();
  }
}

async function handleAdmission(
  env: Env,
  db: ReturnType<typeof getPgDb>,
  request: IdempotencyRequest,
  claimToken: string,
  requestSha256: string,
  claim: Awaited<ReturnType<typeof admitOperation>>
): Promise<IdempotencyClaim> {
  switch (claim.admission) {
    case 'canonical_mismatch':
    case 'organization_mismatch':
      throw conflict(
        'idempotency_key_reused',
        'This Idempotency-Key was used with a different request body'
      );
    case 'admitted':
    case 'takeover':
    case 'duplicate_reconcile_pending': {
      const resourceId = z.string().parse(claim.row.canonical_result?.resourceId);
      return freshClaim(env, db, {
        rowId: claim.row.id,
        claimToken,
        resourceId,
        isNew: claim.admission === 'admitted' && request.resourceId === undefined,
        requestSha256,
        operation: request.operation,
        parentId: request.parentId,
        expiresAt: Date.parse(claim.row.expires_at),
      });
    }
    case 'duplicate_settled':
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      return duplicateClaim(env, request, claim);
  }
}

const replayMetadata = z.object({
  responseStatus: z.int().min(200).max(599),
  responseResourceId: z.string().nullable(),
});
const replayReceipt = z.union([
  replayMetadata.extend({ responseBody: z.json() }),
  replayMetadata.extend({
    responseArtifactKey: z.string(),
    responseArtifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);

function inFlight(): V1Failure {
  return new V1Failure(409, 'idempotency_in_progress', 'A request with this key is in progress', {
    retryable: true,
    retryAfterSeconds: 1,
  });
}

function replayUnavailable(): V1Failure {
  return new V1Failure(503, 'idempotency_replay_unavailable', 'The saved response is unavailable', {
    retryable: true,
    retryAfterSeconds: 2,
  });
}

async function readArtifact(env: Env, key: string, expectedHash: string): Promise<unknown> {
  const deadlineAt = Date.now() + ARTIFACT_IO_DEADLINE_MS;
  let timedOut = false;
  try {
    const artifact = await withDeadline(
      deadlineAt,
      async () => {
        const result = await env.WORKSPACE_ARTIFACTS_BUCKET.get(key);
        if (timedOut || Date.now() >= deadlineAt) {
          cancelArtifactBody(result);
          throw new ArtifactDeadlineExceeded();
        }
        return result;
      },
      () => {
        timedOut = true;
      }
    );
    if (artifact === null || artifact === undefined) throw replayUnavailable();
    const text = await withDeadline(
      deadlineAt,
      () => artifact.text(),
      () => {
        timedOut = true;
        cancelArtifactBody(artifact);
      }
    );
    if (text === undefined) throw replayUnavailable();
    const actualHash = await withDeadline(deadlineAt, () => sha256(text));
    if (actualHash !== expectedHash) throw replayUnavailable();
    return JSON.parse(text);
  } catch {
    throw replayUnavailable();
  }
}

function freshClaim(
  env: Env,
  db: ReturnType<typeof getPgDb>,
  claim: {
    rowId: string;
    claimToken: string;
    resourceId: string;
    isNew: boolean;
    requestSha256: string;
    operation: string;
    parentId?: string;
    expiresAt: number;
  }
): IdempotencyClaim {
  const { rowId, claimToken: expectedClaimToken, resourceId, requestSha256 } = claim;
  return {
    kind: 'fresh',
    resourceId,
    isNew: claim.isNew,
    complete: async response => {
      const receipt = {
        responseStatus: response.status,
        responseResourceId: response.resourceId ?? null,
      };
      const inline = { ...receipt, responseBody: response.body };
      // Measure the merged canonical receipt without serializing or encoding
      // response.body more than once. The envelope is small and fixed; the body
      // budget above it is exact to the byte.
      const envelope = JSON.stringify({
        requestSha256,
        resourceId,
        _claimToken: expectedClaimToken,
        ...receipt,
      }).slice(0, -1);
      const envelopeBytes = textEncoder.encode(envelope).byteLength;
      const bodyJson = JSON.stringify(response.body);
      // A buffered exec and a sandbox create can serialize larger than the
      // inline receipt. Their answer is stored in R2 instead, and the sandbox
      // that serves the resource owns the artifact's expiry. The inline
      // receipt stays bounded and keeps the replay readable.
      const parentId =
        claim.operation === 'exec'
          ? claim.parentId
          : claim.operation === 'sandboxes.create' && response.resourceId !== undefined
            ? `worktree_${response.resourceId}`
            : undefined;
      let encodedBody: Uint8Array | undefined;
      let oversized: boolean;
      if (bodyJson === undefined) {
        // JSON.stringify omits an undefined responseBody from the merged receipt.
        oversized = envelopeBytes + 1 > MAX_CANONICAL_RESULT_BYTES;
      } else {
        // `,"responseBody":` plus the closing brace take 17 bytes.
        const bodyBudget = MAX_CANONICAL_RESULT_BYTES - envelopeBytes - 17;
        if (bodyJson.length > bodyBudget) {
          oversized = true;
        } else if (bodyJson.length * 3 <= bodyBudget) {
          // UTF-8 never exceeds three bytes per UTF-16 code unit.
          oversized = false;
        } else if (parentId === undefined) {
          // Fail fast for unsupported spills without encoding a full buffer.
          oversized = utf8ByteLength(bodyJson) > bodyBudget;
        } else {
          encodedBody = textEncoder.encode(bodyJson);
          oversized = encodedBody.byteLength > bodyBudget;
        }
      }
      let canonicalResult: Record<string, unknown> = inline;
      let objectKey: string | undefined;
      if (oversized) {
        if (parentId === undefined || bodyJson === undefined) throw replayUnavailable();
        const artifactBytes = encodedBody ?? textEncoder.encode(bodyJson);
        // Persistence stays strictly ordered so no untracked R2 orphan can be
        // written, while the digest runs concurrently with that pipeline.
        const deadlineAt = Date.now() + ARTIFACT_IO_DEADLINE_MS;
        let timedOut = false;
        let writtenKey: string | undefined;
        let putCompleted = false;
        let cleanupStarted = false;
        const cleanupLateArtifact = (key: string) => {
          if (cleanupStarted) return;
          cleanupStarted = true;
          void deleteArtifactBestEffort(env, key);
        };
        const persistence = (async () => {
          const sandboxId = await hashToSandboxId(parentId, 'ses');
          if (timedOut || Date.now() >= deadlineAt) throw new ArtifactDeadlineExceeded();
          const control = getSandboxControlStub(env, sandboxId, { retry: { maxRetries: 0 } });
          const key = await control.queueV1ReplayArtifactExpiry({
            worktreeId: parentId,
            rowId,
            claimToken: expectedClaimToken,
            expiresAt: claim.expiresAt,
          });
          // A timed-out expiry RPC can resolve later; never start the R2 write
          // after the deadline or after the caller was told completion failed.
          if (timedOut || Date.now() >= deadlineAt) throw new ArtifactDeadlineExceeded();
          writtenKey = key;
          const put = env.WORKSPACE_ARTIFACTS_BUCKET.put(key, artifactBytes);
          put.then(
            () => {
              putCompleted = true;
              if (timedOut || Date.now() >= deadlineAt) cleanupLateArtifact(key);
            },
            () => {}
          );
          await put;
          if (timedOut || Date.now() >= deadlineAt) throw new ArtifactDeadlineExceeded();
          return key;
        })();
        let key: string;
        let responseArtifactSha256: string;
        try {
          [key, responseArtifactSha256] = await withDeadline(
            deadlineAt,
            () => Promise.all([persistence, sha256Bytes(artifactBytes)]),
            () => {
              timedOut = true;
              if (putCompleted && writtenKey !== undefined) cleanupLateArtifact(writtenKey);
            }
          );
        } catch (error) {
          if (timedOut || error instanceof ArtifactDeadlineExceeded) throw replayUnavailable();
          throw error;
        }
        objectKey = key;
        canonicalResult = {
          ...receipt,
          responseArtifactKey: objectKey,
          responseArtifactSha256,
        };
      }

      const result = await settleOperation(db, {
        rowId,
        expectedClaimToken,
        status: 'completed',
        canonicalResult,
      });
      if (!result.settled) {
        if (objectKey !== undefined) await deleteArtifactBestEffort(env, objectKey);
        throw inFlight();
      }
    },
    fail: async () => {
      await settleOperation(db, { rowId, expectedClaimToken, status: 'failed' }).catch(() => {
        logControlDiagnostic(
          'cloud_agent_sandbox_v1_idempotency_settle_failed',
          {
            operation: claim.operation,
            reason: 'ledger_unavailable',
          },
          'warn'
        );
      });
    },
  };
}

/** A replayed answer is served as stored, marked so a caller can tell it was not recomputed. */
export function replayResponse(
  claim: Extract<IdempotencyClaim, { kind: 'replay' }>,
  location?: string
): Response {
  return Response.json(claim.body, {
    status: claim.status,
    headers: {
      'cache-control': 'no-store',
      'idempotent-replayed': 'true',
      ...(location === undefined ? {} : { location }),
    },
  });
}
