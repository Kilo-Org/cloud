import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsAccessTokenClaims } from '@kilocode/uts-contracts';

const readKiloUserPepper = vi.hoisted(() => vi.fn());
const readInteractiveOrganizationAccess = vi.hoisted(() => vi.fn());
const hasEffectiveOrganizationAccess = vi.hoisted(() => vi.fn());
const getWorkerDb = vi.hoisted(() => vi.fn(() => ({ db: true })));

vi.mock('./kilo-user-pepper', () => ({ readKiloUserPepper }));
vi.mock('@kilocode/worker-utils', () => ({ hasEffectiveOrganizationAccess }));
vi.mock('@kilocode/worker-utils/organization-sso', () => ({ readInteractiveOrganizationAccess }));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb }));

import { reportDbFailureOnce } from '../util/db-failure';
import { admitVerifiedUtsUser } from './uts-user-admission';

const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-01-01T00:00:00.000Z');
const NOW_SECONDS = NOW.getTime() / 1000;

function claims(overrides: Partial<UtsAccessTokenClaims> = {}): UtsAccessTokenClaims {
  return {
    aud: 'session-ingest',
    sub: 'user_1',
    scope: 'session-ingest:live.register',
    iat: NOW_SECONDS - 60,
    exp: NOW_SECONDS + 3600,
    org: ORGANIZATION,
    amr: ['sso'],
    ...overrides,
  } as UtsAccessTokenClaims;
}

function admit(
  overrides: Partial<UtsAccessTokenClaims> = {},
  organizationId: string | null = ORGANIZATION
) {
  return admitVerifiedUtsUser({
    connectionString: 'postgres://test',
    userId: 'user_1',
    organizationId,
    claims: claims(overrides),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  readKiloUserPepper.mockReset().mockResolvedValue({ pepper: null, blocked: false });
  readInteractiveOrganizationAccess.mockReset().mockResolvedValue('admitted');
  hasEffectiveOrganizationAccess.mockReset().mockResolvedValue(true);
  getWorkerDb.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('admitVerifiedUtsUser', () => {
  it('admits a personal grant without any organization lookup', async () => {
    expect(await admit({}, null)).toEqual({ kind: 'admitted' });
    expect(readKiloUserPepper).toHaveBeenCalledWith('postgres://test', 'user_1');
    expect(readInteractiveOrganizationAccess).not.toHaveBeenCalled();
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('checks live membership and SSO for an interactive organization grant', async () => {
    readInteractiveOrganizationAccess.mockResolvedValue('not_member');
    expect(await admit({ sso_org: 'org_target' })).toEqual({ kind: 'organization_refused' });
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(
      { db: true },
      {
        kiloUserId: 'user_1',
        organizationId: ORGANIZATION,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
        ssoOrganizationId: 'org_target',
      }
    );

    readInteractiveOrganizationAccess.mockResolvedValue('sso_required');
    expect(await admit()).toEqual({ kind: 'sso_required' });
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('checks effective membership alone for a non-interactive organization grant', async () => {
    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    expect(await admit({ req: 'request_1' })).toEqual({ kind: 'organization_refused' });
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(
      { db: true },
      {
        kiloUserId: 'user_1',
        organizationId: ORGANIZATION,
      }
    );
    expect(readInteractiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('refuses a blocked or missing account ahead of the organization SSO outcome', async () => {
    readKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    readInteractiveOrganizationAccess.mockRejectedValue(new Error('sso unavailable'));
    expect(await admit()).toEqual({ kind: 'account_refused' });

    readKiloUserPepper.mockResolvedValue(null);
    expect(await admit()).toEqual({ kind: 'account_refused' });
  });

  it('reports an account or organization lookup failure as unavailable', async () => {
    readKiloUserPepper.mockRejectedValue(new Error('connection terminated'));
    expect(await admit()).toEqual({ kind: 'unavailable' });

    readKiloUserPepper.mockResolvedValue({ pepper: null, blocked: false });
    readInteractiveOrganizationAccess.mockRejectedValue(new Error('sso unavailable'));
    expect(await admit()).toEqual({ kind: 'unavailable' });
  });

  it('refuses an expired token at the exact boundary', async () => {
    expect(await admit({ exp: NOW_SECONDS })).toEqual({ kind: 'expired' });
    expect(await admit({ exp: NOW_SECONDS + 1 })).toEqual({ kind: 'admitted' });
  });

  it('logs bounded organization access failures for interactive, membership, and setup errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const interactiveError = Object.assign(
      new Error('select token from secrets where user_id = user_1'),
      { code: '08006' }
    );
    readInteractiveOrganizationAccess.mockRejectedValue(interactiveError);
    expect(await admit()).toEqual({ kind: 'unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith({
      event: 'db_operation_failed',
      operation: 'organization_access_read',
      errorClass: 'Error',
      sqlState: '08006',
      reason: 'connection_lost',
    });
    const logged = JSON.stringify(errorSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain('user_1');
    expect(logged).not.toContain('select');

    errorSpy.mockClear();
    hasEffectiveOrganizationAccess.mockRejectedValue(
      Object.assign(new Error('membership query failed'), { code: '57014' })
    );
    expect(await admit({ req: 'request_1' })).toEqual({ kind: 'unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith({
      event: 'db_operation_failed',
      operation: 'organization_access_read',
      errorClass: 'Error',
      sqlState: '57014',
      reason: 'statement_timeout',
    });

    errorSpy.mockClear();
    const setupError = Object.assign(new Error('connect failed'), { code: '08P01' });
    getWorkerDb.mockImplementationOnce(() => {
      throw setupError;
    });
    expect(await admit()).toEqual({ kind: 'unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith({
      event: 'db_operation_failed',
      operation: 'organization_access_read',
      errorClass: 'Error',
      sqlState: '08P01',
      reason: 'connection_lost',
    });
  });

  it('logs account lookup failures once and stays silent on early account refusal', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    readKiloUserPepper.mockRejectedValue(new Error('connection terminated'));
    expect(await admit()).toEqual({ kind: 'unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith({
      event: 'db_operation_failed',
      operation: 'kilo_user_pepper_read',
      errorClass: 'Error',
      sqlState: null,
      reason: 'unknown',
    });

    errorSpy.mockClear();
    const reported = new Error('already reported');
    reportDbFailureOnce('kilo_user_pepper_read', reported);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockClear();
    readKiloUserPepper.mockImplementation(async () => {
      reportDbFailureOnce('kilo_user_pepper_read', reported);
      throw reported;
    });
    // The existing error object is already marked with the shared WeakSet, so it stays at one line.
    expect(await admit()).toEqual({ kind: 'unavailable' });
    expect(errorSpy).not.toHaveBeenCalled();

    errorSpy.mockClear();
    readKiloUserPepper.mockResolvedValue({ pepper: null, blocked: true });
    readInteractiveOrganizationAccess.mockRejectedValue(new Error('sso unavailable'));
    expect(await admit()).toEqual({ kind: 'account_refused' });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('starts the organization check alongside the account read', async () => {
    let accountInFlight = false;
    let sawAccountInFlight = false;
    readKiloUserPepper.mockImplementation(async () => {
      accountInFlight = true;
      await Promise.resolve();
      accountInFlight = false;
      return { pepper: null, blocked: false };
    });
    readInteractiveOrganizationAccess.mockImplementation(async () => {
      sawAccountInFlight = accountInFlight;
      return 'admitted';
    });

    expect(await admit()).toEqual({ kind: 'admitted' });
    expect(sawAccountInFlight).toBe(true);
  });
});
