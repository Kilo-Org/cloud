/**
 * The Home widget's only credential is a UTS child grant, exchanged from the
 * app's parent grant and renewed through the native module. A legacy-auth build
 * never mints or sends the legacy widget token; a refused exchange stops the
 * loop for the rest of the signed-in session.
 *
 * The shared policy runs for real: the payload the native bridge parses is the
 * one production builds, so a change to the wake retry or the timeline is
 * pinned here as well as in the policy's own suite.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { MobileUtsError } from '@/lib/auth/uts-error';

import { configuredPayload, CONTEXT, mocks } from './home-widget-refresh-test-helpers';
import { clearHomeWidgetRefresh, syncHomeWidgetRefresh } from './home-widget-refresh';

describe('syncHomeWidgetRefresh without a UTS session', () => {
  it('clears the widget instead of minting the legacy credential', async () => {
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.configure).not.toHaveBeenCalled();
    expect(mocks.clear).toHaveBeenCalledTimes(1);
    expect(mocks.issue).not.toHaveBeenCalled();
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
});
