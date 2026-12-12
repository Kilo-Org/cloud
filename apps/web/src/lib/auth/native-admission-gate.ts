import 'server-only';
import { NextResponse } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
import {
  ADMISSION_REQUIRED,
  classifyAdmissionPayload,
  countAdmissionCondition,
  requireAdmissionPayload,
  verifyAdmissionAsync,
  type AdmissionMissingReason,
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
  let missingReason: AdmissionMissingReason | undefined;
  const payload = requireAdmissionPayload({ admission }, reason => {
    missingReason = reason;
  });
  if (!payload) {
    countAdmissionCondition('native_admission_missing');
    if (telemetry) {
      const reason =
        missingReason ??
        (() => {
          const refusal = classifyAdmissionPayload(admission);
          return refusal.ok ? undefined : refusal.reason;
        })();
      if (reason !== undefined) telemetry.admissionMissing(reason);
    }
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
  } catch {
    captureMessage('native_admission_unavailable');
    telemetry?.admissionProviderFault();
    return {
      ok: false,
      response: NextResponse.json({ error: 'INTERNAL_ERROR' }, { status: 500 }),
    };
  }
}
