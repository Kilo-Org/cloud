import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { errorFingerprintParts } from '@/lib/telemetry/sentry-scrub';

/**
 * Cap the React component stack before it rides in `extra`: a pathological
 * render tree must not bloat the telemetry event.
 */
const MAX_COMPONENT_STACK_LENGTH = 2000;

/** Truncate a React component stack to the telemetry size cap. */
function truncateComponentStack(componentStack: string): string {
  if (componentStack.length <= MAX_COMPONENT_STACK_LENGTH) {
    return componentStack;
  }
  return `${componentStack.slice(0, MAX_COMPONENT_STACK_LENGTH)}…`;
}

/** Inputs identifying where a render-error boundary caught a crash. */
export type RenderBoundaryContext = {
  componentStack: string | null | undefined;
  subsystem: string;
  operation: string;
};

/**
 * Report a crash caught by a class-based render-error boundary. A boundary
 * stops the error from reaching Sentry's global handler, so this is the only
 * telemetry the crash produces. Never throws into the render path.
 */
export function reportRenderBoundaryError(error: unknown, context: RenderBoundaryContext): void {
  try {
    const { componentStack, subsystem, operation } = context;
    const trimmedStack = componentStack?.trim() ?? '';
    captureTelemetry({
      level: 'error',
      error,
      tags: {
        'error.subsystem': subsystem,
        'error.operation': operation,
      },
      ...(trimmedStack.length > 0
        ? { extra: { componentStack: truncateComponentStack(trimmedStack) } }
        : {}),
      fingerprint: [subsystem, operation, ...errorFingerprintParts(error)],
    });
  } catch {
    // Telemetry must never throw into the render path.
  }
}
