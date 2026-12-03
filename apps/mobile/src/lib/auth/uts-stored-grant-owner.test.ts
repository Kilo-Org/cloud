import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ readRecord: vi.fn() }));
const session = vi.hoisted(() => ({
  hasPublishedGrant: vi.fn(),
  publishMobileGrant: vi.fn(),
  restoreMobileGrant: vi.fn(),
}));

vi.mock('./uts-grant-store', () => store);
vi.mock('./uts-session', () => session);

/* eslint-disable import/first */
import { currentAuthEpoch } from './auth-epoch';
import { loadStoredGrantOwner } from './uts-stored-grant-owner';
/* eslint-enable import/first */

const grant = { kind: 'grant', key: 'key', refreshToken: 'refresh' };
const confirmed = {
  kind: 'grant',
  session: { subject: { userId: 'u1', grantId: 'g1' } },
};

beforeEach(() => {
  vi.clearAllMocks();
  session.hasPublishedGrant.mockReturnValue(false);
  session.restoreMobileGrant.mockResolvedValue(confirmed);
});

describe('loadStoredGrantOwner', () => {
  it('publishes a bound grant the server confirmed and answers its account', async () => {
    store.readRecord.mockResolvedValue({ ...grant, boundUserId: 'u1' });

    await expect(loadStoredGrantOwner()).resolves.toEqual({
      userId: 'u1',
      epoch: currentAuthEpoch(),
    });
    expect(session.publishMobileGrant).toHaveBeenCalledWith(confirmed.session, currentAuthEpoch());
  });

  it('never loads a grant that names no account', async () => {
    store.readRecord.mockResolvedValue(grant);

    await expect(loadStoredGrantOwner()).resolves.toBeNull();
    expect(session.restoreMobileGrant).not.toHaveBeenCalled();
    expect(session.publishMobileGrant).not.toHaveBeenCalled();
  });

  it('leaves a grant another path published meanwhile in place', async () => {
    store.readRecord.mockResolvedValue({ ...grant, boundUserId: 'u1' });
    session.restoreMobileGrant.mockImplementation(async () => {
      await Promise.resolve();
      session.hasPublishedGrant.mockReturnValue(true);
      return confirmed;
    });

    await expect(loadStoredGrantOwner()).resolves.toBeNull();
    expect(session.publishMobileGrant).not.toHaveBeenCalled();
  });
});
