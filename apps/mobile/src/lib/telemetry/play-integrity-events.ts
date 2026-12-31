/**
 * The Play Integrity failure diagnostic: its producer, the native error
 * classification, and the `beforeSend` projection that bounds what it carries.
 *
 * Mirrors `app-attest-events.ts`: `scrubEvent` redacts values but keeps every
 * field the SDK attached, whereas a native proof failure must never carry a
 * challenge, token, header, breadcrumb, or inherited identity. The event is
 * one fixed message plus validated tags, and {@link projectPlayIntegrityFailureEvent}
 * keeps only that.
 *
 * Classification source, pinned `@expo/app-integrity`:
 * `android/.../IntegrityModule.kt` maps each `StandardIntegrityErrorCode` 1:1
 * onto an `ERR_APP_INTEGRITY_*` code from `IntegrityErrorCodes.kt`, and falls
 * back to `ERR_APP_INTEGRITY_UNKNOWN`. No other string is classified and no
 * localized message is parsed.
 *
 * SDK-free and total, so the pure suites can import it under node vitest.
 */

import * as z from 'zod';

import {
  isFixedMessageEvent,
  projectAllowlistedDiagnosticEvent,
} from '@/lib/telemetry/allowlisted-diagnostic-event';
import {
  EXPO_APP_INTEGRITY_DOMAIN,
  EXPO_APP_INTEGRITY_UNKNOWN_CODE,
  readAppIntegrityErrorCode,
} from '@/lib/telemetry/app-attest-events';
import { addTelemetryBreadcrumb, captureTelemetry } from '@/lib/telemetry/error-sink';

/** Fixed message: the projection's discriminator, so it is never templated. */
const PLAY_INTEGRITY_EVENT_MESSAGE = 'Play Integrity failure';

/** The native Play Integrity calls `admission.ts` performs. */
const NATIVE_STEPS = ['prepareProvider', 'requestIntegrityCheck'] as const;

/** A failed native Play Integrity step. */
type PlayIntegrityNativeStep = (typeof NATIVE_STEPS)[number];

/** Every Android Play Integrity error code emitted by pinned `@expo/app-integrity`. */
const PLAY_INTEGRITY_ERROR_CODES = [
  'ERR_APP_INTEGRITY_API_NOT_AVAILABLE',
  'ERR_APP_INTEGRITY_APP_NOT_INSTALLED',
  'ERR_APP_INTEGRITY_APP_UID_MISMATCH',
  'ERR_APP_INTEGRITY_CANCELLED',
  'ERR_APP_INTEGRITY_CANNOT_BIND_SERVICE',
  'ERR_APP_INTEGRITY_CLIENT_TRANSIENT_ERROR',
  'ERR_APP_INTEGRITY_DECODE_FAILED',
  'ERR_APP_INTEGRITY_GOOGLE_SERVER_UNAVAILABLE',
  'ERR_APP_INTEGRITY_INTERNAL_ERROR',
  'ERR_APP_INTEGRITY_INVALID_PROJECT_NUMBER',
  'ERR_APP_INTEGRITY_NETWORK_ERROR',
  'ERR_APP_INTEGRITY_NO_ERROR',
  'ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND',
  'ERR_APP_INTEGRITY_PLAY_SERVICES_OUTDATED',
  'ERR_APP_INTEGRITY_PLAY_STORE_NOT_FOUND',
  'ERR_APP_INTEGRITY_PLAY_STORE_OUTDATED',
  'ERR_APP_INTEGRITY_PROVIDER_INVALID',
  'ERR_APP_INTEGRITY_PROVIDER_NOT_PREPARED',
  'ERR_APP_INTEGRITY_REQUEST_HASH_TOO_LONG',
  'ERR_APP_INTEGRITY_TOO_MANY_REQUESTS',
  EXPO_APP_INTEGRITY_UNKNOWN_CODE,
] as const;

type PlayIntegrityErrorCode = (typeof PLAY_INTEGRITY_ERROR_CODES)[number];

const playIntegrityErrorCodeSchema = z.enum(PLAY_INTEGRITY_ERROR_CODES);

