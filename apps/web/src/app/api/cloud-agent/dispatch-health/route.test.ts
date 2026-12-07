import { NextRequest } from 'next/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

const mockCaptureException = jest.fn();
const mockEvaluateDispatchHealth = jest.fn();
const MONITOR_TOKEN = 'test-dispatch-monitor-token';

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

jest.mock('@/lib/cloud-agent/dispatch-health/detector', () => {
  const actual = jest.requireActual('@/lib/cloud-agent/dispatch-health/detector');
  return {
    ...actual,
    evaluateDispatchHealth: (...args: unknown[]) => mockEvaluateDispatchHealth(...args),
  };
});

import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { CLOUD_AGENT_DISPATCH_RUNBOOK_URL } from '@/lib/cloud-agent/dispatch-health/health-response';
import { PgDialect } from 'drizzle-orm/pg-core';
import { GET } from './route';

const ENDPOINT_URL = 'http://localhost:3000/api/cloud-agent/dispatch-health';

function makeRequest(token: string | null = MONITOR_TOKEN): NextRequest {
  return new NextRequest(ENDPOINT_URL, {
    method: 'GET',
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });
}

function makeLegacyKeyRequest(key: string): NextRequest {
  return new NextRequest(`${ENDPOINT_URL}?key=${key}`, { method: 'GET' });
}

describe('GET /api/cloud-agent/dispatch-health', () => {
  beforeEach(() => {
    mockCaptureException.mockReset();
    mockEvaluateDispatchHealth.mockReset();
    process.env.CLOUD_AGENT_DISPATCH_HEALTH_SECRET = MONITOR_TOKEN;
  });

  it('refuses every caller when the configured secret is empty', async () => {
    process.env.CLOUD_AGENT_DISPATCH_HEALTH_SECRET = '';
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const response = await GET(makeRequest('any-token'));

      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ healthy: false });
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('rejects requests with no authorization header without querying the database', async () => {
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const response = await GET(makeRequest(null));

      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ healthy: false });
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('rejects requests with a wrong bearer token without querying the database', async () => {
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const response = await GET(makeRequest('wrong-token'));

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ healthy: false });
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('keeps the legacy monitor credential in production and refuses both families', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      const execute = jest.fn().mockResolvedValue({ rows: [] });
      return callback({ execute } as never);
    });

    try {
      expect((await GET(makeRequest())).status).toBe(200);

      const mixed = await GET(
        new NextRequest(ENDPOINT_URL, {
          method: 'GET',
          headers: { Authorization: `Bearer ${MONITOR_TOKEN}`, 'x-internal-api-key': 'fixture' },
        })
      );
      expect(mixed.status).toBe(400);
      await expect(mixed.json()).resolves.toEqual({ error: 'invalid_request' });
    } finally {
      transactionSpy.mockRestore();
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
    }
  });

  it('refuses a token supplied only through the query string', async () => {
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const response = await GET(makeLegacyKeyRequest(MONITOR_TOKEN));

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ healthy: false });
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('accepts the selected dispatch probe key instead of the environment key', async () => {
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    installServerSecretRead(
      Object.assign(async () => 'selected-dispatch-key', {
        fromSts: (name: string) => name === 'CLOUD_AGENT_DISPATCH_HEALTH_SECRET',
      })
    );
    try {
      expect((await GET(makeRequest())).status).toBe(401);
      expect(mockEvaluateDispatchHealth).not.toHaveBeenCalled();
      const response = await GET(makeRequest('selected-dispatch-key'));
      expect(response.status).toBe(200);
      expect(mockEvaluateDispatchHealth).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  it('returns a completed healthy response when the detector is healthy', async () => {
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      const execute = jest.fn().mockResolvedValue({ rows: [] });
      return callback({ execute } as never);
    });

    try {
      const response = await GET(makeRequest());

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({
        healthy: true,
        alerts: [],
        metadata: {
          timestamp: expect.any(String),
          runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          evaluationStatus: 'completed',
          detector: {
            cohortWindowMinutes: 15,
            dispatchGraceMinutes: 5,
            stuckRateThreshold: 0.1,
            minimumAffectedSessions: 3,
          },
        },
      });
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      expect(mockEvaluateDispatchHealth).toHaveBeenCalledTimes(1);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('sets the 10-second statement timeout before detector SQL', async () => {
    const events: string[] = [];
    const execute = jest.fn().mockImplementation(async () => {
      events.push('execute');
      return { rows: [] };
    });
    mockEvaluateDispatchHealth.mockImplementation(
      async (database: { execute: (query: unknown) => Promise<unknown> }) => {
        events.push('detector');
        await database.execute(sql`SELECT 1`);
        return { tripped: false };
      }
    );
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockImplementation(async callback => callback({ execute } as never));

    try {
      const response = await GET(makeRequest());

      expect(response.status).toBe(200);
      expect(events).toEqual(['execute', 'detector', 'execute']);
      expect(execute).toHaveBeenCalledTimes(2);
      const timeoutQuery = new PgDialect().sqlToQuery(execute.mock.calls[0][0]).sql;
      expect(timeoutQuery).toBe("SET LOCAL statement_timeout = '10000'");
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('captures transaction failures and fails open without exposing the error', async () => {
    const errorMessage = 'database credentials leaked in error';
    const transactionSpy = jest.spyOn(db, 'transaction').mockRejectedValue(new Error(errorMessage));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      const response = await GET(makeRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({
        healthy: true,
        alerts: [],
        metadata: {
          timestamp: expect.any(String),
          runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          evaluationStatus: 'failed_open',
          detector: {
            cohortWindowMinutes: 15,
            dispatchGraceMinutes: 5,
            stuckRateThreshold: 0.1,
            minimumAffectedSessions: 3,
          },
        },
      });
      expect(JSON.stringify(body)).not.toContain(errorMessage);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException.mock.calls[0][1]).toEqual({
        tags: {
          endpoint: 'cloud-agent/dispatch-health',
          source: 'cloud_agent_dispatch_health_check',
          detector: 'stuck_dispatch_rate',
        },
      });
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });

  it('returns one ticket alert when the detector trips', async () => {
    mockEvaluateDispatchHealth.mockResolvedValue({
      tripped: true,
      details: {
        eligibleRunCount: 30,
        stuckRunCount: 3,
        affectedSessionCount: 3,
        stuckRate: 0.1,
        oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
      },
    });
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      const execute = jest.fn().mockResolvedValue({ rows: [] });
      return callback({ execute } as never);
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

    try {
      const response = await GET(makeRequest());

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        healthy: false,
        alerts: [
          {
            kind: 'stuck_dispatch_rate',
            label: 'Stuck Dispatch Rate',
            severity: 'ticket',
            eligibleRunCount: 30,
            stuckRunCount: 3,
            affectedSessionCount: 3,
            stuckRate: 0.1,
            oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
            runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          },
        ],
        metadata: {
          timestamp: expect.any(String),
          runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          evaluationStatus: 'completed',
          detector: {
            cohortWindowMinutes: 15,
            dispatchGraceMinutes: 5,
            stuckRateThreshold: 0.1,
            minimumAffectedSessions: 3,
          },
        },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        '[cloud-agent/dispatch-health] returning 503: detector tripped',
        {
          eligibleRunCount: 30,
          stuckRunCount: 3,
          affectedSessionCount: 3,
          stuckRate: 0.1,
          oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
        }
      );
    } finally {
      warnSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });
});
