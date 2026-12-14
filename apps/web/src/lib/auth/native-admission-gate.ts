import 'server-only';
import { NextResponse } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
import {
  ADMISSION_REQUIRED,
  countAdmissionCondition,
  KeyCollisionError,
  PlayIntegrityDecodeBudgetExhaustedError,
  reportAttestedKeyCollision,
  requireAdmissionPayload,
  verifyAdmissionAsync,
  type VerifyAdmissionOk,
} from '@/lib/auth/native-admission';
import type { NativeTokenTelemetry } from '@/lib/auth/native-admission-telemetry';

export type NativeAdmissionOutcome =
  | { ok: true; verification: VerifyAdmissionOk }
  | { ok: false; response: NextResponse };

export type NativeAdmissionGateOptions = {
  /** Mobile admission telemetry; only the native token route records it. */
  telemetry?: Pick<
    NativeTokenTelemetry,
    'admissionMissing' | 'admissionRefused' | 'admissionPassed' | 'admissionProviderFault'
  >;
  /**
   * Passes a refusal's recovery hint to the client. Only the native token
   * route's contract carries the field; every other route answers the bare
   * error code.
   */
  recovery?: boolean;
};

/**
 * The device-proof gate of every native route that mints or authorizes a
 * credential. It runs before any code, ticket, provider call, or grant is
 * touched, so a refused device leaves no side effect behind.
 *
 * A missing or malformed `admission` field and a refused proof are a 403; a
 * provider fault is a retryable 500, never reported as a refusal of the
 * device. A verified proof consumed its challenge, so a retry after any
 * refusal must fetch a fresh one.
 */
export async function verifyNativeAdmissionOrRefuse(
  rawBody: unknown,
  { telemetry, recovery = false }: NativeAdmissionGateOptions = {}
): Promise<NativeAdmissionOutcome> {
  const admission =
    typeof rawBody === 'object' && rawBody !== null && 'admission' in rawBody
      ? rawBody.admission
      : undefined;
  const payload = requireAdmissionPayload({ admission }, telemetry?.admissionMissing);
  if (!payload) {
    countAdmissionCondition('native_admission_missing');
    return {
      ok: false,
      response: NextResponse.json({ error: ADMISSION_REQUIRED }, { status: 403 }),
    };
  }

  try {
    const verified = await verifyAdmissionAsync(payload);
    if (!verified.ok) {
      countAdmissionCondition('native_admission_refused');
      telemetry?.admissionRefused(verified.detail);
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: verified.errorCode,
            ...(recovery && verified.recovery ? { recovery: verified.recovery } : {}),
          },
          { status: 403 }
        ),
      };
    }
    telemetry?.admissionPassed(verified.platform);
    return { ok: true, verification: verified };
  } catch (error) {
    if (error instanceof KeyCollisionError) {
      // The attested key bytes already belong to another account (or are
      // stored under spellings owned by different accounts): a refusal of
      // this device, never a provider fault. `reportAttestedKeyCollision`
      // is the single reporting point every route that catches this error
      // uses — it counts `native_admission_refused` and sends the throttled
      // per-event report — so the refusal is counted exactly once here.
      reportAttestedKeyCollision();
      return {
        ok: false,
        response: NextResponse.json({ error: ADMISSION_REQUIRED }, { status: 403 }),
      };
    }
    if (error instanceof PlayIntegrityDecodeBudgetExhaustedError) {
      // The daily Play Integrity decode budget is spent: a retryable 503
      // until the Pacific day rolls over, never a refusal of this device.
      telemetry?.admissionProviderFault();
      return {
        ok: false,
        response: NextResponse.json(
          { error: 'PLAY_INTEGRITY_DECODE_BUDGET_SPENT', retryable: true },
          {
            status: 503,
            headers: { 'Retry-After': String(error.retryAfterSeconds) },
          }
        ),
      };
    }
    captureMessage('native_admission_unavailable');
    telemetry?.admissionProviderFault();
    return {
      ok: false,
      response: NextResponse.json({ error: 'INTERNAL_ERROR' }, { status: 500 }),
    };
  }
}
