import {
  captureTelemetry,
  type TelemetryEvent,
  truncateComponentStack,
} from '@/lib/telemetry/error-sink';
import { errorFingerprintParts } from '@/lib/telemetry/sentry-scrub';

type BoundaryErrorReport = {
  error: unknown;
  componentStack: string | null | undefined;
  subsystem: string;
  operation: string;
};

/**
 * Report a React class error boundary's catch through the shared telemetry
 * sink with the boundary's subsystem/operation tags and a component stack, so
 * the boundary crash is not lost to Sentry's global handler. Never throws into
 * the render path.
 */
export function captureBoundaryError({
  error,
  componentStack,
  subsystem,
  operation,
}: BoundaryErrorReport): void {
  try {
    const trimmedStack = componentStack?.trim() ?? '';
    const event: TelemetryEvent = {
      level: 'error',
      error,
      tags: {
        'error.subsystem': subsystem,
        'error.operation': operation,
      },
      fingerprint: [subsystem, operation, ...errorFingerprintParts(error)],
    };
    if (trimmedStack.length > 0) {
      event.extra = { componentStack: truncateComponentStack(trimmedStack) };
    }
    captureTelemetry(event);
  } catch {
    // Telemetry must never throw into the render path.
  }
}
