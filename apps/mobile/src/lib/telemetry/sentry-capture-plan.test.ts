import { describe, expect, it } from 'vitest';

import { planSentryCapture } from '@/lib/telemetry/sentry-capture-plan';

describe('planSentryCapture', () => {
  it('sends the storm diagnostic as a plain event with no synthetic exception', () => {
    const plan = planSentryCapture({
      level: 'warning',
      message: 'Active sessions refresh storm',
      captureAsEvent: true,
      fingerprint: ['active-sessions-refresh-storm'],
      extra: { triggers: 150, coalesced: 149, replacements: 1, reasons: {} },
    });

    expect(plan).toEqual({
      kind: 'event',
      event: {
        message: 'Active sessions refresh storm',
        level: 'warning',
        tags: undefined,
        contexts: undefined,
        extra: { triggers: 150, coalesced: 149, replacements: 1, reasons: {} },
        fingerprint: ['active-sessions-refresh-storm'],
      },
    });
    expect(plan).not.toHaveProperty('error');
  });

  it('keeps an error on the exception path', () => {
    const error = new Error('boom');

    expect(planSentryCapture({ error, level: 'error' })).toMatchObject({
      kind: 'exception',
      error,
    });
  });

  it('keeps an ordinary message on the message path', () => {
    expect(planSentryCapture({ level: 'warning', message: 'something happened' })).toEqual({
      kind: 'message',
      message: 'something happened',
      options: { level: 'warning' },
    });
  });

  it('names an unnamed message', () => {
    expect(planSentryCapture({ level: 'error' })).toMatchObject({
      kind: 'message',
      message: 'Telemetry event',
    });
  });
});
