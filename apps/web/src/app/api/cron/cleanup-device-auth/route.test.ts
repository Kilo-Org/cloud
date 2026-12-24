beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn(() => ({ outcome: 'failed', exception_name: 'Error' })),
  emitScheduledJobEvent: jest.fn(),
}));

jest.mock('@/lib/device-auth/desktop-poll-token-provenance', () => ({
  cleanupExpiredDesktopProvenance: jest.fn(),
}));
jest.mock('@/lib/device-auth/device-auth', () => ({ cleanupExpiredDeviceAuthRequests: jest.fn() }));
jest.mock('@/lib/auth/native-admission', () => ({ cleanupExpiredAdmissionChallenges: jest.fn() }));
jest.mock('@/lib/auth/pending-link', () => ({ cleanupExpiredPendingAuthLinks: jest.fn() }));
jest.mock('@/lib/auth/device-sessions', () => ({
  cleanupExpiredDeviceRefreshTokens: jest.fn(),
}));
jest.mock('@/lib/auth/passkey', () => ({
  cleanupExpiredPasskeyRows: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  cleanupExpiredBrowserAuthorityRows: jest.fn(),
}));
jest.mock('@/lib/kiloclaw/access-codes', () => ({ cleanupExpiredAccessCodes: jest.fn() }));
jest.mock('@/lib/integrations/github/install-state', () => ({
  cleanupExpiredInstallStates: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/admin/step-up-store', () => ({
  cleanupExpiredSessionStepUpRows: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  cleanupExpiredWebSessionRevocations: jest.fn(),
  cleanupExpiredWebSessionSignOutAttempts: jest.fn(),
}));
jest.mock('@/lib/app-shell/handoff-token', () => ({
  cleanupExpiredAppShellHandoffTokens: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  pruneProviderOAuthAttempts: jest.fn(),
}));
jest.mock('@/lib/bot-grants', () => ({
  flushPendingBotGrantRevocations: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/github/forge-grant', () => ({
  retireGitHubForgeGrants: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
}));

import { cleanupExpiredDesktopProvenance } from '@/lib/device-auth/desktop-poll-token-provenance';
import { cleanupExpiredDeviceAuthRequests } from '@/lib/device-auth/device-auth';
import { cleanupExpiredBrowserAuthorityRows } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { cleanupExpiredAdmissionChallenges } from '@/lib/auth/native-admission';
import { cleanupExpiredPendingAuthLinks } from '@/lib/auth/pending-link';
import { cleanupExpiredDeviceRefreshTokens } from '@/lib/auth/device-sessions';
import { cleanupExpiredPasskeyRows } from '@/lib/auth/passkey';
import { cleanupExpiredAccessCodes } from '@/lib/kiloclaw/access-codes';
import { cleanupExpiredInstallStates } from '@/lib/integrations/github/install-state';
import { cleanupExpiredSessionStepUpRows } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  cleanupExpiredWebSessionRevocations,
  cleanupExpiredWebSessionSignOutAttempts,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { cleanupExpiredAppShellHandoffTokens } from '@/lib/app-shell/handoff-token';
import { pruneProviderOAuthAttempts } from '@/lib/integrations/provider-oauth-attempts';
import { flushPendingBotGrantRevocations } from '@/lib/bot-grants';
import { retireGitHubForgeGrants } from '@/lib/integrations/platforms/github/forge-grant';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { GET } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

