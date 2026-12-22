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
import type { AdmissionRecoveryHint } from '@kilocode/app-shared/auth';

export type NativeAdmissionEvaluation =
  | { kind: 'absent' }
  | { kind: 'verified'; verification: VerifyAdmissionOk }
  | { kind: 'refused'; errorCode: string; recovery?: AdmissionRecoveryHint }
  | { kind: 'budget_exhausted'; retryAfterSeconds: number }
  | { kind: 'unavailable' };

export type NativeAdmissionEvaluationOptions = {
  /** Mobile admission telemetry; only the native token route records it. */
  telemetry?: NativeAdmissionGateOptions['telemetry'];
  /**
   * Treat an absent `admission` field as its own outcome instead of a
   * refusal, without rolling the admission window or counting it missing.
   * OTP issuance uses this for zero-downtime rollout of shipped clients.
   */
  allowAbsent?: boolean;
  /** Budget tier for Android Play Integrity decodes; defaults to unauthenticated. */
  budgetTier?: PlayIntegrityBudgetTier;
};

export type NativeAdmissionPayloadParseOutcome =
  | { ok: true; payload: AdmissionPayload }
  | { ok: false; response: NextResponse };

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
   * Passes a refusal's recovery hint to the client. Set by the routes whose
   * clients can repair an unknown iOS key id with a fresh attestation (the
   * native token route and the passkey management routes); other routes answer
   * the bare error code.
   */
  recovery?: boolean;
  /** Budget tier for Android Play Integrity decodes; defaults to unauthenticated. */
  budgetTier?: PlayIntegrityBudgetTier;
};

/**
 * Shape-only admission validation for routes that authenticate or verify the
 * primary identity proof before running the admission verifier. A missing or
 * malformed admission proof is refused with 403 ADMISSION_REQUIRED here,
 * before any credential lookup or provider call.
 */
export function parseNativeAdmissionPayloadOrRefuse(
  rawBody: unknown,
  { telemetry }: Pick<NativeAdmissionGateOptions, 'telemetry'> = {}
): NativeAdmissionPayloadParseOutcome {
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

async function evaluateParsedNativeAdmission(
  payload: AdmissionPayload,
  options: NativeAdmissionEvaluationOptions = {}
): Promise<NativeAdmissionEvaluation> {
  const { telemetry, budgetTier } = options;
  try {
    const verified = budgetTier
      ? await verifyAdmissionAsync(payload, { budgetTier })
      : await verifyAdmissionAsync(payload);
    if (!verified.ok) {
      countAdmissionCondition('native_admission_refused');
      telemetry?.admissionRefused(verified.detail);
      return {
        kind: 'refused',
        errorCode: verified.errorCode,
        ...(verified.recovery ? { recovery: verified.recovery } : {}),
      };
    }
    telemetry?.admissionPassed(verified.platform);
    return { kind: 'verified', verification: verified };
  } catch (error) {
    if (error instanceof KeyCollisionError) {
      // The attested key bytes already belong to another account (or are
      // stored under spellings owned by different accounts): a refusal of
      // this device, never a provider fault. `reportAttestedKeyCollision`
      // is the single reporting point every route that catches this error
      // uses — it counts `native_admission_refused` and sends the throttled
      // per-event report — so the refusal is counted exactly once here.
      reportAttestedKeyCollision();
      return { kind: 'refused', errorCode: ADMISSION_REQUIRED };
    }
    if (error instanceof PlayIntegrityDecodeBudgetExhaustedError) {
      // The daily Play Integrity decode budget is spent: a retryable fault
      // until the Pacific day rolls over, never a refusal of this device.
      telemetry?.admissionProviderFault();
      return { kind: 'budget_exhausted', retryAfterSeconds: error.retryAfterSeconds };
    }
    captureMessage('native_admission_unavailable');
    telemetry?.admissionProviderFault();
    return { kind: 'unavailable' };
  }
}

/**
 * The canonical device-admission evaluation shared by every native route that
 * mints or authorizes a credential. It rolls the admission window, classifies
 * the proof, accounts the missing/oversized/refused conditions, verifies it,
 * and classifies collisions and provider or decode-budget faults. A
 * verified proof consumed its challenge, so a retry after any refusal must
 * fetch a fresh one.
 */
export async function evaluateNativeAdmission(
  rawBody: unknown,
  { telemetry, allowAbsent = false, budgetTier }: NativeAdmissionEvaluationOptions = {}
): Promise<NativeAdmissionEvaluation> {
  const admission =
    typeof rawBody === 'object' && rawBody !== null && 'admission' in rawBody
      ? rawBody.admission
      : undefined;
  if (allowAbsent && admission === undefined) {
    return { kind: 'absent' };
  }

  const payload = requireAdmissionPayload({ admission }, telemetry?.admissionMissing);
  if (!payload) {
    countAdmissionCondition('native_admission_missing');
    return { kind: 'refused', errorCode: ADMISSION_REQUIRED };
  }

  return evaluateParsedNativeAdmission(payload, { telemetry, budgetTier });
}

/**
 * The device-proof gate of every native route that mints or authorizes a
 * credential. It runs before any code, ticket, provider call, or grant is
 * touched, so a refused device leaves no side effect behind.
 *
 * A missing or malformed `admission` field and a refused proof are a 403; a
 * provider fault is a retryable 500, never reported as a refusal of the
 * device. An exhausted daily Play Integrity decode budget is a retryable 503
 * with a `Retry-After` header for the seconds until the budget day rolls over,
 * also never a refusal of the device.
 */
export async function verifyNativeAdmissionOrRefuse(
  rawBody: unknown,
  { telemetry, recovery = false, budgetTier }: NativeAdmissionGateOptions = {}
): Promise<NativeAdmissionOutcome> {
  return evaluationToOutcome(
    await evaluateNativeAdmission(rawBody, { telemetry, budgetTier }),
    recovery
  );
}

/**
 * Verify an admission proof that already passed shape validation. Routes
 * that authenticate or verify the primary identity proof first call this with
 * `budgetTier: 'authenticated'` so the full Play Integrity decode budget is
 * available; shape-only failures already returned 403 before that work.
 */
export async function verifyParsedNativeAdmissionOrRefuse(
  payload: AdmissionPayload,
  { telemetry, recovery = false, budgetTier }: NativeAdmissionGateOptions = {}
): Promise<NativeAdmissionOutcome> {
  return evaluationToOutcome(
    await evaluateParsedNativeAdmission(payload, { telemetry, budgetTier }),
    recovery
  );
}

function evaluationToOutcome(
  evaluation: NativeAdmissionEvaluation,
  recovery: boolean
): NativeAdmissionOutcome {
  if (evaluation.kind === 'verified') {
    return { ok: true, verification: evaluation.verification };
  }
  if (evaluation.kind === 'refused') {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: evaluation.errorCode,
          ...(recovery && evaluation.recovery ? { recovery: evaluation.recovery } : {}),
        },
        { status: 403 }
      ),
    };
  }
  if (evaluation.kind === 'budget_exhausted') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'PLAY_INTEGRITY_DECODE_BUDGET_SPENT', retryable: true },
        {
          status: 503,
          headers: { 'Retry-After': String(evaluation.retryAfterSeconds) },
        }
      ),
    };
  }
  if (evaluation.kind === 'unavailable') {
    return {
      ok: false,
      response: NextResponse.json({ error: 'INTERNAL_ERROR' }, { status: 500 }),
    };
  }
  return {
    ok: false,
    response: NextResponse.json({ error: ADMISSION_REQUIRED }, { status: 403 }),
  };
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
