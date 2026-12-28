/**
 * Transport-neutral telemetry sink.
 *
 * The real Sentry adapter is installed later via {@link setTelemetrySink}; this
 * module must stay free of `@sentry/react-native` so node vitest suites can
 * import it (the RN SDK does not parse under vitest/rolldown). Every function
 * wraps its body: telemetry must never throw into app code.
 */

import { z } from 'zod';

type TelemetryLevel = 'warning' | 'error';

export type TelemetryEvent = {
  error?: unknown;
  message?: string;
  /**
   * Send a message as a plain event with no synthetic exception. Use it for a
   * diagnostic whose body is complete by itself: a message capture attaches a
   * stack-based exception, and the error-screenshot integration then attaches
   * the current screen to the hint. Defaults to a message capture.
   */
  captureAsEvent?: boolean;
  level: TelemetryLevel;
  tags?: Record<string, string | number | boolean>;
  contexts?: Record<string, Record<string, unknown>>;
  extra?: Record<string, unknown>;
  fingerprint?: readonly string[];
};

/**
 * Property a domain error uses to declare its own telemetry. The React Query
 * reporters read it so a typed error is filed under its subsystem's stable
 * fingerprint, tags and level instead of the catch-all `app-error` one.
 */
export const TELEMETRY_DESCRIPTION_KEY = 'kiloTelemetry';

// The self-description a typed domain error carries. Validated before use so a
// hostile or half-built value can never reach the Sentry options. This schema
// is the single source of truth for both validation and the exported type.
export const TelemetryDescriptionSchema = z.looseObject({
  fingerprint: z.array(z.string()).min(1).readonly(),
  /** Defaults to `error`. An expected, recoverable outcome declares `warning`. */
  level: z.enum(['warning', 'error']).optional(),
  /**
   * `none` keeps the query and mutation reporters quiet: the network layer
   * already recorded this answer (an error-status response, or a transport
   * failure it keeps as a breadcrumb), so a second record here would duplicate
   * it. Defaults to `event`.
   */
  report: z.enum(['event', 'none']).optional(),
  tags: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  contexts: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

export type TelemetryDescription = z.infer<typeof TelemetryDescriptionSchema>;

/**
 * Cap the React component stack before it rides in `extra`: a pathological
 * render tree must not bloat the telemetry event.
 */
const MAX_COMPONENT_STACK_LENGTH = 2000;

/** Truncate a React component stack to the telemetry size cap. */
export function truncateComponentStack(componentStack: string): string {
  if (componentStack.length <= MAX_COMPONENT_STACK_LENGTH) {
    return componentStack;
  }
  return `${componentStack.slice(0, MAX_COMPONENT_STACK_LENGTH)}…`;
}

export type TelemetrySink = (event: TelemetryEvent) => void;

let sink: TelemetrySink | null = null;

/** Install the active sink, or detach with `null`. */
export function setTelemetrySink(next: TelemetrySink | null): void {
  sink = next;
}

/**
 * Route one event to the installed sink. No-op until a sink is installed, and
 * a throwing sink is swallowed so it can never break a caller.
 */
export function captureTelemetry(event: TelemetryEvent): void {
  const current = sink;
  if (current === null) {
    return;
  }
  try {
    current(event);
  } catch {
    // Intentionally swallowed; the invariant is stated in the module docblock.
  }
}

/**
 * A diagnostic trail entry. It rides on the next captured event and is never
 * an event of its own: use it for an expected condition (a device without
 * network) that explains a later failure but is not a defect.
 */
export type TelemetryBreadcrumb = {
  category: string;
  message: string;
  level: TelemetryLevel;
  data?: Record<string, string | number | boolean>;
};

export type BreadcrumbSink = (breadcrumb: TelemetryBreadcrumb) => void;

let breadcrumbSink: BreadcrumbSink | null = null;

/** Install the active breadcrumb sink, or detach with `null`. */
export function setBreadcrumbSink(next: BreadcrumbSink | null): void {
  breadcrumbSink = next;
}

/**
 * Route one breadcrumb to the installed sink. No-op until a sink is
 * installed, and a throwing sink is swallowed so it can never break a caller.
 */
export function addTelemetryBreadcrumb(breadcrumb: TelemetryBreadcrumb): void {
  const current = breadcrumbSink;
  if (current === null) {
    return;
  }
  try {
    current(breadcrumb);
  } catch {
    // Intentionally swallowed; the invariant is stated in the module docblock.
  }
}