/** Severity by pinned Play Integrity code: transient transport/Google errors file at warning. */
const PLAY_INTEGRITY_LEVELS = {
  ERR_APP_INTEGRITY_API_NOT_AVAILABLE: 'error',
  ERR_APP_INTEGRITY_APP_NOT_INSTALLED: 'error',
  ERR_APP_INTEGRITY_APP_UID_MISMATCH: 'error',
  ERR_APP_INTEGRITY_CANCELLED: 'warning',
  ERR_APP_INTEGRITY_CANNOT_BIND_SERVICE: 'error',
  ERR_APP_INTEGRITY_CLIENT_TRANSIENT_ERROR: 'warning',
  ERR_APP_INTEGRITY_DECODE_FAILED: 'error',
  ERR_APP_INTEGRITY_GOOGLE_SERVER_UNAVAILABLE: 'warning',
  ERR_APP_INTEGRITY_INTERNAL_ERROR: 'error',
  ERR_APP_INTEGRITY_INVALID_PROJECT_NUMBER: 'error',
  ERR_APP_INTEGRITY_NETWORK_ERROR: 'warning',
  ERR_APP_INTEGRITY_NO_ERROR: 'error',
  ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND: 'error',
  ERR_APP_INTEGRITY_PLAY_SERVICES_OUTDATED: 'error',
  ERR_APP_INTEGRITY_PLAY_STORE_NOT_FOUND: 'error',
  ERR_APP_INTEGRITY_PLAY_STORE_OUTDATED: 'error',
  ERR_APP_INTEGRITY_PROVIDER_INVALID: 'error',
  ERR_APP_INTEGRITY_PROVIDER_NOT_PREPARED: 'error',
  ERR_APP_INTEGRITY_REQUEST_HASH_TOO_LONG: 'error',
  ERR_APP_INTEGRITY_TOO_MANY_REQUESTS: 'warning',
  ERR_APP_INTEGRITY_UNKNOWN: 'error',
} as const satisfies Record<PlayIntegrityErrorCode, 'warning' | 'error'>;

type PlayIntegrityTags =
  | { 'play_integrity.step': PlayIntegrityNativeStep }
  | {
      'play_integrity.step': PlayIntegrityNativeStep;
      'play_integrity.error_domain': typeof EXPO_APP_INTEGRITY_DOMAIN;
      'play_integrity.error_code': PlayIntegrityErrorCode;
    };

const PLAY_INTEGRITY_UNAVAILABLE_CODES: ReadonlySet<PlayIntegrityErrorCode> = new Set([
  'ERR_APP_INTEGRITY_API_NOT_AVAILABLE',
  'ERR_APP_INTEGRITY_APP_NOT_INSTALLED',
  'ERR_APP_INTEGRITY_APP_UID_MISMATCH',
  'ERR_APP_INTEGRITY_PLAY_SERVICES_NOT_FOUND',
  'ERR_APP_INTEGRITY_PLAY_STORE_NOT_FOUND',
]);

function recognizedErrorCode(error: unknown): PlayIntegrityErrorCode | undefined {
  const code = readAppIntegrityErrorCode(error);
  if (code === undefined) {
    return undefined;
  }
  const recognized = playIntegrityErrorCodeSchema.safeParse(code);
  return recognized.success ? recognized.data : undefined;
}

/** True when a Play Integrity rejection names the invalid provider code. */
export function isProviderInvalidPlayIntegrityError(error: unknown): boolean {
  return recognizedErrorCode(error) === 'ERR_APP_INTEGRITY_PROVIDER_INVALID';
}

/**
 * True when an Android Play Integrity failure indicates the device permanently lacks a usable
 * Play Services / Play Store integrity runtime (for example GrapheneOS or de-Googled Android),
 * distinct from transient network, server, or rate-limit errors.
 */
export function isPlayIntegrityUnavailableError(error: unknown): boolean {
  const code = recognizedErrorCode(error);
  return code !== undefined && PLAY_INTEGRITY_UNAVAILABLE_CODES.has(code);
}

