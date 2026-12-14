import { afterEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  hasCurrentEpochRefreshTerminalReport,
  reportAuthTerminalFailure,
  resetAuthTerminalReports,
} from '@/lib/auth/auth-response-class';
import { reportAuthBranch } from '@/lib/auth/sign-out-telemetry';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';

const REFRESH = '/api/auth/native/refresh';

afterEach(() => {
  setTelemetrySink(null);
  setBreadcrumbSink(null);
  resetAuthTerminalReports();
});

function installSinks() {
  const events = vi.fn<(event: TelemetryEvent) => void>();
  const breadcrumbs = vi.fn<(breadcrumb: TelemetryBreadcrumb) => void>();
  setTelemetrySink(events);
  setBreadcrumbSink(breadcrumbs);
  return { events, breadcrumbs };
}

describe('reportAuthBranch', () => {
  it('files a session no credential can renew under its cause and branch', () => {
    const { events, breadcrumbs } = installSinks();

    reportAuthBranch({ cause: 'session_unrenewable' });

    expect(events).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledWith({
      level: 'warning',
      error: new Error('Auth branch: session_unrenewable (refresh_token_absent)'),
      tags: {
        'auth.cause': 'session_unrenewable',
        'auth.branch': 'refresh_token_absent',
      },
      fingerprint: ['auth-branch', 'session_unrenewable', 'refresh_token_absent'],
    });
    expect(breadcrumbs).not.toHaveBeenCalled();
  });

  it('records an ended session as a breadcrumb once its refused refresh filed the epoch terminal event', () => {
    const { events, breadcrumbs } = installSinks();
    reportAuthTerminalFailure(REFRESH, 401, { body: { error: 'INVALID_REFRESH_TOKEN' } });

    reportAuthBranch({ cause: 'session_ended' });

    expect(events).toHaveBeenCalledTimes(1);
    expect(events.mock.calls[0]?.[0].fingerprint).toEqual(['auth-terminal', REFRESH, '401']);
    expect(breadcrumbs).toHaveBeenCalledTimes(1);
    expect(breadcrumbs).toHaveBeenCalledWith({
      category: 'auth',
      message: 'auth branch',
      level: 'warning',
      data: { 'auth.cause': 'session_ended', 'auth.branch': 'uts_grant_refused' },
    });
  });

  it('keeps the session_ended event when this epoch has no terminal report', () => {
    const { events, breadcrumbs } = installSinks();

    reportAuthBranch({ cause: 'session_ended' });

    expect(breadcrumbs).not.toHaveBeenCalled();
    expect(events).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledWith({
      level: 'warning',
      error: new Error('Auth branch: session_ended (uts_grant_refused)'),
      tags: { 'auth.cause': 'session_ended', 'auth.branch': 'uts_grant_refused' },
      fingerprint: ['auth-branch', 'session_ended', 'uts_grant_refused'],
    });
  });

  it('produces an event when a later session ends on a different refusal in the same process', () => {
    const { events, breadcrumbs } = installSinks();

    // Session A ends on an expired refresh token...
    reportAuthTerminalFailure(REFRESH, 401, { body: { error: 'INVALID_REFRESH_TOKEN' } });
    reportAuthBranch({ cause: 'session_ended' });
    // ...the person signs in again...
    bumpAuthEpoch();
    // ...and session B ends on a blocked account.
    reportAuthTerminalFailure(REFRESH, 401, { body: { error: 'USER_BLOCKED' } });
    reportAuthBranch({ cause: 'session_ended' });

    // B's own terminal refusal is filed rather than suppressed by A's, so the
    // process still ends each session with one event naming its refusal.
    const terminal = events.mock.calls
      .map(([event]) => event)
      .filter(event => event.fingerprint?.[0] === 'auth-terminal');
    expect(terminal).toHaveLength(2);
    expect(terminal.map(event => event.tags)).toEqual([
      expect.objectContaining({ 'auth.refusal': 'invalid_refresh_token' }),
      expect.objectContaining({ 'auth.refusal': 'user_blocked' }),
    ]);
    expect(breadcrumbs).toHaveBeenCalledTimes(2);
  });

  it('keeps the session_ended event when the refusal was unclassifiable', () => {
    const { events } = installSinks();
    // A body this process cannot classify records no claim...
    reportAuthTerminalFailure(REFRESH, 401, { body: { error: 'SOMETHING_NEW' } });

    // ...so the sign-out branch stays the only record of the session ending.
    reportAuthBranch({ cause: 'session_ended' });

    expect(hasCurrentEpochRefreshTerminalReport()).toBe(false);
    expect(events.mock.calls.map(([event]) => event.fingerprint)).toEqual([
      ['auth-terminal', REFRESH, '401'],
      ['auth-branch', 'session_ended', 'uts_grant_refused'],
    ]);
  });

  it('records an explicit sign-out as a breadcrumb and sends no event', () => {
    const { events, breadcrumbs } = installSinks();

    reportAuthBranch({ cause: 'user' });

    expect(events).not.toHaveBeenCalled();
    expect(breadcrumbs).toHaveBeenCalledTimes(1);
    expect(breadcrumbs).toHaveBeenCalledWith({
      category: 'auth',
      message: 'auth branch',
      level: 'warning',
      data: { 'auth.cause': 'user', 'auth.branch': 'explicit' },
    });
  });

  it('never throws into the caller when no sink is installed', () => {
    expect(() => {
      reportAuthBranch({ cause: 'user' });
      reportAuthBranch({ cause: 'session_ended' });
    }).not.toThrow();
  });
});
