import 'server-only';
import { NextResponse } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
import {
  ADMISSION_REQUIRED,
  countAdmissionCondition,
  KeyCollisionError,
  persistAttestedKey,
  PlayIntegrityDecodeBudgetExhaustedError,
  reportAttestedKeyCollision,
  requireAdmissionPayload,
  verifyAdmissionAsync,
  type AdmissionPayload,
  type PlayIntegrityBudgetTier,
  type VerifyAdmissionOk,
} from '@/lib/auth/native-admission';
import type { NativeTokenTelemetry } from '@/lib/auth/native-admission-telemetry';

export type NativeAdmissionOutcome =
  | { ok: true; verification: VerifyAdmissionOk }
  | { ok: false; response: NextResponse };

export type NativeAdmissionParseOutcome =
  | { ok: true; payload: AdmissionPayload }
  | { ok: false; response: NextResponse };

export type NativeAdmissionGateOptions = {
  /** Play Integrity budget tier; defaults to the unauthenticated fail-safe share. */
  budgetTier?: PlayIntegrityBudgetTier;
  /** Mobile admission telemetry; only the native token route records it. */
  telemetry?: Pick<
    NativeTokenTelemetry,
    'admissionMissing' | 'admissionRefused' | 'admissionPassed' | 'admissionProviderFault'
  >;
  /**
   * Passes a refusal's recovery hint to the client. Set by the routes whose
   * clients can repair an unknown iOS key id with a fresh attestation (the
   * native token route and the passkey management routes); other routes answer
   * the bare error code.
   */
  recovery?: boolean;
};

/**
 * The device-proof gate of every native route that mints or authorizes a
 * credential. Callers may parse the shape early and run verification later,
 * once the identity proof holds, so an unauthenticated caller cannot spend a
 * verification budget; a refused device still leaves no side effect behind.
 *
 * A missing or malformed `admission` field and a refused proof are a 403; a
 * provider fault is a retryable 500, never reported as a refusal of the
 * device. An exhausted daily Play Integrity decode budget is a retryable 503
 * with a `Retry-After` header for the seconds until the budget day rolls over,
 * also never a refusal of the device. A verified proof consumed its challenge,
 * so a retry after any refusal must fetch a fresh one.
 */
export function parseNativeAdmissionOrRefuse(
  rawBody: unknown,
  { telemetry }: Pick<NativeAdmissionGateOptions, 'telemetry'> = {}
): NativeAdmissionParseOutcome {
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
  return { ok: true, payload };
}

export async function verifyParsedNativeAdmissionOrRefuse(
  payload: AdmissionPayload,
  { telemetry, recovery = false, budgetTier = 'unauthenticated' }: NativeAdmissionGateOptions = {}
): Promise<NativeAdmissionOutcome> {
  try {
    const verified = await verifyAdmissionAsync(payload, { budgetTier });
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

export async function verifyNativeAdmissionOrRefuse(
  rawBody: unknown,
  options: NativeAdmissionGateOptions = {}
): Promise<NativeAdmissionOutcome> {
  const parsed = parseNativeAdmissionOrRefuse(rawBody, options);
  if (!parsed.ok) return parsed;
  return verifyParsedNativeAdmissionOrRefuse(parsed.payload, options);
}

/**
 * Bind a verified native admission to the authenticated user that the request
 * names. A key already bound to another account is refused before any primary
 * proof or write is touched, and an attested key is persisted so a later
 * assertion against it is known. A collision is a device refusal (403); any
 * other persistence fault is a retryable 500 and also leaves no side effect.
 */
export async function persistVerifiedNativeAdmission(
  userId: string,
  verification: VerifyAdmissionOk
): Promise<NativeAdmissionOutcome> {
  if (verification.existingKeyUserId && verification.existingKeyUserId !== userId) {
    return {
      ok: false,
      response: NextResponse.json({ error: ADMISSION_REQUIRED }, { status: 403 }),
    };
  }
  if (verification.assertionPersisted && verification.existingKeyUserId === userId) {
    return { ok: true, verification };
  }
  try {
    await persistAttestedKey(userId, verification);
  } catch (error) {
    if (error instanceof KeyCollisionError) {
      reportAttestedKeyCollision();
      return {
        ok: false,
        response: NextResponse.json({ error: ADMISSION_REQUIRED }, { status: 403 }),
      };
    }
    captureMessage('native_admission_unavailable');
    return {
      ok: false,
      response: NextResponse.json({ error: 'INTERNAL_ERROR' }, { status: 500 }),
    };
  }
  return { ok: true, verification };
}