describe('GET /api/cron/cleanup-device-auth', () => {
  beforeEach(() => jest.clearAllMocks());

  // An empty selected secret is unreadable (retryable 503); any other read failure is a 401.
  it.each([
    ['empty', 503],
    ['denied', 401],
  ])('refuses a literal empty bearer with an %s selected secret as %i', async (failure, status) => {
    const originalRead = globalThis.__kilocodeServerSecretRead;
    const request = new Request('http://localhost/api/cron/cleanup-device-auth');
    // WHATWG Headers trims the trailing space; preserve it here to exercise the comparison.
    jest.spyOn(request.headers, 'get').mockReturnValue('Bearer ');
    installServerSecretRead(
      Object.assign(
        async () => {
          if (failure === 'denied') throw new Error('selected read denied');
          return '';
        },
        { fromSts: () => true }
      )
    );

    try {
      expect((await GET(request)).status).toBe(status);
      expect(cleanupExpiredDeviceAuthRequests).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
      jest.restoreAllMocks();
    }
  });

  it.each([false, true])('emits cleanup counts when provenance sweep fails: %s', async fails => {
    if (fails) {
      jest.mocked(cleanupExpiredDesktopProvenance).mockRejectedValueOnce(new Error('sweep failed'));
    }
    jest.mocked(cleanupExpiredDeviceAuthRequests).mockResolvedValue(2);
    jest.mocked(cleanupExpiredDeviceRefreshTokens).mockResolvedValue(7);
    jest.mocked(cleanupExpiredAdmissionChallenges).mockResolvedValue(1);
    jest.mocked(cleanupExpiredPendingAuthLinks).mockResolvedValue(11);
    jest
      .mocked(cleanupExpiredPasskeyRows)
      .mockResolvedValue({ challenges: 5, tickets: 6, managementAuthorizations: 2 });
    jest.mocked(cleanupExpiredAccessCodes).mockResolvedValue(3);
    jest.mocked(cleanupExpiredInstallStates).mockResolvedValue(4);
    jest.mocked(cleanupExpiredSessionStepUpRows).mockResolvedValue({ challenges: 8, proofs: 9 });
    jest.mocked(cleanupExpiredWebSessionRevocations).mockResolvedValue(12);
    jest.mocked(cleanupExpiredWebSessionSignOutAttempts).mockResolvedValue(13);
    jest.mocked(cleanupExpiredAppShellHandoffTokens).mockResolvedValue(10);

    const response = await GET(
      new Request('http://localhost/api/cron/cleanup-device-auth', {
        headers: { authorization: 'Bearer cron-secret' },
      })
    );

    expect(response.status).toBe(200);
    expect(cleanupExpiredDesktopProvenance).toHaveBeenCalledTimes(1);
    expect(cleanupExpiredBrowserAuthorityRows).toHaveBeenCalledTimes(1);
    expect(cleanupExpiredWebSessionRevocations).toHaveBeenCalledTimes(1);
    expect(cleanupExpiredWebSessionSignOutAttempts).toHaveBeenCalledTimes(1);
    expect(pruneProviderOAuthAttempts).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
      outcome: 'succeeded',
      deleted_device_auth_request_count: 2,
      deleted_refresh_token_count: 7,
      deleted_admission_challenge_count: 1,
      deleted_pending_auth_link_count: 11,
      deleted_passkey_challenge_count: 5,
      deleted_passkey_sign_in_ticket_count: 6,
      deleted_passkey_management_authorization_count: 2,
      deleted_access_code_count: 3,
      deleted_install_state_count: 4,
      deleted_app_shell_handoff_token_count: 10,
      deleted_step_up_challenge_count: 8,
      deleted_step_up_proof_count: 9,
      deleted_revoked_web_session_count: 12,
      deleted_web_session_signout_attempt_count: 13,
    });
  });

  it('runs independent cleanup stages with bounded concurrency', async () => {
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const track = async <T>(value: T): Promise<T> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await gate;
        return value;
      } finally {
        active -= 1;
      }
    };

    jest.mocked(cleanupExpiredDeviceAuthRequests).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredDeviceRefreshTokens).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredAdmissionChallenges).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredPendingAuthLinks).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredBrowserAuthorityRows).mockImplementationOnce(() => track(undefined));
    jest.mocked(retireGitHubForgeGrants).mockImplementationOnce(() => track(undefined));
    jest.mocked(pruneProviderOAuthAttempts).mockImplementationOnce(() => track(undefined));
    jest
      .mocked(cleanupExpiredPasskeyRows)
      .mockImplementationOnce(() =>
        track({ challenges: 1, tickets: 1, managementAuthorizations: 1 })
      );
    jest.mocked(cleanupExpiredAccessCodes).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredInstallStates).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredAppShellHandoffTokens).mockImplementationOnce(() => track(1));
    jest
      .mocked(cleanupExpiredSessionStepUpRows)
      .mockImplementationOnce(() => track({ challenges: 1, proofs: 1 }));
    jest.mocked(cleanupExpiredWebSessionRevocations).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredWebSessionSignOutAttempts).mockImplementationOnce(() => track(1));
    jest.mocked(cleanupExpiredDesktopProvenance).mockImplementationOnce(() => track(undefined));
    jest.mocked(flushPendingBotGrantRevocations).mockImplementationOnce(() => track(undefined));

    const pending = GET(
      new Request('https://example.test/api/cron/cleanup-device-auth', {
        headers: { authorization: 'Bearer cron-secret' },
      })
    );

    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(maxActive).toBe(4);
    } finally {
      release();
    }

    const response = await pending;
    expect(response.status).toBe(200);
    expect(maxActive).toBe(4);
    expect(cleanupExpiredDeviceAuthRequests).toHaveBeenCalledTimes(1);
    expect(cleanupExpiredDesktopProvenance).toHaveBeenCalledTimes(1);
    expect(flushPendingBotGrantRevocations).toHaveBeenCalledTimes(1);
  });

  it('emits one failure event then rethrows a cleanup error', async () => {
    jest.mocked(cleanupExpiredDeviceAuthRequests).mockRejectedValue(new Error('cleanup failed'));

    await expect(
      GET(
        new Request('http://localhost/api/cron/cleanup-device-auth', {
          headers: { authorization: 'Bearer cron-secret' },
        })
      )
    ).rejects.toThrow('cleanup failed');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
      outcome: 'failed',
      exception_name: 'Error',
    });
  });
});
