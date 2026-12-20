/**
 * Unit tests for the signup-source parsing helper. Pins the monetary
 * attribution decision: which callback paths qualify a signup for the
 * OpenClaw Security Advisor product-specific bonus, and which don't.
 *
 * A callback qualifies only when the code resolves to a live, pending,
 * server-issued device_auth_requests row. Syntactically valid but
 * fabricated, expired, or already-settled codes must not attribute.
 */

jest.mock('@/lib/device-auth/device-auth', () => ({
  getDeviceAuthRequest: jest.fn(),
  isDeviceAuthRequestExpired: jest.fn(),
}));

import { getDeviceAuthRequest, isDeviceAuthRequestExpired } from '@/lib/device-auth/device-auth';
import { isOpenclawAdvisorCallback } from './signup-source';

const mockGetDeviceAuthRequest = jest.mocked(getDeviceAuthRequest);
const mockIsDeviceAuthRequestExpired = jest.mocked(isDeviceAuthRequestExpired);

function pendingRequest(overrides: Record<string, unknown> = {}) {
  return {
    status: 'pending',
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  } as unknown as Awaited<ReturnType<typeof getDeviceAuthRequest>>;
}

describe('isOpenclawAdvisorCallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetDeviceAuthRequest.mockResolvedValue(pendingRequest());
    mockIsDeviceAuthRequestExpired.mockReturnValue(false);
  });

  describe('positive cases — attributes to the advisor', () => {
    it('matches /openclaw-advisor with a live pending device-auth code', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=ABCD-1234')).toBe(true);
      expect(mockGetDeviceAuthRequest).toHaveBeenCalledWith('ABCD-1234');
    });

    it('matches a lower-case code typed without the separator when it resolves', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=abcd1234')).toBe(true);
    });

    it('matches when additional query params follow the code', async () => {
      // Extra params like utm tags or state are allowed to pass through.
      expect(
        await isOpenclawAdvisorCallback('/openclaw-advisor?code=ABCD-1234&utm_source=plugin')
      ).toBe(true);
    });

    it('matches when the code param is not first in the query string', async () => {
      expect(
        await isOpenclawAdvisorCallback('/openclaw-advisor?utm_source=plugin&code=ABCD-1234')
      ).toBe(true);
    });
  });

  describe('negative cases — must not attribute', () => {
    it('rejects null callbackPath', async () => {
      expect(await isOpenclawAdvisorCallback(null)).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects undefined callbackPath', async () => {
      expect(await isOpenclawAdvisorCallback(undefined)).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects empty string', async () => {
      expect(await isOpenclawAdvisorCallback('')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects bare /openclaw-advisor with no query', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects /openclaw-advisor with empty code value', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects /openclaw-advisor with malformed code (invalid chars)', async () => {
      // `.` and `_` survive URL parsing but are outside the device-auth
      // charset `[A-Za-z0-9-]`.
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=ab.cd')).toBe(false);
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=ab_cd')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects /openclaw-advisor with code longer than 16 chars', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=ABCDEFGHIJKLMNOPQ')).toBe(
        false
      );
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects a code that does not match the stored XXXX-XXXX shape without querying', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=A1')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects the sibling path /openclaw-advisor-fake even with a valid code', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor-fake?code=ABCD-1234')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects /openclaw-advisory (typo-sibling) even with a valid code', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisory?code=ABCD-1234')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects a generic device-auth callback', async () => {
      expect(await isOpenclawAdvisorCallback('/device-auth?code=ABCD-1234')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects other product entry points', async () => {
      expect(await isOpenclawAdvisorCallback('/claw?code=ABCD-1234')).toBe(false);
      expect(await isOpenclawAdvisorCallback('/cloud?code=ABCD-1234')).toBe(false);
      expect(await isOpenclawAdvisorCallback('/install?code=ABCD-1234')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });

    it('rejects a fabricated code that has no device-auth request row', async () => {
      mockGetDeviceAuthRequest.mockResolvedValue(
        undefined as unknown as Awaited<ReturnType<typeof getDeviceAuthRequest>>
      );
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=ABCD-1234')).toBe(false);
    });

    it('rejects an expired device-auth request', async () => {
      mockIsDeviceAuthRequestExpired.mockReturnValue(true);
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=ABCD-1234')).toBe(false);
    });

    it.each(['approved', 'denied', 'consumed', 'expired'] as const)(
      'rejects a %s device-auth request',
      async status => {
        mockGetDeviceAuthRequest.mockResolvedValue(pendingRequest({ status }));
        expect(await isOpenclawAdvisorCallback('/openclaw-advisor?code=ABCD-1234')).toBe(false);
      }
    );
  });

  describe('edge cases', () => {
    it('accepts a trailing slash on /openclaw-advisor/', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor/?code=ABCD-1234')).toBe(true);
    });

    it('rejects the openclaw-advisor path when a fragment carries the code', async () => {
      expect(await isOpenclawAdvisorCallback('/openclaw-advisor#code=ABCD-1234')).toBe(false);
      expect(mockGetDeviceAuthRequest).not.toHaveBeenCalled();
    });
  });
});