/** The producer tags for one native Play Integrity rejection. */
function nativeTags(step: PlayIntegrityNativeStep, error: unknown): PlayIntegrityTags {
  const code = recognizedErrorCode(error);
  if (code !== undefined) {
    return {
      'play_integrity.step': step,
      'play_integrity.error_domain': EXPO_APP_INTEGRITY_DOMAIN,
      'play_integrity.error_code': code,
    };
  }
  // A rejection that named no known code is reported by step alone rather than
  // with a guessed or parsed string.
  return { 'play_integrity.step': step };
}

/**
 * Record a `PROVIDER_INVALID` replacement retry as a breadcrumb, never an
 * event: the prepared provider went stale and the one-shot replacement runs
 * next, explaining a follow-up failure event without filing a separate error
 * when the retry succeeds.
 */
export function recordPlayIntegrityRecoveryBreadcrumb(
  step: PlayIntegrityNativeStep,
  error: unknown
): void {
  addTelemetryBreadcrumb({
    category: 'auth',
    message: 'Play Integrity provider retry',
    level: 'warning',
    data: nativeTags(step, error),
  });
}

/**
 * File one failed Play Integrity step. The caller still owns the rejection:
 * this reports and returns, and every call site rethrows. Transient Google,
 * network, rate-limit, and cancellation codes file at warning level; every
 * other failure stays an error.
 */
export function reportPlayIntegrityFailure(step: PlayIntegrityNativeStep, error: unknown): void {
  const code = recognizedErrorCode(error);
  const level = code === undefined ? 'error' : PLAY_INTEGRITY_LEVELS[code];
  captureTelemetry({
    level,
    message: PLAY_INTEGRITY_EVENT_MESSAGE,
    tags: nativeTags(step, error),
  });
}

// Plain `z.object`, never `strictObject`: the scope's own tags are stripped
// from a diagnostic rather than turning it into an ordinary error event.
const playIntegrityTagsSchema = z.union([
  z.object({
    'play_integrity.step': z.enum(NATIVE_STEPS),
    'play_integrity.error_domain': z.literal(EXPO_APP_INTEGRITY_DOMAIN),
    'play_integrity.error_code': playIntegrityErrorCodeSchema,
  }),
  z.object({
    'play_integrity.step': z.enum(NATIVE_STEPS),
    'play_integrity.error_domain': z.undefined().optional(),
    'play_integrity.error_code': z.undefined().optional(),
  }),
]);

/** The diagnostic tags, or `null` when the tags are not a producer shape. */
function readPlayIntegrityTags(raw: unknown): Record<string, string> | null {
  const parsed = playIntegrityTagsSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const step = parsed.data['play_integrity.step'];
  const domain = parsed.data['play_integrity.error_domain'];
  const code = parsed.data['play_integrity.error_code'];
  return domain === undefined || code === undefined
    ? { 'play_integrity.step': step }
    : {
        'play_integrity.step': step,
        'play_integrity.error_domain': domain,
        'play_integrity.error_code': code,
      };
}

/**
 * True only for this app's diagnostic: the fixed message, never its tag set.
 */
export function isPlayIntegrityFailureEvent(event: unknown): boolean {
  return isFixedMessageEvent(event, PLAY_INTEGRITY_EVENT_MESSAGE);
}

/**
 * The event fields a projected diagnostic keeps beyond the shared identity
 * set: the validated tags.
 */
const KEPT_EVENT_FIELDS = { tags: true } satisfies Readonly<Record<string, true>>;

/**
 * The allowlisted view of a diagnostic. Returns `null` — dropping the event —
 * when its tags match no producer shape, so a malformed diagnostic is never
 * forwarded unprojected.
 */
export function projectPlayIntegrityFailureEvent<T>(event: T): T | null {
  return projectAllowlistedDiagnosticEvent(event, {
    message: PLAY_INTEGRITY_EVENT_MESSAGE,
    additionalFields: KEPT_EVENT_FIELDS,
    rewriteFields: fields => {
      const tags = readPlayIntegrityTags(fields.tags);
      return tags === null ? null : { tags };
    },
  });
}
