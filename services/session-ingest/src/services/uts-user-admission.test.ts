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

import { admitVerifiedUtsUser } from './uts-user-admission';
import { reportDbFailureOnce } from '../util/db-failure';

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

  it('logs bounded attribution for unmarked account and organization lookup failures', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const accountFailure = Object.assign(new Error('secret account detail'), { code: '08006' });
      readKiloUserPepper.mockRejectedValue(accountFailure);
      expect(await admit()).toEqual({ kind: 'unavailable' });
      expect(consoleError).toHaveBeenCalledWith({
        event: 'uts_user_admission_unavailable',
        stage: 'account_read',
        errorClass: 'Error',
        sqlState: '08006',
        reason: 'connection_lost',
      });

      consoleError.mockClear();
      readKiloUserPepper.mockResolvedValue({ pepper: null, blocked: false });
      const organizationFailure = Object.assign(new Error('secret org detail'), {
        code: '57014',
      });
      readInteractiveOrganizationAccess.mockRejectedValue(organizationFailure);
      expect(await admit()).toEqual({ kind: 'unavailable' });
      expect(consoleError).toHaveBeenCalledWith({
        event: 'uts_user_admission_unavailable',
        stage: 'organization_access_read',
        errorClass: 'Error',
        sqlState: '57014',
        reason: 'statement_timeout',
      });
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not repeat an account failure already reported by the database layer', async () => {
    const failure = Object.assign(new Error('secret account detail'), { code: '08006' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      reportDbFailureOnce('kilo_user_pepper_read', failure);
      consoleError.mockClear();
      readKiloUserPepper.mockRejectedValue(failure);
      expect(await admit()).toEqual({ kind: 'unavailable' });
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('reports a synchronous organization lookup setup failure with bounded fields', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = Object.assign(new Error('secret setup detail'), { code: '53300' });
    getWorkerDb.mockImplementationOnce(() => {
      throw failure;
    });
    try {
      expect(await admit()).toEqual({ kind: 'unavailable' });
      expect(consoleError).toHaveBeenCalledWith({
        event: 'uts_user_admission_unavailable',
        stage: 'organization_access_read',
        errorClass: 'Error',
        sqlState: '53300',
        reason: 'connection_limit',
      });
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('refuses an expired token at the exact boundary', async () => {
    expect(await admit({ exp: NOW_SECONDS })).toEqual({ kind: 'expired' });
    expect(await admit({ exp: NOW_SECONDS + 1 })).toEqual({ kind: 'admitted' });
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
