import { beforeEach, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { setSignOutTeardownActive } from './auth-transition-state';
import { type StoredRecord } from './uts-grant-store';
import { type MobileUtsSession, publishMobileGrant } from './uts-session';
import { widgetGrantOwner } from './uts-widget-grant';
import { reauthorizeMobileWidget } from './uts-widget-reauthorize';

const deps = vi.hoisted(() => ({
  authorize: vi.fn<() => Promise<MobileUtsSession | null>>(),
  discard: vi.fn<(session: MobileUtsSession) => Promise<void>>(),
  read: vi.fn<() => Promise<StoredRecord | null>>(),
  write: vi.fn<(record: StoredRecord) => Promise<void>>(),
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://127.0.0.1:3000' }));
vi.mock('./uts-login', () => ({
  authorizeMobile: deps.authorize,
  discardMobileSession: deps.discard,
}));
vi.mock('./uts-grant-store', () => ({ readRecord: deps.read, writeRecord: deps.write }));
vi.mock('./uts-protocol', () => ({}));

const userId = 'widget-fixture';
const incumbent: MobileUtsSession = {
  key: 'a'.repeat(64),
  refreshToken: `kilo_rt_${'A'.repeat(65)}`,
  subject: { userId, grantId: '00000000-0000-8000-8000-000000000001' },
  tokens: new Map(),
};
const candidate: MobileUtsSession = {
  key: 'native:development:00000000-0000-4000-8000-000000000002',
  refreshToken: `kilo_rt_${'B'.repeat(65)}`,
  subject: { userId, grantId: '00000000-0000-8000-8000-000000000003' },
  tokens: new Map(),
};
const record = {
  kind: 'grant',
  key: incumbent.key,
  refreshToken: incumbent.refreshToken,
  boundUserId: userId,
  legacyRetired: true,
  legacyCleanupPending: true,
} as const;

beforeEach(() => {
  vi.resetAllMocks();
  bumpAuthEpoch();
  setSignOutTeardownActive(false);
  publishMobileGrant(incumbent, currentAuthEpoch());
  deps.authorize.mockResolvedValue(candidate);
  deps.read.mockResolvedValue(record);
  deps.write.mockResolvedValue(undefined);
  deps.discard.mockResolvedValue(undefined);
});

function reauthorize(signal = new AbortController().signal) {
  return reauthorizeMobileWidget(userId, currentAuthEpoch(), signal);
}

it('keeps the software grant active until the same account’s native grant is durably written', async () => {
  const epoch = currentAuthEpoch();
  deps.write.mockImplementationOnce(() => {
    expect(widgetGrantOwner(userId, epoch)).toBeUndefined();
    expect(deps.discard).not.toHaveBeenCalled();
    return Promise.resolve();
  });
  await expect(reauthorize()).resolves.toBe(true);
  expect(deps.write).toHaveBeenCalledExactlyOnceWith({
    ...record,
    key: candidate.key,
    refreshToken: candidate.refreshToken,
  });
  expect(widgetGrantOwner(userId, epoch)).toBe(candidate.key);
  expect(deps.discard).toHaveBeenCalledExactlyOnceWith(incumbent);
});

it('binds the new grant after an older software grant restores without a stored user ID', async () => {
  const unboundRecord = { ...record, boundUserId: undefined };
  deps.read.mockResolvedValueOnce(unboundRecord);
  await expect(reauthorize()).resolves.toBe(true);
  expect(deps.write).toHaveBeenCalledExactlyOnceWith({
    ...unboundRecord,
    boundUserId: userId,
    key: candidate.key,
    refreshToken: candidate.refreshToken,
  });
});

it('does not overwrite a completed native replacement with a second browser result', async () => {
  const second = {
    ...candidate,
    key: 'native:development:00000000-0000-4000-8000-000000000005',
    refreshToken: `kilo_rt_${'C'.repeat(65)}`,
    subject: { userId, grantId: '00000000-0000-8000-8000-000000000006' },
  };
  const browser = Promise.withResolvers<MobileUtsSession>();
  deps.authorize.mockReturnValueOnce(browser.promise);
  const pending = reauthorize();
  await expect(reauthorize()).resolves.toBe(true);
  browser.resolve(second);
  await expect(pending).rejects.toMatchObject({ code: 'superseded' });
  expect(deps.write).toHaveBeenCalledTimes(1);
  expect(widgetGrantOwner(userId, currentAuthEpoch())).toBe(candidate.key);
  expect(deps.discard.mock.calls).toEqual([[incumbent], [second]]);
});

it('discards a different account’s grant without changing the incumbent', async () => {
  const other = { ...candidate, subject: { ...candidate.subject, userId: 'other-fixture' } };
  deps.authorize.mockResolvedValueOnce(other);
  await expect(reauthorize()).rejects.toMatchObject({ code: 'account_mismatch' });
  expect(deps.write).not.toHaveBeenCalled();
  expect(widgetGrantOwner(userId, currentAuthEpoch())).toBeUndefined();
  expect(deps.discard).toHaveBeenCalledExactlyOnceWith(other);
});

it('discards the candidate and keeps the software grant usable if secure storage rejects the write', async () => {
  deps.write.mockRejectedValueOnce(new Error('fixture keychain locked'));
  await expect(reauthorize()).rejects.toThrow('fixture keychain locked');
  expect(widgetGrantOwner(userId, currentAuthEpoch())).toBeUndefined();
  expect(deps.discard).toHaveBeenCalledExactlyOnceWith(candidate);
});

it('discards a grant issued just before the reconnect screen closes', async () => {
  const controller = new AbortController();
  deps.authorize.mockImplementationOnce(() => {
    controller.abort();
    return Promise.resolve(candidate);
  });
  await expect(reauthorize(controller.signal)).rejects.toMatchObject({ code: 'superseded' });
  expect(deps.write).not.toHaveBeenCalled();
  expect(deps.discard).toHaveBeenCalledExactlyOnceWith(candidate);
});

it('does not publish a browser result after sign-out changes the owner', async () => {
  deps.authorize.mockImplementationOnce(() => {
    bumpAuthEpoch();
    return Promise.resolve(candidate);
  });
  await expect(reauthorize()).rejects.toMatchObject({ code: 'superseded' });
  expect(deps.write).not.toHaveBeenCalled();
  expect(deps.discard).toHaveBeenCalledExactlyOnceWith(candidate);
});

it('leaves the incumbent alone when the browser closes without a grant', async () => {
  deps.authorize.mockResolvedValueOnce(null);
  await expect(reauthorize()).resolves.toBe(false);
  expect(deps.write).not.toHaveBeenCalled();
  expect(deps.discard).not.toHaveBeenCalled();
});
