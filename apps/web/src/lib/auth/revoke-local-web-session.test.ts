import { db } from '@kilocode/web-shared/lib/drizzle';
import { revokeStepUpProofsForSession } from '@kilocode/web-shared/lib/admin/step-up-store';
import { bumpBrowserSessionReadEpoch } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { revokeWebSessionById } from '@kilocode/web-shared/lib/web-session-revocation';
import { revokeLocalWebSession } from './revoke-local-web-session';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/admin/step-up-store', () => ({
  revokeStepUpProofsForSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  bumpBrowserSessionReadEpoch: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  revokeWebSessionById: jest.fn(),
}));

const userId = '00000000-0000-4000-8000-000000000001';
const webSessionId = '00000000-0000-4000-8000-000000000002';

describe('revokeLocalWebSession', () => {
  const transaction = jest.mocked(db.transaction);
  const revokeWebSession = jest.mocked(revokeWebSessionById);
  const revokeStepUp = jest.mocked(revokeStepUpProofsForSession);
  const bumpEpoch = jest.mocked(bumpBrowserSessionReadEpoch);
  let errorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    transaction.mockReset();
    revokeWebSession.mockReset().mockResolvedValue(undefined);
    revokeStepUp.mockReset().mockResolvedValue(0);
    bumpEpoch.mockReset();
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('commits both revocations with the transaction, bumps the epoch, and logs nothing', async () => {
    type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
    const tx = { id: 'tx' } as unknown as Tx;
    transaction.mockImplementation((async (callback: (tx: Tx) => Promise<void>) => {
      await callback(tx);
    }) as typeof db.transaction);

    await expect(revokeLocalWebSession(userId, webSessionId)).resolves.toBe(true);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(revokeWebSession).toHaveBeenCalledTimes(1);
    expect(revokeWebSession.mock.calls[0]?.[0]).toBe(userId);
    expect(revokeWebSession.mock.calls[0]?.[1]).toBe(webSessionId);
    expect(revokeWebSession.mock.calls[0]?.[2]).toBeInstanceOf(Date);
    expect(revokeWebSession.mock.calls[0]?.[3]).toBe(tx);
    expect(revokeStepUp).toHaveBeenCalledWith(userId, webSessionId, 'session_revoked', tx);
    expect(bumpEpoch).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('returns false, skips the epoch bump, and logs only a sanitized error record on DB failure', async () => {
    const sensitiveMessage = `query failed for user ${userId} session ${webSessionId}`;
    const pqError = Object.assign(new Error(sensitiveMessage), { code: '23505' });
    const drizzleError = Object.assign(new Error(sensitiveMessage, { cause: pqError }), {
      name: 'DrizzleQueryError',
    });
    transaction.mockRejectedValue(drizzleError);

    await expect(revokeLocalWebSession(userId, webSessionId)).resolves.toBe(false);

    expect(revokeWebSession).not.toHaveBeenCalled();
    expect(revokeStepUp).not.toHaveBeenCalled();
    expect(bumpEpoch).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls[0]?.[0];
    expect(typeof logged).toBe('string');
    expect(JSON.parse(logged as string)).toEqual({
      event: 'revoke_local_web_session_failed',
      errorName: 'DrizzleQueryError',
      code: '23505',
    });
    expect(logged).not.toContain(userId);
    expect(logged).not.toContain(webSessionId);
    expect(logged).not.toContain('query failed');
    expect(logged).not.toContain('message');
    expect(logged).not.toContain('stack');
  });

  it('returns false and logs a non-Error failure without a code field', async () => {
    transaction.mockRejectedValue('sensitive rejection');

    await expect(revokeLocalWebSession(userId, webSessionId)).resolves.toBe(false);

    expect(bumpEpoch).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls[0]?.[0];
    const record = JSON.parse(logged as string);
    expect(record).toEqual({
      event: 'revoke_local_web_session_failed',
      errorName: 'UnknownError',
    });
    expect('code' in record).toBe(false);
    expect(logged).not.toContain('sensitive rejection');
  });
});
