import { describe, it, expect, beforeEach } from '@jest/globals';
import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  credit_transactions,
  device_auth_requests,
  kilocode_users,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { admitShellSecurityScan } from '@/lib/shell-security/rate-limiter';
import { trackShellSecurityScanCompleted } from '@/lib/shell-security/posthog-tracking';
import { RATE_LIMIT_PER_DAY } from '@/lib/shell-security/schemas';

// Capture after() callbacks so we can flush them in tests
let afterCallbacks: (() => Promise<void>)[] = [];

jest.mock('next/server', () => {
  return {
    ...(jest.requireActual('next/server') as Record<string, unknown>),
    after: (fn: () => Promise<void>) => {
      afterCallbacks.push(fn);
    },
  };
});

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/shell-security/rate-limiter');
jest.mock('@/lib/shell-security/posthog-tracking');
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedAdmitScan = jest.mocked(admitShellSecurityScan);
const mockedTrackScan = jest.mocked(trackShellSecurityScanCompleted);

function setUserAuth(id = 'user-123') {
  mockedGetUserFromAuth.mockResolvedValue({
    user: { id } as User,
    authFailedResponse: null,
    organizationId: 'org-456',
  });
}

// A verified personal UTS bearer: the gate admits it with no organization.
function setUtsUserAuth(id: string) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: { id } as User,
    authFailedResponse: null,
    userBearerFamily: 'uts',
  });
}

function setRateLimitAllowed(remaining = RATE_LIMIT_PER_DAY) {
  mockedAdmitScan.mockResolvedValue({ allowed: true, remaining });
}

function setRateLimitExceeded() {
  mockedAdmitScan.mockResolvedValue({ allowed: false, remaining: 0 });
}

async function flushAfterCallbacks() {
  for (const fn of afterCallbacks) {
    await fn();
  }
  afterCallbacks = [];
}

const VALID_BODY = {
  apiVersion: '2026-04-01',
  source: { platform: 'openclaw', method: 'plugin', pluginVersion: '1.0.0' },
  audit: {
    ts: 1775491369820,
    summary: { critical: 1, warn: 0, info: 1 },
    findings: [
      {
        checkId: 'fs.config.perms_world_readable',
        severity: 'critical',
        title: 'Config file is world-readable',
        detail: '/root/.openclaw/openclaw.json mode=644',
        remediation: 'chmod 600 /root/.openclaw/openclaw.json',
      },
      {
        checkId: 'summary.attack_surface',
        severity: 'info',
        title: 'Attack surface summary',
        detail: 'groups: open=0',
        remediation: null,
      },
    ],
    deep: { gateway: { attempted: true, ok: true } },
    secretDiagnostics: [],
  },
  publicIp: '1.2.3.4',
};

