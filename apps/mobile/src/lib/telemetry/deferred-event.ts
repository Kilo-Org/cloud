import { trackEvent } from '@/lib/appsflyer';
import {
  allowsOptional,
  currentGeneration,
  subscribeToTelemetryGeneration,
} from '@/lib/telemetry/controller';

type DeferredEvent = {
  readonly name: string;
  readonly values: Record<string, string> | undefined;
  readonly generation: number;
};

let deferred: DeferredEvent | undefined = undefined;

// A cleared decision changes the generation: drop anything queued for the
// previous account before it can be emitted for a later one.
subscribeToTelemetryGeneration(() => {
  if (deferred && currentGeneration() !== deferred.generation) {
    deferred = undefined;
  }
});

/**
 * Emits an optional analytics event when the current decision already allows
 * optional analytics, and otherwise holds it until the consent gate starts
 * telemetry for the account whose sign-in produced it.
 */
export function deferEventUntilConsentDecision(
  name: string,
  values?: Record<string, string>
): void {
  deferred = { name, values, generation: currentGeneration() };
  if (allowsOptional()) {
    flushDeferredEvent();
  }
}

/**
 * Emits a held event when the current decision allows optional analytics and
 * belongs to the sign-in that queued it. Called once the consent gate has
 * started the client; a decision that denies optional analytics discards it.
 */
export function flushDeferredEvent(): void {
  const event = deferred;
  if (!event) {
    return;
  }
  deferred = undefined;
  if (currentGeneration() !== event.generation || !allowsOptional()) {
    return;
  }
  trackEvent(event.name, event.values);
}

/**
 * Drops a held event when the consent gate settles with optional analytics
 * denied, so it cannot be emitted if the account later opts in.
 */
export function discardDeferredEvent(): void {
  deferred = undefined;
}
