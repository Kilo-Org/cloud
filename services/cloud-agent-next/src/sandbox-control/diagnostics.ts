import { logger } from '../logger.js';

export type ControlDiagnosticFields = Record<string, string | number | boolean | null | undefined>;
type ControlDiagnosticOptions = {
  coalesceIdentity?: string;
  coalesceIgnoredFields?: readonly string[];
};

export const CONTROL_DIAGNOSTIC_COALESCE_LIMIT = 128;

// Single owner for the diagnostic string shape. `logControlDiagnostic` keeps a
// string only when it is at most this many allowed charset characters; callers
// that pre-format a bounded field (for example `packSessionReport`) must use the
// same two exports so the join cannot be silently redacted.
export const CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH = 128;
export const CONTROL_DIAGNOSTIC_STRING_CHARSET = /^[a-zA-Z0-9_.:-]+$/;
const coalescedDiagnostics = new Map<
  string,
  { fields: ControlDiagnosticFields; stableFields: string; occurrences: number }
>();

const EVENT_TYPES = new Set([
  'sandbox.ready',
  'sandbox.heartbeat',
  'session.event',
  'session.preparing',
  'session.message.outcome',
  'session.status',
  'session.updated',
  'session.created',
  'session.deleted',
  'session.error',
  'session.idle',
  'session.turn.close',
  'message.updated',
  'message.removed',
  'message.part.updated',
  'message.part.delta',
  'message.part.removed',
  'question.asked',
  'question.replied',
  'question.rejected',
  'permission.asked',
  'permission.replied',
]);

const CAUSES = new Set([
  'idle',
  'heartbeat_expired',
  'kilo_unhealthy',
  'control_replaced',
  'control_disconnected',
  'session_delivery_failed',
  'environment_failed',
  'environment_stopped',
  'provider_unknown',
  'runtime_unhealthy',
  'preparation_interrupted',
  'preparation_timeout',
  'attach_exhausted',
  'prompt_exhausted',
  'credential_containment_unavailable',
  'demand',
  'sandbox_create_failed',
  'terminal',
  'failed',
  'recovered',
  'hello',
  'instance confirmed',
  'stop attempt',
  'stop retries exhausted',
  'observe:active',
  'observe:terminal',
  'observe:unknown',
]);

export function diagnosticEventType(value: string): string {
  return EVENT_TYPES.has(value) ? value : 'other';
}

export function sanitizeDiagnosticToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);
}

export function diagnosticCause(value: string): string {
  return CAUSES.has(value) ? value.replaceAll(' ', '_') : 'other';
}

const DELTA_PROGRESS_EVENTS = new Set(['socket_frame_received']);

export function logControlDiagnostic(
  event: string,
  fields: ControlDiagnosticFields,
  level: 'info' | 'warn' | 'error' = 'info',
  options?: ControlDiagnosticOptions
): void {
  try {
    if (
      level === 'info' &&
      fields.eventType === 'message.part.delta' &&
      (DELTA_PROGRESS_EVENTS.has(event) ||
        (event === 'forward_run' && fields.result === 'delivered' && fields.applied === true) ||
        (event === 'session_event_result' && fields.applied === true))
    ) {
      return;
    }
    const bounded: ControlDiagnosticFields = {};
    for (const [key, value] of Object.entries(fields).slice(0, 48)) {
      if (!/^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(key)) continue;
      if (typeof value === 'string') {
        bounded[key] =
          value.length <= CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH &&
          CONTROL_DIAGNOSTIC_STRING_CHARSET.test(value)
            ? value
            : 'redacted';
      } else if (typeof value === 'number') {
        bounded[key] = Number.isFinite(value)
          ? Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, value))
          : null;
      } else if (typeof value === 'boolean' || value === null) {
        bounded[key] = value;
      }
    }
    const emit = (diagnosticFields: ControlDiagnosticFields) => {
      const scoped = logger.withFields({
        ...diagnosticFields,
        logTag: 'sandbox_control',
        diagnosticEvent: /^[a-z_][a-z0-9_]{0,63}$/.test(event) ? event : 'unknown',
      });
      scoped[level]('Sandbox control diagnostic');
    };
    if (!options?.coalesceIdentity) {
      emit(bounded);
      return;
    }
    const ignored = new Set(options.coalesceIgnoredFields);
    const stableFields = JSON.stringify(
      Object.entries(bounded)
        .filter(([key]) => key !== 'durationMs' && key !== 'occurrences' && !ignored.has(key))
        .sort(([left], [right]) => left.localeCompare(right))
    );
    const previous = coalescedDiagnostics.get(options.coalesceIdentity);
    if (previous?.stableFields === stableFields) {
      previous.occurrences = Math.min(Number.MAX_SAFE_INTEGER, previous.occurrences + 1);
      return;
    }
    if (previous) emit({ ...previous.fields, occurrences: previous.occurrences });
    else if (coalescedDiagnostics.size >= CONTROL_DIAGNOSTIC_COALESCE_LIMIT) {
      const oldest = coalescedDiagnostics.keys().next().value;
      if (oldest !== undefined) coalescedDiagnostics.delete(oldest);
    }
    coalescedDiagnostics.set(options.coalesceIdentity, {
      fields: bounded,
      stableFields,
      occurrences: 1,
    });
    emit(bounded);
  } catch {
    return;
  }
}

/** Which Durable Object wrote an alarm, named as logpush reports its entrypoint. */
export type AlarmEntrypoint = 'SandboxControl' | 'SandboxSession';

/**
 * One line per alarm write that changes the instant. A logpush alarm record
 * carries the entrypoint and `Event.ScheduledTimeMs`, but no Durable Object
 * identity, and a canceled delivery runs no handler code, so without this line
 * a canceled delivery cannot be attributed to its object. `replacedAt` is the
 * instant the write replaced: when that delivery is already due the runtime
 * cancels it, and `replacedAt` equals the canceled record's scheduled instant.
 * That match names a candidate, because the record carries no identity itself.
 * `source` separates the constructor path from a task.
 */
export function logAlarmSchedule(fields: {
  entrypoint: AlarmEntrypoint;
  /** The Durable Object name: the sandbox id, or the session id from the DO name. */
  objectName: string;
  source: 'cold_start' | 'arm';
  alarmAt: number;
  replacedAt: number | null;
}): void {
  logControlDiagnostic('alarm_schedule', {
    entrypoint: fields.entrypoint,
    objectName: fields.objectName,
    source: fields.source,
    alarmAt: fields.alarmAt,
    replacedAt: fields.replacedAt,
  });
}

export function diagnosticConnection(
  identity?: {
    connectionId: string;
    wrapperInstanceId?: string;
  } | null
): ControlDiagnosticFields {
  return {
    connectionId: identity?.connectionId,
    wrapperInstanceId: identity?.wrapperInstanceId,
  };
}
