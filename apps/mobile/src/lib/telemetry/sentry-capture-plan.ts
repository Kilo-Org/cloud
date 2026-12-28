/**
 * The transport decision for one telemetry event, kept free of the Sentry SDK
 * so the node suites can test it.
 *
 * A message captured with `captureMessage` gets a synthetic, stack-based
 * exception. The React Native error-screenshot integration attaches the current
 * screen to any event that has an exception, before `beforeSend` runs, so a
 * diagnostic that must stay counts-only is captured as a plain event instead.
 * Dedupe still applies to a plain event; see `sentry-storm-dedupe.ts`.
 */

import { type TelemetryEvent } from '@/lib/telemetry/error-sink';

type SentryCaptureOptions = {
  level: TelemetryEvent['level'];
  tags?: TelemetryEvent['tags'];
  contexts?: TelemetryEvent['contexts'];
  extra?: TelemetryEvent['extra'];
  fingerprint?: string[];
};

export type SentryCapturePlan =
  | { kind: 'exception'; error: unknown; options: SentryCaptureOptions }
  | { kind: 'event'; event: SentryCaptureOptions & { message?: string } }
  | { kind: 'message'; message: string; options: SentryCaptureOptions };

/** Map one telemetry event to the one Sentry capture call it uses. */
export function planSentryCapture(event: TelemetryEvent): SentryCapturePlan {
  const options: SentryCaptureOptions = {
    level: event.level,
    tags: event.tags,
    contexts: event.contexts,
    extra: event.extra,
    // Sentry's CaptureContext wants a mutable `string[]`; TelemetryEvent's
    // fingerprint is readonly, so copy it.
    fingerprint: event.fingerprint === undefined ? undefined : [...event.fingerprint],
  };
  if (event.error !== undefined) {
    return { kind: 'exception', error: event.error, options };
  }
  if (event.captureAsEvent === true) {
    return { kind: 'event', event: { message: event.message, ...options } };
  }
  return { kind: 'message', message: event.message ?? 'Telemetry event', options };
}
