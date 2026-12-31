/**
 * The Home widget's only credential is a UTS child grant, exchanged from the
 * app's parent grant and renewed through the native module. A refused exchange
 * stops the loop for the rest of the signed-in session.
 *
 * The shared policy runs for real: the payload the native bridge parses is the
 * one production builds, so a change to the wake retry or the timeline is
 * pinned here as well as in the policy's own suite.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileUtsError } from '@/lib/auth/uts-error';

import { configuredPayload, CONTEXT, mocks } from './home-widget-refresh-test-helpers';
import {
  clearHomeWidgetRefresh,
  subscribeHomeWidgetRefreshCleared,
  syncHomeWidgetRefresh,
} from './home-widget-refresh';

describe('syncHomeWidgetRefresh', () => {
  it('lets a clear that starts while provisioning win the operation epoch', async () => {
    const pending = syncHomeWidgetRefresh(CONTEXT);
    await clearHomeWidgetRefresh();
    await pending;
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it('restores the grant before reading its owner again after an unlock', async () => {
    const restored = Promise.withResolvers<boolean>();
    mocks.ensureRestored.mockReturnValueOnce(restored.promise);

    const pending = syncHomeWidgetRefresh(CONTEXT);
    await vi.waitFor(() => {
      expect(mocks.ensureRestored).toHaveBeenCalledTimes(1);
    });
    expect(mocks.owner).not.toHaveBeenCalled();

    restored.resolve(true);
    await pending;

    expect(mocks.ensureRestored).toHaveBeenCalledTimes(1);
    expect(mocks.owner).toHaveBeenCalledTimes(1);
    expect(mocks.configure).toHaveBeenCalledTimes(1);
  });

  it('releases a native org-loss refusal after an authoritative reconfirmation', async () => {
    mocks.issue.mockResolvedValue({
      token: 't',
      refreshToken: 'r',
      grantId: 'g',
      userId: CONTEXT.userId,
      accessExpiresAt: 1,
      refreshExpiresAt: 2,
      refreshLimited: false,
    });
    mocks.orgConfirmationEpoch = 3;
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.clearUtsRefusal).toHaveBeenCalledExactlyOnceWith(
      'native:development:widget-reference',
      expect.any(String)
    );
    mocks.orgConfirmationEpoch = 4;
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.clearUtsRefusal).toHaveBeenCalledTimes(2);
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
  });

  it('publishes the shared offline redraw timeline in the native configure payload', async () => {
    await syncHomeWidgetRefresh(CONTEXT);
    const times = configuredPayload(0).redrawTimeline.map(entry => entry.at);
    expect(times.length).toBeGreaterThanOrEqual(2);
    expect(new Set(times).size).toBe(times.length);
    expect(times).toEqual([...times].sort((left, right) => left - right));
    expect(times.every(at => Number.isFinite(at))).toBe(true);
  });

  it('does not configure after a scope refusal', async () => {
    mocks.issue.mockRejectedValueOnce(new MobileUtsError('invalid_scope'));
    await syncHomeWidgetRefresh(CONTEXT);
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.issue).toHaveBeenCalledTimes(1);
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
  });

  it('notifies clear subscribers after each successful sequential clear and skips failed clears', async () => {
    const onCleared = vi.fn<() => void>();
    const unsubscribe = subscribeHomeWidgetRefreshCleared(onCleared);
    try {
      await clearHomeWidgetRefresh();
      await clearHomeWidgetRefresh();
      expect(onCleared).toHaveBeenCalledTimes(2);

      mocks.clear.mockRejectedValueOnce(new Error('clear failed'));
      await clearHomeWidgetRefresh();
      expect(onCleared).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });
});