function makeRequest(
  body: unknown = VALID_BODY,
  headers: Record<string, string> = { authorization: 'Bearer synthetic-token' }
) {
  return new Request('http://localhost:3000/api/shell-security/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('POST /api/shell-security/analyze', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    afterCallbacks = [];
  });

  it('refuses a cross-site cookie submission before authenticating it', async () => {
    const { POST } = await import('./route');

    const response = await POST(
      makeRequest(VALID_BODY, {
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.example',
      }) as never
    );

    expect(response.status).toBe(403);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedAdmitScan).not.toHaveBeenCalled();
  });

  it.each([
    ['an oversized body', { ...VALID_BODY, pad: 'x'.repeat(1024 * 1024) }, 413],
    [
      'an overlong plugin version',
      {
        ...VALID_BODY,
        source: { ...VALID_BODY.source, pluginVersion: `1.0.0-${'x'.repeat(128)}` },
      },
      400,
    ],
    [
      'an overlong OpenClaw version',
      { ...VALID_BODY, source: { ...VALID_BODY.source, openclawVersion: 'x'.repeat(129) } },
      400,
    ],
  ])('refuses %s without logging or recording it', async (_label, body, status) => {
    setUserAuth();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { POST } = await import('./route');

    const response = await POST(makeRequest(body) as never);

    expect(response.status).toBe(status);
    expect(log).not.toHaveBeenCalled();
    expect(mockedAdmitScan).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('returns 401 when not authenticated', async () => {
    const authFailedResponse = NextResponse.json(failureResult('Unauthorized'), { status: 401 });
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse,
    });

    const { POST } = await import('./route');
    const response = await POST(makeRequest() as never);
    expect(response).toBe(authFailedResponse);
  });

  it('returns 400 for invalid JSON', async () => {
    setUserAuth();
    const { POST } = await import('./route');

    const badRequest = new Request('http://localhost:3000/api/shell-security/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: 'Bearer synthetic-token' },
      body: 'not-json',
    });

    const response = await POST(badRequest as never);
    expect(response.status).toBe(400);

    const data = await response.json();
    expect(data.error.code).toBe('invalid_payload');
  });

  it('returns 400 for wrong apiVersion', async () => {
    setUserAuth();
    const { POST } = await import('./route');

    const response = await POST(makeRequest({ ...VALID_BODY, apiVersion: '2025-01-01' }) as never);
    expect(response.status).toBe(400);

    const data = await response.json();
    expect(data.error.code).toBe('invalid_api_version');
  });

  it('returns 400 for invalid payload', async () => {
    setUserAuth();
    const { POST } = await import('./route');

    const response = await POST(
      makeRequest({ apiVersion: '2026-04-01', source: { platform: 'bad' } }) as never
    );
    expect(response.status).toBe(400);

    const data = await response.json();
    expect(data.error.code).toBe('invalid_payload');
  });

  it('returns a readable zod error in the invalid_payload message, not [object Object]', async () => {
    // Regression guard: the error formatter uses
    //   JSON.stringify(z.treeifyError(parseResult.error))
    // inside a template literal. Before this fix it was
    //   ${z.treeifyError(parseResult.error)}
    // which produced "Invalid request body: [object Object]" — genuinely
    // unusable for debugging. If someone drops the JSON.stringify() call,
    // this test fails.
    setUserAuth();
    const { POST } = await import('./route');

    const response = await POST(
      makeRequest({ apiVersion: '2026-04-01', source: { platform: 'bad' } }) as never
    );
    const data = await response.json();
    expect(data.error.code).toBe('invalid_payload');
    expect(typeof data.error.message).toBe('string');
    expect(data.error.message).not.toContain('[object Object]');
    // Should surface some field-level info from the zod tree output.
    expect(data.error.message.length).toBeGreaterThan(30);
  });

  it('returns 200 with the discontinuation notice for valid request', async () => {
    setUserAuth();
    setRateLimitAllowed();
    const { POST } = await import('./route');

    const response = await POST(makeRequest() as never);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.apiVersion).toBe('2026-04-01');
    expect(data.status).toBe('success');
    // The plugin renders report.markdown verbatim, so the notice must land there.
    expect(data.report.markdown).toContain('discontinued');
    expect(data.report.markdown).toContain('openclaw plugins uninstall shell-security');
    // No analysis is performed anymore — structured fields are benign stubs.
    expect(data.report.summary).toEqual({ critical: 0, warn: 0, info: 0, passed: 0 });
    expect(data.report.findings).toEqual([]);
    expect(data.report.recommendations).toEqual([]);
    expect(data.report.grade).toBe('A');
    expect(data.report.score).toBe(100);
  });

  it('returns the same discontinuation notice for kiloclaw source', async () => {
    setUserAuth();
    setRateLimitAllowed();
    const { POST } = await import('./route');

    const kiloClawBody = {
      ...VALID_BODY,
      source: { platform: 'kiloclaw', method: 'plugin', pluginVersion: '1.0.0' },
    };
    const response = await POST(makeRequest(kiloClawBody) as never);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.report.markdown).toContain('discontinued');
    expect(data.report.findings).toEqual([]);
  });

  it('returns 429 when rate limit exceeded, without logging or reporting a scan', async () => {
    setUserAuth();
    setRateLimitExceeded();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { POST } = await import('./route');

    const response = await POST(makeRequest() as never);
    expect(response.status).toBe(429);

    const data = await response.json();
    expect(data.error.code).toBe('rate_limited');
    expect(log).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(0);
    log.mockRestore();
  });

  it('grants no credit to a validated new account that paired the plugin itself', async () => {
    const user = await insertTestUser({ has_validation_stytch: true });
    try {
      await db.insert(device_auth_requests).values({
        kilo_user_id: user.id,
        status: 'consumed',
        created_at: new Date(Date.parse(user.created_at) - 60_000).toISOString(),
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
      mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
      setRateLimitAllowed();
      const { POST } = await import('./route');

      const response = await POST(makeRequest() as never);

      expect(response.status).toBe(200);
      expect(
        await db.$count(credit_transactions, eq(credit_transactions.kilo_user_id, user.id))
      ).toBe(0);
    } finally {
      await db.delete(credit_transactions).where(eq(credit_transactions.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });

  it('records scan synchronously before response', async () => {
    setUserAuth();
    setRateLimitAllowed();
    const { POST } = await import('./route');

    const response = await POST(makeRequest() as never);
    expect(response.status).toBe(200);

    // DB write happens synchronously (before response), not in after()
    expect(mockedAdmitScan).toHaveBeenCalledWith(
      'user-123',
      'org-456',
      expect.objectContaining({
        apiVersion: '2026-04-01',
        source: expect.objectContaining({ platform: 'openclaw' }),
      })
    );
  });

  it('fires PostHog event in after() callback', async () => {
    setUserAuth();
    setRateLimitAllowed();
    const { POST } = await import('./route');

    await POST(makeRequest() as never);

    // PostHog fires in after() — not yet called
    expect(mockedTrackScan).not.toHaveBeenCalled();

    await flushAfterCallbacks();

    expect(mockedTrackScan).toHaveBeenCalledWith(
      expect.objectContaining({
        distinctId: 'user-123',
        userId: 'user-123',
        organizationId: 'org-456',
        sourcePlatform: 'openclaw',
        // Stub report values — no analysis runs anymore.
        findingsCritical: 0,
        grade: 'A',
        score: 100,
      })
    );
  });

  it('logs the account id for a scan without a UTS bearer', async () => {
    setUserAuth();
    setRateLimitAllowed();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { POST } = await import('./route');

    await POST(makeRequest() as never);

    expect(log).toHaveBeenCalledWith('[ShellSecurity] scan', {
      userId: 'user-123',
      pluginVersion: '1.0.0',
      openclawVersion: undefined,
      sourcePlatform: 'openclaw',
      sourceMethod: 'plugin',
    });
    log.mockRestore();
  });

  it('keeps the account id and public IP out of a UTS scan log, analytics and Sentry', async () => {
    const subject = 'uts-subject-789';
    setUtsUserAuth(subject);
    setRateLimitAllowed();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const { POST } = await import('./route');

    // Version strings are caller text: a dotted number can be an IP address or a numeric id.
    const pluginVersion = '4815162342.0.0';
    const openclawVersion = '203.0.113.7';
    const response = await POST(
      makeRequest({
        ...VALID_BODY,
        source: { ...VALID_BODY.source, pluginVersion, openclawVersion },
      }) as never
    );
    expect(response.status).toBe(200);

    // No PostHog event is queued: its distinct id and payload carry the identifiers.
    expect(afterCallbacks).toHaveLength(0);
    await flushAfterCallbacks();
    expect(mockedTrackScan).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();

    expect(log).toHaveBeenCalledWith('[ShellSecurity] scan', {
      sourcePlatform: 'openclaw',
      sourceMethod: 'plugin',
    });
    const logged = JSON.stringify(log.mock.calls);
    for (const value of [subject, VALID_BODY.publicIp, pluginVersion, openclawVersion]) {
      expect(logged).not.toContain(value);
    }
    log.mockRestore();

    // The private rate limit and scan ledger still key on the account.
    expect(mockedAdmitScan).toHaveBeenCalledWith(
      subject,
      undefined,
      expect.objectContaining({ publicIp: VALID_BODY.publicIp })
    );
  });

  describe('when the scan store fails', () => {
    const subject = 'uts-subject-789';
    // A Drizzle query error names the statement's bound parameters.
    const storeError = new Error(
      `Failed query: insert into "security_advisor_scans" params: ${subject},${VALID_BODY.publicIp}`
    );

    it('answers a UTS request with the fixed internal_error', async () => {
      setUtsUserAuth(subject);
      mockedAdmitScan.mockRejectedValue(storeError);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      const { POST } = await import('./route');

      const response = await POST(makeRequest() as never);

      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        apiVersion: '2026-04-01',
        status: 'error',
        error: {
          code: 'internal_error',
          message: 'The security checkup is temporarily unavailable.',
        },
      });
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith('[ShellSecurity] scan store failed');
      const output = JSON.stringify([text, log.mock.calls, error.mock.calls]);
      expect(output).not.toContain(subject);
      expect(output).not.toContain(VALID_BODY.publicIp);
      log.mockRestore();
      error.mockRestore();

      expect(afterCallbacks).toHaveLength(0);
      expect(mockedTrackScan).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    });

    it('rethrows the error unchanged without a UTS bearer', async () => {
      setUserAuth(subject);
      mockedAdmitScan.mockRejectedValue(storeError);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const { POST } = await import('./route');

      await expect(POST(makeRequest() as never)).rejects.toBe(storeError);
      log.mockRestore();
    });
  });
});
