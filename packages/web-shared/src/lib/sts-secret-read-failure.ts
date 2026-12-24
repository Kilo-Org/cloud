import type { SecretUnavailableReason } from '@kilocode/secrets-client';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';

/**
 * Why a selected STS read of the internal API secret failed, and the only values its failure
 * signal emits: the secrets client's own reasons, `config` for a selector or deployment mismatch,
 * `load` for a transport module that did not load, and `transport` for anything else.
 */
export type StsSecretReadFailureReason = SecretUnavailableReason | 'config' | 'load' | 'transport';

const CLIENT_REASONS: Record<SecretUnavailableReason, true> = {
  missing: true,
  not_granted: true,
  denied: true,
  unavailable: true,
};

function isClientReason(value: unknown): value is SecretUnavailableReason {
  return typeof value === 'string' && Object.hasOwn(CLIENT_REASONS, value);
}

/** A deployment that cannot read from STS as configured: no STS environment, or a wrong issuer. */
export class StsSecretReadConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StsSecretReadConfigError';
    // Classified by the mark, not by the class: a separate bundle layer holds its own copy.
    markStsSecretReadFailure(this, 'config');
  }
}

declare global {
  // Next.js loads the instrumentation and a route as separate module instances, so a mark a
  // failure carries must live on the process, exactly as the installed read does.
  var __kilocodeStsSecretReadFailureReasons:
    | WeakMap<object, StsSecretReadFailureReason>
    | undefined;
}

function failureMarks(): WeakMap<object, StsSecretReadFailureReason> {
  globalThis.__kilocodeStsSecretReadFailureReasons ??= new WeakMap();
  return globalThis.__kilocodeStsSecretReadFailureReasons;
}

/**
 * Marks an error as a failed transport load; the error itself is rethrown unchanged. A reason the
 * error already carries stays: an explicit classification answers before `load`.
 */
export function markStsTransportLoadFailure(error: unknown): void {
  if (typeof error !== 'object' || error === null) return;
  const marks = failureMarks();
  if (!marks.has(error)) marks.set(error, 'load');
}

/**
 * Records `reason` on `error`, which the caller rethrows unchanged. It copies no error text, so a
 * replacement error keeps its own message and this classification only.
 */
export function markStsSecretReadFailure(error: unknown, reason: StsSecretReadFailureReason): void {
  if (typeof error === 'object' && error !== null) failureMarks().set(error, reason);
}

/**
 * The emitted reason of a failed STS read. The reason the error carries answers first, so a
 * config error and a replacement error are classified the same way in every bundle layer; the
 * client's reason is matched by value, without importing the client, so the light reader keeps
 * its no-transport import graph; anything that is not one of those values is `transport`. Nothing
 * of the error is copied out.
 */
export function stsSecretReadFailureReason(error: unknown): StsSecretReadFailureReason {
  if (typeof error === 'object' && error !== null) {
    const carried = failureMarks().get(error);
    if (carried !== undefined) return carried;
  }
  if (error instanceof Error && 'reason' in error && isClientReason(error.reason)) {
    return error.reason;
  }
  return 'transport';
}

/**
 * Whether `error` carries an STS secret-read failure mark. Callers use this
 * before classifying a failure so an unrelated error is never reported as a
 * secret read failure just because it lacks AWS or PostgreSQL metadata.
 */
export function isStsSecretReadFailure(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && failureMarks().has(error)) return true;
  if (error instanceof Error && 'reason' in error && isClientReason(error.reason)) return true;
  return false;
}

/**
 * The one failure signal of selected STS reads in `apps/web` and `apps/ai-gateway`: a fixed event
 * and reason, reported once per reason per report window in a process, best effort: the window's
 * shared key store can forget a key early, which reports it again. It carries no error text,
 * secret name or value, so callers keep their own generic answers and never log the failure.
 */
export function reportStsSecretReadFailure(reason: StsSecretReadFailureReason): void {
  if (!claimReportWindow(`sts-secret-read:${reason}`, Date.now())) return;
  console.warn(JSON.stringify({ event: 'sts_secret_read_failed', reason }));
}
