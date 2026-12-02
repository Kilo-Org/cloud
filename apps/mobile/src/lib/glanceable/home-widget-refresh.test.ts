/**
 * The Home widget refresh credential is renewed whenever a glanceable snapshot
 * publishes. A credential the server refuses must stop that loop for the rest
 * of the signed-in session, and a transport failure must stay a breadcrumb the
 * network layer records instead of becoming a Sentry event of its own.
 *
 * The shared policy runs for real: the payload the native bridge parses is the
 * one production builds, so a change to the wake retry or the timeline is
 * pinned here as well as in the policy's own suite.
 */

import { buildHomeWidgetData } from '@kilocode/app-shared/home-widget';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { setProtectedDataAvailable } from '@/lib/protected-data';

import {
  configuredPayload,
  CONTEXT,
  MINUTE_MS,
  mocks,
  SCOPE_KEY,
  trpcError,
  validToken,
} from './home-widget-refresh-test-helpers';
import { clearHomeWidgetRefresh, syncHomeWidgetRefresh } from './home-widget-refresh';

describe('syncHomeWidgetRefresh', () => {
  it('asks once for a refused credential and breadcrumbs it once until the session changes', async () => {
    mocks.widgetCredential.mockRejectedValue(
      trpcError('UNAUTHORIZED', 'Widget credential is no longer authorized')
    );

    await syncHomeWidgetRefresh(CONTEXT);
    await syncHomeWidgetRefresh(CONTEXT);
    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.widgetCredential).toHaveBeenCalledTimes(1);
    // The revocation is the expected end of the session, handled by the
    // latch: one breadcrumb for the trail, no issue of its own.
    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(mocks.addBreadcrumb.mock.calls[0]?.[0]).toMatchObject({
      category: 'home_widget',
      level: 'warning',
      data: {
        'error.subsystem': 'home_widget',
        'error.operation': 'widget_credential_revoked',
      },
    });
    // The native widget drops the credential it can no longer use.
    expect(mocks.clear).toHaveBeenCalled();
    expect(mocks.configure).not.toHaveBeenCalled();

    bumpAuthEpoch();
    mocks.widgetCredential.mockResolvedValue(validToken('renewed-token'));

    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.widgetCredential).toHaveBeenCalledTimes(2);
    expect(mocks.configure).toHaveBeenCalledTimes(1);
  });

  it('files nothing and latches nothing while the keychain is locked', async () => {
    // A locked device refuses every credential read, so the request went out
    // without a bearer and the server answered for a session, not for the
    // widget credential. That is the documented lock state: nothing is dropped,
    // latched or reported, and the next unlocked sync asks again.
    mocks.widgetCredential.mockRejectedValue(
      trpcError('UNAUTHORIZED', 'User not authenticated - no user to set on context')
    );
    setProtectedDataAvailable(false);
    try {
      await syncHomeWidgetRefresh(CONTEXT);
    } finally {
      setProtectedDataAvailable(true);
    }

    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.configure).not.toHaveBeenCalled();

    mocks.widgetCredential.mockResolvedValue(validToken('unlocked-token'));
    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.widgetCredential).toHaveBeenCalledTimes(2);
    expect(mocks.configure).toHaveBeenCalledTimes(1);
  });

  it('defers a native keychain refusal and configures on the next sync', async () => {
    mocks.configure.mockRejectedValueOnce(
      Object.assign(new Error('Cannot protect widget authentication (-25308)'), {
        code: 'ERR_HOME_WIDGET_KEYCHAIN_UNAVAILABLE',
      })
    );

    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.clear).not.toHaveBeenCalled();

    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.widgetCredential).toHaveBeenCalledTimes(1);
    expect(mocks.configure).toHaveBeenCalledTimes(2);
    expect(configuredPayload(1).scopeKey).toBe(SCOPE_KEY);
  });

  it('reports an unrelated native configuration error even when protected data is unavailable', async () => {
    const error = Object.assign(new Error('Cannot protect widget authentication (-34018)'), {
      code: 'ERR_HOME_WIDGET_KEYCHAIN',
    });
    mocks.configure.mockRejectedValueOnce(error);

    setProtectedDataAvailable(false);
    try {
      await syncHomeWidgetRefresh(CONTEXT);
    } finally {
      setProtectedDataAvailable(true);
    }

    expect(mocks.captureException).toHaveBeenCalledExactlyOnceWith(error, {
      tags: { 'error.subsystem': 'home_widget', 'error.operation': 'configure_native_refresh' },
    });
  });

  it('keeps the widget credential when the server refuses the session credential', async () => {
    // `authRequired` marks the context-level refusal: the request's session
    // bearer was missing or invalid, which the auth layer refreshes or ends.
    // The widget credential itself was never reached, so it is not revoked.
    const sessionRefusal = trpcError(
      'UNAUTHORIZED',
      'User not authenticated - no user to set on context'
    );
    Object.assign(sessionRefusal, {
      data: { code: 'UNAUTHORIZED', httpStatus: 401, authRequired: true },
    });
    mocks.widgetCredential.mockRejectedValue(sessionRefusal);

    await syncHomeWidgetRefresh(CONTEXT);
    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.widgetCredential).toHaveBeenCalledTimes(2);
    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.clear).not.toHaveBeenCalled();

    mocks.widgetCredential.mockResolvedValue(validToken('resumed-token'));
    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.configure).toHaveBeenCalledTimes(1);
  });

  it('recovers once when a lost organization is confirmed again, without a sign-in', async () => {
    // A refusal can mean the organization membership is gone; that is
    // recoverable, so a confirmation releases the latch for the same session.
    mocks.widgetCredential.mockRejectedValue(
      trpcError('UNAUTHORIZED', 'Widget credential is no longer authorized')
    );
    await syncHomeWidgetRefresh(CONTEXT);
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.widgetCredential).toHaveBeenCalledTimes(1);
    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.addBreadcrumb).toHaveBeenCalledTimes(1);

    mocks.orgConfirmationEpoch += 1;
    mocks.widgetCredential.mockResolvedValue(validToken('restored-token'));

    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.widgetCredential).toHaveBeenCalledTimes(2);
    expect(mocks.configure).toHaveBeenCalledTimes(1);

    // The renewed credential is cached, so later publishes configure without
    // asking again: the released latch does not turn into a request loop.
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.widgetCredential).toHaveBeenCalledTimes(2);
    expect(mocks.configure).toHaveBeenCalledTimes(2);
  });

  it('reports a non-tRPC error carrying an UNAUTHORIZED code and keeps publishing', async () => {
    // The catch also covers the native configure call and the presentation
    // builders, so a bare top-level code is not a server verdict on the
    // credential: it must not silence refresh.
    mocks.widgetCredential.mockRejectedValue(
      Object.assign(new Error('widget store rejected the payload'), { code: 'UNAUTHORIZED' })
    );
    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.captureException).toHaveBeenCalledTimes(1);
    expect(mocks.captureException.mock.calls[0]?.[1]).toMatchObject({
      tags: { 'error.subsystem': 'home_widget', 'error.operation': 'configure_native_refresh' },
    });

    mocks.widgetCredential.mockResolvedValue(validToken('fresh-token'));
    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.widgetCredential).toHaveBeenCalledTimes(2);
    expect(mocks.configure).toHaveBeenCalledTimes(1);
  });

  it('keeps a transport failure a breadcrumb and still reports a real defect', async () => {
    mocks.widgetCredential.mockRejectedValue(
      Object.assign(new Error('fetch failed: Unable to resolve host'), { name: 'TRPCClientError' })
    );
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.captureException).not.toHaveBeenCalled();

    // A deadline that expired while the app was suspended is a slow request,
    // not a defect: the network layer owns that outcome too.
    mocks.widgetCredential.mockRejectedValue(
      Object.assign(new Error('Request timed out after 15000ms'), { name: 'RequestDeadlineError' })
    );
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.captureException).not.toHaveBeenCalled();

    mocks.widgetCredential.mockRejectedValue(new TypeError('Cannot read properties of undefined'));
    await syncHomeWidgetRefresh(CONTEXT);

    expect(mocks.captureException).toHaveBeenCalledTimes(1);
    expect(mocks.captureException.mock.calls[0]?.[1]).toMatchObject({
      tags: { 'error.subsystem': 'home_widget', 'error.operation': 'configure_native_refresh' },
    });
  });

  it('pins the one retry after a passed wake, then the ordinary active cadence', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_760_000_000_000;
      vi.setSystemTime(now);
      mocks.widgetCredential.mockResolvedValue(validToken('wake-token', now));

      // The snapshot was written at `now`, so its native aging boundary is the
      // active cadence after it; only the wake moves between the two cases.
      const stale = now + 30 * MINUTE_MS;

      // A session that should have woken five minutes ago: the bridge asks for
      // the one retry at wake + 15 minutes, not for the next full interval.
      const wake = now - 5 * MINUTE_MS;
      mocks.data = buildHomeWidgetData({
        userId: CONTEXT.userId,
        organizationId: CONTEXT.organizationId,
        now,
        sessions: [{ status: 'scheduled', scheduledAt: new Date(wake).toISOString() }],
      });
      await syncHomeWidgetRefresh(CONTEXT);

      const retry = wake + 15 * MINUTE_MS;
      const due = configuredPayload(0);
      expect(mocks.configure).toHaveBeenCalledTimes(1);
      expect(due.scopeKey).toBe(SCOPE_KEY);
      expect(due.data.snapshot.scheduledAt).toBe(new Date(wake).toISOString());
      expect(due.refreshAt).toBe(wake + 15 * MINUTE_MS);
      expect(due.home.awaitingUpdate).toBe(true);
      expect(due.home.scheduledAt).toBe(new Date(wake).toISOString());
      // The retry instant is one boundary, in ascending order and only once.
      expect(due.presentationTimeline.map(entry => entry.at)).toEqual([now, retry, stale]);

      // Forty minutes past the same wake: the retry deadline is gone too, so
      // the card stops promising an update and asks again on the active cadence.
      const lateWake = now - 40 * MINUTE_MS;
      mocks.data = buildHomeWidgetData({
        userId: CONTEXT.userId,
        organizationId: CONTEXT.organizationId,
        now,
        sessions: [{ status: 'scheduled', scheduledAt: new Date(lateWake).toISOString() }],
      });
      await syncHomeWidgetRefresh(CONTEXT);

      const late = configuredPayload(1);
      expect(mocks.configure).toHaveBeenCalledTimes(2);
      expect(late.data.snapshot.scheduledAt).toBe(new Date(lateWake).toISOString());
      expect(late.refreshAt).toBe(now + 30 * MINUTE_MS);
      expect(late.home.awaitingUpdate).toBe(false);
      expect(late.presentationTimeline.map(entry => entry.at)).toEqual([now, stale]);
      expect(late.presentationTimeline.at(-1)?.at).toBe(stale);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('UTS Home widget refresh', () => {
  const child = {
    token: 'synthetic-widget-access',
    refreshToken: 'synthetic-widget-refresh',
    grantId: 'widget-grant',
    userId: CONTEXT.userId,
    accessExpiresAt: 1000,
    refreshExpiresAt: 2000,
    refreshLimited: false,
  };

  beforeEach(() => {
    mocks.uts = true;
    mocks.utsSupported = true;
    mocks.issue.mockResolvedValue(child);
  });

  it('installs only the child at the canonical Web receiver and reuses protected native renewal state', async () => {
    await syncHomeWidgetRefresh(CONTEXT);
    expect(configuredPayload(0)).toMatchObject({
      endpoint: 'http://localhost:3000/api/mobile/widgets',
      uts: { key: 'native:development:widget-reference', ...child },
    });
    expect(configuredPayload(0)).not.toHaveProperty('token');
    mocks.native.prepareUtsWidgetGrant.mockResolvedValue('reuse');
    await syncHomeWidgetRefresh(CONTEXT);
    expect(configuredPayload(1)).toHaveProperty('uts', {
      key: 'native:development:widget-reference',
    });
    expect(mocks.issue).toHaveBeenCalledTimes(1);
    expect(mocks.widgetCredential).not.toHaveBeenCalled();
  });

  it('does not configure or remint a legacy widget after scope refusal', async () => {
    mocks.issue.mockRejectedValueOnce(new MobileUtsError('invalid_scope'));
    await syncHomeWidgetRefresh(CONTEXT);
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.issue).toHaveBeenCalledTimes(1);
    expect(mocks.widgetCredential).not.toHaveBeenCalled();
    expect(mocks.configure).not.toHaveBeenCalled();
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });

  it('keeps retrying without latching while the issuer offers no widget grant', async () => {
    mocks.issue.mockRejectedValue(new MobileUtsError('invalid_request'));
    await syncHomeWidgetRefresh(CONTEXT);
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.issue).toHaveBeenCalledTimes(2);
    expect(mocks.configure).not.toHaveBeenCalled();
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.revoke).not.toHaveBeenCalled();
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it('revokes the returned child without publishing it after its generation is cleared', async () => {
    const { promise, resolve } = Promise.withResolvers<typeof child>();
    const exchangeStarted = Promise.withResolvers<undefined>();
    mocks.issue.mockImplementationOnce(() => {
      exchangeStarted.resolve(undefined);
      return promise;
    });
    const pending = syncHomeWidgetRefresh(CONTEXT);
    await exchangeStarted.promise;
    await clearHomeWidgetRefresh();
    resolve(child);
    await pending;
    expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith(child.refreshToken);
    expect(mocks.configure).not.toHaveBeenCalled();
    expect(mocks.widgetCredential).not.toHaveBeenCalled();
  });
});
