/**
 * The roster refresh-storm diagnostic: its fixed event name, the report call,
 * and the `beforeSend` projection that keeps only its allowlisted fields.
 *
 * The event summarizes one batch of roster refresh triggers, so it must not
 * inherit the scope's identity, tags, contexts, breadcrumbs or request data.
 * The projection exists because the general scrubber redacts values but keeps
 * the fields the SDK attached, including `user`. The event therefore carries
 * the fixed message, the fixed fingerprint, and the validated count fields
 * only: no user, organization or session identifier.
 *
 * SDK-free and total, so the pure suites can import it under node vitest.
 */

import * as z from 'zod';

import {
  isFixedMessageEvent,
  projectAllowlistedDiagnosticEvent,
} from '@/lib/telemetry/allowlisted-diagnostic-event';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

/** Fixed message: the projection's discriminator, so it is never templated. */
const ACTIVE_SESSIONS_STORM_MESSAGE = 'Active sessions refresh storm';

/** Fixed fingerprint, so every storm is one countable event family. */
const STORM_FINGERPRINT = ['active-sessions-refresh-storm'] as const;

/** The fixed reason schema of the line; a reason absent from a storm is 0. */
export type ActiveSessionsStormReason =
  | 'enrichment'
  | 'cli-connected'
  | 'cli-disconnected'
  | 'reconnect'
  | 'manual'
  | 'foreground'
  | 'reconcile';

export type ActiveSessionsStormReasonCounts = {
  enrichment: number;
  'cli-connected': number;
  'cli-disconnected': number;
  reconnect: number;
  manual: number;
  foreground: number;
  reconcile: number;
};

export type ActiveSessionsStormReport = {
  /** Refresh triggers the batch held. */
  triggers: number;
  /** Triggers the batch collapsed into fewer reads. */
  coalesced: number;
  /** Reads that replaced a predecessor (0 or 1 for one read start). */
  replacements: number;
  reasons: ActiveSessionsStormReasonCounts;
};

const countSchema = z.number().int().nonnegative();

/**
 * Build the fixed reason counts from a per-reason lookup. One owner for the
 * schema, so the reporter and the projection cannot drift apart.
 */
export function buildActiveSessionsStormReasons(
  countFor: (reason: ActiveSessionsStormReason) => number
): ActiveSessionsStormReasonCounts {
  return {
    enrichment: countFor('enrichment'),
    'cli-connected': countFor('cli-connected'),
    'cli-disconnected': countFor('cli-disconnected'),
    reconnect: countFor('reconnect'),
    manual: countFor('manual'),
    foreground: countFor('foreground'),
    reconcile: countFor('reconcile'),
  };
}

// A plain `z.object`, never `strictObject`: scope-added extra keys are
// stripped from the diagnostic rather than turning it into an ordinary event.
const stormExtraSchema = z.object({
  triggers: countSchema,
  coalesced: countSchema,
  replacements: countSchema,
  reasons: z.object({
    enrichment: countSchema,
    'cli-connected': countSchema,
    'cli-disconnected': countSchema,
    reconnect: countSchema,
    manual: countSchema,
    foreground: countSchema,
    reconcile: countSchema,
  }),
});

/** File one storm summary through the app's telemetry sink. */
export function reportActiveSessionsRefreshStorm(report: ActiveSessionsStormReport): void {
  captureTelemetry({
    level: 'warning',
    message: ACTIVE_SESSIONS_STORM_MESSAGE,
    captureAsEvent: true,
    fingerprint: STORM_FINGERPRINT,
    extra: {
      triggers: report.triggers,
      coalesced: report.coalesced,
      replacements: report.replacements,
      reasons: { ...report.reasons },
    },
  });
}

/**
 * True only for this app's diagnostic: the fixed message, never its field set.
 */
export function isActiveSessionsStormEvent(event: unknown): boolean {
  return isFixedMessageEvent(event, ACTIVE_SESSIONS_STORM_MESSAGE);
}

/**
 * The event fields a projected diagnostic keeps beyond the shared identity
 * set: the fixed fingerprint and the validated counts.
 */
const KEPT_EVENT_FIELDS = {
  fingerprint: true,
  extra: true,
} satisfies Readonly<Record<string, true>>;

/**
 * The allowlisted view of a storm summary. Returns `null` — dropping the
 * event — when its counts do not match the producer shape, so a malformed
 * diagnostic is never forwarded unprojected.
 */
export function projectActiveSessionsStormEvent<T>(event: T): T | null {
  return projectAllowlistedDiagnosticEvent(event, {
    message: ACTIVE_SESSIONS_STORM_MESSAGE,
    additionalFields: KEPT_EVENT_FIELDS,
    rewriteFields: fields => {
      const extra = stormExtraSchema.safeParse(fields.extra);
      return extra.success ? { extra: extra.data } : null;
    },
  });
}
