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
  it('provisions the legacy widget credential', async () => {
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.disableBackground).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(JSON.parse(String(mocks.configure.mock.calls[0]?.[0]))).toMatchObject({
      token: 'synthetic-legacy-widget',
    });
  });

  it('lets a clear that starts while provisioning win the operation epoch', async () => {
    const pending = syncHomeWidgetRefresh(CONTEXT);
    await clearHomeWidgetRefresh();
    await pending;
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it('drops the cached legacy credential when the widget is cleared', async () => {
    await syncHomeWidgetRefresh(CONTEXT);
    await clearHomeWidgetRefresh();
    await syncHomeWidgetRefresh(CONTEXT);
    expect(mocks.legacyCredential).toHaveBeenCalledTimes(2);
    expect(mocks.configure).toHaveBeenCalledTimes(2);
  });

  it('releases a native org-loss refusal after an authoritative reconfirmation', async () => {
    mocks.uts = true;
    mocks.utsSupported = true;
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
