/**
 * Keep Sentry's default duplicate filter for every event except the roster
 * refresh-storm diagnostic.
 *
 * The default `Dedupe` integration drops a consecutive event with the same
 * message, fingerprint and stack. A storm event has a fixed message and a fixed
 * fingerprint on purpose, so two consecutive storms with different reason
 * counts look like duplicates and the second is discarded before `beforeSend`.
 * This wrapper passes storm events through untouched and delegates every other
 * event to the base integration, so normal deduplication is unchanged. A storm
 * event is not remembered as the previous event either.
 *
 * SDK-free and total, so the node suites can test it.
 */

import { isActiveSessionsStormEvent } from '@/lib/telemetry/active-sessions-storm';

type EventLike = Record<string, unknown>;

export type DedupeIntegrationLike = {
  name: string;
  setupOnce?: () => void;
  processEvent?: (event: EventLike, hint: unknown, client: unknown) => EventLike | null;
};

/** Wrap a Dedupe integration so the storm diagnostic is never deduplicated. */
export function stormAwareDedupe<T extends DedupeIntegrationLike>(base: T): T {
  return {
    ...base,
    processEvent(event, hint, client) {
      if (isActiveSessionsStormEvent(event)) {
        return event;
      }
      return base.processEvent === undefined ? event : base.processEvent(event, hint, client);
    },
  };
}
