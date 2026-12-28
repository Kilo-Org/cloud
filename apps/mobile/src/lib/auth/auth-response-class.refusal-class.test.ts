import { afterEach, describe, expect, it } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  claimAuthTerminalFailureReport,
  hasCurrentEpochRefreshTerminalReport,
  reportAuthTerminalFailure,
  resetAuthTerminalReports,
} from '@/lib/auth/auth-response-class';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';

const refreshRoute = '/api/auth/native/refresh';

afterEach(() => {
  setTelemetrySink(null);
  setBreadcrumbSink(null);
  resetAuthTerminalReports();
});

describe('terminal refusal classes and epoch scope', () => {
  it('reports each terminal failure once, not once per retry, and repeats leave breadcrumbs', () => {
    const events: TelemetryEvent[] = [];
    const breadcrumbs: TelemetryBreadcrumb[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });

    reportAuthTerminalFailure('/api/auth/native/token', 401);
    reportAuthTerminalFailure('/api/auth/native/token', 401);
    reportAuthTerminalFailure('/api/auth/native/token', 401);

    expect(events).toHaveLength(1);
    expect(events[0]?.fingerprint).toEqual(['auth-terminal', '/api/auth/native/token', '401']);
    expect(breadcrumbs).toHaveLength(2);
    expect(breadcrumbs[0]).toMatchObject({
      category: 'auth',
      data: { 'auth.route': '/api/auth/native/token', 'http.status': 401 },
    });
    setBreadcrumbSink(null);
  });

  it('tells the refresh route 401 refusals apart instead of spending one slot', () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });

    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'INVALID_REFRESH_TOKEN' } });
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'INVALID_REFRESH_TOKEN' } });
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'SESSION_REVOKED' } });
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'USER_BLOCKED' } });

    // An ordinary expiry must never spend the report a revocation or block
    // owes; a repeat of one class still collapses into its own event.
    expect(events.map(event => event.tags?.['auth.refusal'])).toEqual([
      'invalid_refresh_token',
      'session_revoked',
      'user_blocked',
    ]);
  });

  it('files the same refusal again in a new auth epoch', () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });

    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'INVALID_REFRESH_TOKEN' } });
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'INVALID_REFRESH_TOKEN' } });
    bumpAuthEpoch();
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'INVALID_REFRESH_TOKEN' } });

    // The second sign-in is a new session: its refusal is a new event.
    expect(events).toHaveLength(2);
  });

  it('never collapses a refusal it cannot classify', () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });

    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'SOMETHING_NEW' } });
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'SOMETHING_NEW' } });
    reportAuthTerminalFailure(refreshRoute, 401);

    // An unknown cause records no claim, so it can neither hide a later known
    // refusal nor be hidden by one.
    expect(events).toHaveLength(3);
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'USER_BLOCKED' } });
    expect(events).toHaveLength(4);
    expect(events[3]?.tags?.['auth.refusal']).toBe('user_blocked');
  });

  it('keeps a 403 whose code it cannot name unclaimed', () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });

    reportAuthTerminalFailure('/api/auth/native/token', 403);
    reportAuthTerminalFailure('/api/auth/native/token', 403);
    reportAuthTerminalFailure('/api/auth/native/token', 403, { code: 'SOMETHING_NEW' });
    reportAuthTerminalFailure('/api/auth/native/token', 403, { code: 'SOMETHING_NEW' });
    // An inherited `Object` key is not a class: it must never become the tag
    // value or spend the slot a second identical refusal would need.
    reportAuthTerminalFailure('/api/auth/native/token', 403, { code: 'constructor' });
    reportAuthTerminalFailure('/api/auth/native/token', 403, { code: 'constructor' });

    // A bodyless or unrecognized 403 names no bounded class: it keeps its
    // event instead of spending a slot another refusal may need.
    expect(events).toHaveLength(6);
    expect(events.map(event => event.tags?.['auth.refusal'])).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('tells an attempt route 403 refusals apart by their server code', () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });

    reportAuthTerminalFailure('/api/auth/native/token', 403, { code: 'BLOCKED' });
    reportAuthTerminalFailure('/api/auth/native/token', 403, { code: 'ADMISSION_REQUIRED' });
    // Each class repeats into its own single event.
    reportAuthTerminalFailure('/api/auth/native/token', 403, { code: 'ADMISSION_REQUIRED' });

    expect(events.map(event => event.tags?.['auth.refusal'])).toEqual([
      'attempt_blocked',
      'admission_required',
    ]);
    expect(events.map(event => event.level)).toEqual(['error', 'error']);
  });

  it('reports whether this epoch filed a refresh terminal event', () => {
    expect(hasCurrentEpochRefreshTerminalReport()).toBe(false);

    reportAuthTerminalFailure('/api/auth/native/token', 401);
    // An attempt-route refusal is not the refused refresh that ends a session.
    expect(hasCurrentEpochRefreshTerminalReport()).toBe(false);

    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'SESSION_REVOKED' } });
    expect(hasCurrentEpochRefreshTerminalReport()).toBe(true);

    bumpAuthEpoch();
    expect(hasCurrentEpochRefreshTerminalReport()).toBe(false);
  });

  it('claims the first report of a refusal class and refuses every repeat', () => {
    resetAuthTerminalReports();
    expect(
      claimAuthTerminalFailureReport(refreshRoute, 401, { body: { error: 'SESSION_REVOKED' } })
    ).toBe(true);
    expect(
      claimAuthTerminalFailureReport(refreshRoute, 401, { body: { error: 'SESSION_REVOKED' } })
    ).toBe(false);
    // A different class of the same route and status is a different refusal.
    expect(
      claimAuthTerminalFailureReport(refreshRoute, 401, { body: { error: 'USER_BLOCKED' } })
    ).toBe(true);
    expect(claimAuthTerminalFailureReport('/api/auth/native/token', 401)).toBe(true);
    // An unclassifiable answer is always claimable: it keeps its event.
    expect(claimAuthTerminalFailureReport(refreshRoute, 401)).toBe(true);
    expect(claimAuthTerminalFailureReport(refreshRoute, 401)).toBe(true);
  });

  it('lets a claim spend the report, so a later report of it files only a breadcrumb', () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    resetAuthTerminalReports();

    expect(
      claimAuthTerminalFailureReport(refreshRoute, 401, { body: { error: 'SESSION_REVOKED' } })
    ).toBe(true);
    reportAuthTerminalFailure(refreshRoute, 401, { body: { error: 'SESSION_REVOKED' } });

    expect(events).toHaveLength(0);
  });

  it('keeps filing a 403 error event when the refusal rides in answer.body', () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    resetAuthTerminalReports();

    reportAuthTerminalFailure(refreshRoute, 403, { body: { error: 'SESSION_REVOKED' } });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'error',
      fingerprint: ['auth-terminal', refreshRoute, '403'],
    });
  });
});
