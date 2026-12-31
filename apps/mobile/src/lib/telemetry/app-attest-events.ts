/**
 * The App Attest failure diagnostic: its producer, the native error
 * classification, and the `beforeSend` projection that bounds what it carries.
 *
 * The projection exists because `scrubEvent` redacts values but keeps every
 * field the SDK attached. This event reports a native proof failure, so a key
 * id, challenge, token, header, breadcrumb or inherited identity would widen
 * what leaves the device without telling a reader anything more than the step
 * and the closed-set native error already do. The event is one fixed message
 * plus validated tags, and {@link projectAppAttestFailureEvent} keeps only that.
 *
 * Classification source, pinned `@expo/app-integrity@58.0.2`:
 * `ios/IntegrityModule.swift` wraps a `DCError` 1:1 into an
 * `ERR_APP_INTEGRITY_*` code, and `DCError.h` numbers the `NS_ERROR_ENUM`
 * cases UnknownSystemFailure 0, FeatureUnsupported 1, InvalidInput 2,
 * InvalidKey 3, ServerUnavailable 4. `ERR_APP_INTEGRITY_UNKNOWN` is the shared
 * `@unknown default` and the non-`DCError` fallback, so it stays the Expo
 * module's own domain, never a DeviceCheck code. No other string is classified
 * and no localized message is parsed.
 *
 * SDK-free and total, so the pure suites can import it under node vitest.
 */

import * as z from 'zod';

import {
  isFixedMessageEvent,
  projectAllowlistedDiagnosticEvent,
} from '@/lib/telemetry/allowlisted-diagnostic-event';
import { addTelemetryBreadcrumb, captureTelemetry } from '@/lib/telemetry/error-sink';

/** Fixed message: the projection's discriminator, so it is never templated. */
const APP_ATTEST_EVENT_MESSAGE = 'App Attest failure';

/** The pinned Expo module's own `AsyncFunction` names for the native steps. */
const NATIVE_STEPS = ['generateKey', 'attestKey', 'generateAssertion'] as const;

/** A failed native proof step. The token POST (`post`) is a JS transport step. */
type AppAttestNativeStep = (typeof NATIVE_STEPS)[number];

/** The exported `DCErrorDomain` symbol name. */
const DEVICE_CHECK_DOMAIN = 'DCErrorDomain';
/** Expo's fallback for a `DCError` case it does not name, and for a non-`DCError`. */
export const EXPO_APP_INTEGRITY_DOMAIN = 'expo_app_integrity';
/** This app's token POST transport, which never reaches DeviceCheck. */
const JS_TRANSPORT_DOMAIN = 'js_transport';

export const EXPO_APP_INTEGRITY_UNKNOWN_CODE = 'ERR_APP_INTEGRITY_UNKNOWN';

/** The one transport outcome each `post` code names. */
const POST_FAILURES = ['timeout', 'network'] as const;

type AppAttestPostFailure = (typeof POST_FAILURES)[number];

/** Pinned `DCError.code` values by Expo integrity code. */
const DEVICE_CHECK_ERROR_CODES = {
  ERR_APP_INTEGRITY_SYSTEM_FAILURE: 0,
  ERR_APP_INTEGRITY_FEATURE_UNSUPPORTED: 1,
  ERR_APP_INTEGRITY_INVALID_INPUT: 2,
  ERR_APP_INTEGRITY_INVALID_KEY: 3,
  ERR_APP_INTEGRITY_SERVER_UNAVAILABLE: 4,
} as const;

/**
 * The `DCError.code` value behind one Expo integrity code, or `undefined` when
 * the code names no `DCError`.
 */
function deviceCheckCodeFor(integrityCode: string): number | undefined {
  return Object.hasOwn(DEVICE_CHECK_ERROR_CODES, integrityCode)
    ? DEVICE_CHECK_ERROR_CODES[integrityCode as keyof typeof DEVICE_CHECK_ERROR_CODES]
    : undefined;
}

const integrityErrorSchema = z.object({ code: z.string() });

/** Read the string `code` field of an Expo app-integrity error, if present. */
export function readAppIntegrityErrorCode(error: unknown): string | undefined {
  const parsed = integrityErrorSchema.safeParse(error);
  return parsed.success ? parsed.data.code : undefined;
}

/** True when a native App Attest rejection names an unrecognized stored key. */
export function isInvalidKeyAppAttestError(error: unknown): boolean {
  return readAppIntegrityErrorCode(error) === 'ERR_APP_INTEGRITY_INVALID_KEY';
}

/** True when a native App Attest rejection names invalid input. */
export function isInvalidInputAppAttestError(error: unknown): boolean {
  return readAppIntegrityErrorCode(error) === 'ERR_APP_INTEGRITY_INVALID_INPUT';
}

type NativeAttestTags =
  | { 'app_attest.step': AppAttestNativeStep }
  | {
      'app_attest.step': AppAttestNativeStep;
      'app_attest.error_domain': typeof DEVICE_CHECK_DOMAIN;
      'app_attest.error_code': number;
    }
  | {
      'app_attest.step': AppAttestNativeStep;
      'app_attest.error_domain': typeof EXPO_APP_INTEGRITY_DOMAIN;
      'app_attest.error_code': typeof EXPO_APP_INTEGRITY_UNKNOWN_CODE;
    };

