import { describe, expect, it, vi } from 'vitest';

import { type DedupeIntegrationLike, stormAwareDedupe } from '@/lib/telemetry/sentry-storm-dedupe';

const STORM_MESSAGE = 'Active sessions refresh storm';

/** A base that drops every event equal to the one before it, like Dedupe. */
function makeBase() {
  let previous: Record<string, unknown> | undefined = undefined;
  const processEvent = vi.fn(
    (
      event: Record<string, unknown>,
      _hint: unknown,
      _client: unknown
    ): Record<string, unknown> | null => {
      const duplicate =
        previous !== undefined && JSON.stringify(previous) === JSON.stringify(event);
      previous = event;
      return duplicate ? null : event;
    }
  );
  return { base: { name: 'Dedupe', processEvent } satisfies DedupeIntegrationLike, processEvent };
}

function storm(extra: Record<string, unknown>) {
  return { message: STORM_MESSAGE, fingerprint: ['active-sessions-refresh-storm'], extra };
}

describe('stormAwareDedupe', () => {
  it('lets two consecutive storms through and never offers them to the base', () => {
    const { base, processEvent } = makeBase();
    const integration = stormAwareDedupe(base);

    const first = storm({ triggers: 150 });
    const second = storm({ triggers: 3 });
    expect(integration.processEvent(first, {}, undefined)).toBe(first);
    expect(integration.processEvent(second, {}, undefined)).toBe(second);
    expect(processEvent).not.toHaveBeenCalled();
  });

  it('keeps normal deduplication for every other event', () => {
    const { base } = makeBase();
    const integration = stormAwareDedupe(base);

    const error = { message: 'boom' };
    expect(integration.processEvent(error, {}, undefined)).toBe(error);
    expect(integration.processEvent({ message: 'boom' }, {}, undefined)).toBeNull();
  });

  it('keeps the base name and setup', () => {
    const setupOnce = vi.fn();
    const integration = stormAwareDedupe({ name: 'Dedupe', setupOnce });

    expect(integration.name).toBe('Dedupe');
    expect(integration.setupOnce).toBe(setupOnce);
  });
});