/** The producer tags for one native rejection. */
function nativeTags(step: AppAttestNativeStep, error: unknown): NativeAttestTags {
  const code = readAppIntegrityErrorCode(error);
  const deviceCheckCode = code === undefined ? undefined : deviceCheckCodeFor(code);
  if (deviceCheckCode !== undefined) {
    return {
      'app_attest.step': step,
      'app_attest.error_domain': DEVICE_CHECK_DOMAIN,
      'app_attest.error_code': deviceCheckCode,
    };
  }
  if (code === EXPO_APP_INTEGRITY_UNKNOWN_CODE) {
    return {
      'app_attest.step': step,
      'app_attest.error_domain': EXPO_APP_INTEGRITY_DOMAIN,
      'app_attest.error_code': EXPO_APP_INTEGRITY_UNKNOWN_CODE,
    };
  }
  // A rejection that named no known code is reported by step alone rather than
  // with a guessed or parsed one.
  return { 'app_attest.step': step };
}

/** True when a native rejection is Apple's transient server unavailability. */
function isServerUnavailable(error: unknown): boolean {
  const code = readAppIntegrityErrorCode(error);
  return (
    code !== undefined &&
    deviceCheckCodeFor(code) === DEVICE_CHECK_ERROR_CODES.ERR_APP_INTEGRITY_SERVER_UNAVAILABLE
  );
}

/**
 * Record a recovered App Attest key failure as a breadcrumb, never an event:
 * the stored key stopped resolving and a fresh key is attested instead, so
 * the failure explains a later event without opening an issue of its own. The
 * data carries only the step and the closed-set native error — never a key
 * id, a challenge, or a token.
 */
export function recordAppAttestRecoveryBreadcrumb(step: AppAttestNativeStep, error: unknown): void {
  addTelemetryBreadcrumb({
    category: 'auth',
    message: 'App Attest key recovery',
    level: 'warning',
    data: nativeTags(step, error),
  });
}

/**
 * File one failed native step. The caller still owns the rejection: this
 * reports and returns, and every call site rethrows. Apple's transient
 * server unavailability (`DCError` code 4) files at warning level; every
 * other failure stays an error.
 */
export function reportAppAttestFailure(step: AppAttestNativeStep, error: unknown): void {
  captureTelemetry({
    level: isServerUnavailable(error) ? 'warning' : 'error',
    message: APP_ATTEST_EVENT_MESSAGE,
    tags: nativeTags(step, error),
  });
}

/**
 * File one transport failure of an iOS token POST that carried Apple proof:
 * `timeout` for the app's own deadline, `network` for any other rejection
 * before the server answered. A server verdict is never reported here. A
 * transport failure is the network's state, not a proof defect, so it files
 * at warning level with the same fixed message and tags.
 */
export function reportAppAttestPostFailure(failure: AppAttestPostFailure): void {
  captureTelemetry({
    level: 'warning',
    message: APP_ATTEST_EVENT_MESSAGE,
    tags: {
      'app_attest.step': 'post',
      'app_attest.error_domain': JS_TRANSPORT_DOMAIN,
      'app_attest.error_code': failure,
    },
  });
}

// A plain `z.object`, never `strictObject`: the scope's own tags are stripped
// from a diagnostic rather than turning it into an ordinary error event. Each
// domain admits only its own code form, so a mixed pair matches no branch.
const appAttestTagsSchema = z.union([
  z.object({
    'app_attest.step': z.literal('post'),
    'app_attest.error_domain': z.literal(JS_TRANSPORT_DOMAIN),
    'app_attest.error_code': z.enum(POST_FAILURES),
  }),
  z.object({
    'app_attest.step': z.enum(NATIVE_STEPS),
    'app_attest.error_domain': z.literal(DEVICE_CHECK_DOMAIN),
    'app_attest.error_code': z.number().int().min(0).max(4),
  }),
  z.object({
    'app_attest.step': z.enum(NATIVE_STEPS),
    'app_attest.error_domain': z.literal(EXPO_APP_INTEGRITY_DOMAIN),
    'app_attest.error_code': z.literal(EXPO_APP_INTEGRITY_UNKNOWN_CODE),
  }),
  z.object({
    'app_attest.step': z.enum(NATIVE_STEPS),
    'app_attest.error_domain': z.undefined().optional(),
    'app_attest.error_code': z.undefined().optional(),
  }),
]);

/** The diagnostic tags, or `null` when the tags are not a producer shape. */
function readAppAttestTags(raw: unknown): Record<string, string | number> | null {
  const parsed = appAttestTagsSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const step = parsed.data['app_attest.step'];
  const domain = parsed.data['app_attest.error_domain'];
  const code = parsed.data['app_attest.error_code'];
  return domain === undefined || code === undefined
    ? { 'app_attest.step': step }
    : { 'app_attest.step': step, 'app_attest.error_domain': domain, 'app_attest.error_code': code };
}

/**
 * True only for this app's diagnostic: the fixed message, never its tag set.
 */
export function isAppAttestFailureEvent(event: unknown): boolean {
  return isFixedMessageEvent(event, APP_ATTEST_EVENT_MESSAGE);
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
export function projectAppAttestFailureEvent<T>(event: T): T | null {
  return projectAllowlistedDiagnosticEvent(event, {
    message: APP_ATTEST_EVENT_MESSAGE,
    additionalFields: KEPT_EVENT_FIELDS,
    rewriteFields: fields => {
      const tags = readAppAttestTags(fields.tags);
      return tags === null ? null : { tags };
    },
  });
}
