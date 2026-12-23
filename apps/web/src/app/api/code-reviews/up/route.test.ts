import { setImmediate } from 'node:timers/promises';
import { NextRequest } from 'next/server';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { JWKS_PATH, STS_ISSUERS, WEB_HEALTH_OUTCOME_HEADER } from '@kilocode/sts-contracts';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  STS_URL: 'http://localhost:8825',
}));

const mockCaptureException = jest.fn();

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { CODE_REVIEW_RUNBOOK_URL } from '@/lib/code-reviews/alerting/health-response';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { cloud_agent_code_reviews, kilocode_users, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { GET } from './route';

const REPO = `test-org/code-review-up-${Date.now()}`;
type CodeReviewInsert = typeof cloud_agent_code_reviews.$inferInsert;

function minutesAgo(minutes: number): string {
  return new Date(new Date().getTime() - minutes * 60 * 1000).toISOString();
}

function makeRequest(token: string | null = 'test-monitor-secret') {
  return new NextRequest('http://localhost:3000/api/code-reviews/up', {
    method: 'GET',
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });
}

const STS_ISSUER = STS_ISSUERS.development;
const STS_KID = 'web-health-route-test';

function requestWith(authorization: string) {
  return new NextRequest('http://localhost:3000/api/code-reviews/up', {
    method: 'GET',
    headers: { Authorization: authorization },
  });
}

async function stsBearer(key: CryptoKey, scope: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    client_id: 'web-health-check',
    req: 'web-health-check',
    env: 'development',
    scope,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: STS_KID })
    .setIssuer(STS_ISSUER)
    .setSubject('service:web-health-check')
    .setAudience('web')
    .setJti(crypto.randomUUID())
    .setIssuedAt(iat)
    .setExpirationTime(iat + 300)
    .sign(key);
  return `Bearer ${token}`;
}

describe('GET /api/code-reviews/up', () => {
  let testUser: User;
  let reviewSequence = 0;
  let clock = Date.now();

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  beforeEach(async () => {
    await db.delete(cloud_agent_code_reviews).where(sql`true`);
    mockCaptureException.mockReset();
    process.env.CODE_REVIEW_HEALTH_SECRET = 'test-monitor-secret';
    clock += 61_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
  });

  afterEach(async () => {
    await db.delete(cloud_agent_code_reviews).where(sql`true`);
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  function reviewValues(overrides: Partial<CodeReviewInsert> = {}) {
    const sequence = reviewSequence++;
    const startedAt = minutesAgo(10);
    const completedAt = minutesAgo(5);

    return {
      owned_by_user_id: testUser.id,
      owned_by_organization_id: null,
      repo_full_name: REPO,
      pr_number: sequence + 1,
      pr_url: `https://github.com/${REPO}/pull/${sequence + 1}`,
      pr_title: `Test PR ${sequence + 1}`,
      pr_author: 'octocat',
      base_ref: 'main',
      head_ref: `feature/test-${sequence}`,
      head_sha: `sha-${sequence}`,
      status: 'completed',
      agent_version: 'v2',
      created_at: startedAt,
      updated_at: completedAt,
      started_at: startedAt,
      completed_at: completedAt,
      ...overrides,
    } satisfies CodeReviewInsert;
  }

  it('requires monitor authorization', async () => {
    const response = await GET(makeRequest('wrong-key'));

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ healthy: false });
  });

  it('requires monitor credentials', async () => {
    const response = await GET(makeRequest(null));

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ healthy: false });
  });

  it('keeps the legacy monitor credential in production and refuses both families', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    try {
      const accepted = await GET(makeRequest());
      expect(accepted.status).toBe(200);

      const mixed = await GET(
        new NextRequest('http://localhost:3000/api/code-reviews/up', {
          method: 'GET',
          headers: {
            Authorization: 'Bearer test-monitor-secret',
            'x-internal-api-key': 'fixture',
          },
        })
      );
      expect(mixed.status).toBe(400);
      await expect(mixed.json()).resolves.toEqual({ error: 'invalid_request' });

      // A retired shared secret keeps the route's own answer, never an STS deployment verdict.
      const stale = await GET(makeRequest('retired-monitor-secret'));
      expect(stale.status).toBe(401);
      expect(stale.headers.get('www-authenticate')).toBe('Bearer');
      await expect(stale.json()).resolves.toEqual({ healthy: false });
    } finally {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
    }
  });

  it('accepts a scoped STS token and states its verdict', async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: STS_KID, alg: 'EdDSA' }] };
    const vercel = process.env.VERCEL_ENV;
    const target = process.env.VERCEL_TARGET_ENV;
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      (input instanceof Request ? input.url : String(input)) === `${STS_ISSUER}${JWKS_PATH}`
        ? Response.json(jwks)
        : nativeFetch(input, init)) as typeof fetch;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;

    try {
      const accepted = await GET(
        requestWith(await stsBearer(pair.privateKey, 'web:code-reviews-health.read'))
      );
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');

      const wrongScope = await GET(
        requestWith(await stsBearer(pair.privateKey, 'web:uptime.read'))
      );
      expect(wrongScope.status).toBe(403);

      const invalid = await GET(requestWith(`Bearer ${['invalid', 'token', 'value'].join('.')}`));
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();
    } finally {
      globalThis.fetch = nativeFetch;
      if (vercel === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = vercel;
      if (target === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = target;
    }
  });

  it('accepts the selected review probe key instead of the environment key', async () => {
    installServerSecretRead(
      Object.assign(async () => 'selected-review-key', {
        fromSts: (name: string) => name === 'CODE_REVIEW_HEALTH_SECRET',
      })
    );
    try {
      expect((await GET(makeRequest())).status).toBe(401);
      expect((await GET(makeRequest('selected-review-key'))).status).toBe(200);
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  it('returns healthy when no detectors trip', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      healthy: true,
      alerts: [],
      metadata: {
        runbookUrl: CODE_REVIEW_RUNBOOK_URL,
        timestamp: expect.any(String),
      },
    });
  });

  it('requires monitor configuration', async () => {
    process.env.CODE_REVIEW_HEALTH_SECRET = '';
    const transactionSpy = jest.spyOn(db, 'transaction');
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    await expect(response.json()).resolves.toEqual({ healthy: false });
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('retains the evaluated health result until expiry', async () => {
    const first = await GET(makeRequest());
    const body = await first.json();
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues({ status: 'failed', terminal_reason: 'timeout' }));

    clock += 59_999;
    const second = await GET(makeRequest());
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual(body);

    clock += 1;
    const refreshed = await GET(makeRequest());
    expect(refreshed.status).toBe(503);
    const refreshedBody = await refreshed.json();
    expect(refreshedBody).toMatchObject({
      healthy: false,
      alerts: [expect.objectContaining({ kind: 'error_spike', errorCount: 1 })],
    });

    await db.delete(cloud_agent_code_reviews).where(sql`true`);
    const retained = await GET(makeRequest());
    expect(retained.status).toBe(503);
    await expect(retained.json()).resolves.toEqual(refreshedBody);
  });

  it('authorizes access to evaluated results', async () => {
    await GET(makeRequest());
    const transactionSpy = jest.spyOn(db, 'transaction');
    const response = await GET(makeRequest('different-secret'));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    await expect(response.json()).resolves.toEqual({ healthy: false });
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('shares an active evaluation', async () => {
    const transaction = db.transaction.bind(db);
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      await gate;
      return transaction(callback);
    });
    const first = GET(makeRequest());
    const second = GET(makeRequest());
    try {
      await setImmediate();
      expect(transactionSpy).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const bodies = await Promise.all(responses.map(response => response.json()));
    expect(bodies[0]).toEqual(bodies[1]);
  });

  it('returns 503 with slow-review alert when slow-review rate trips', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        started_at: minutesAgo(71),
        created_at: minutesAgo(71),
        completed_at: minutesAgo(10),
      }),
      ...Array.from({ length: 9 }, () => reviewValues()),
    ]);

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({
      healthy: false,
      alerts: [
        {
          kind: 'slow_reviews',
          label: 'Slow Reviews',
          severity: 'ticket',
          rate: 0.1,
          startedCount: 10,
          slowCount: 1,
          windowMinutes: 120,
          durationMinutes: 60,
          adminUrl: expect.stringContaining('/admin/code-reviews'),
          runbookUrl: CODE_REVIEW_RUNBOOK_URL,
        },
      ],
    });
  });

  it('returns 503 with error-spike alert when error rate trips', async () => {
    await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
        reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
        reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
        reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
        ...Array.from({ length: 16 }, () => reviewValues()),
      ]);

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({
      healthy: false,
      alerts: [
        {
          kind: 'error_spike',
          label: 'Error Spike',
          severity: 'ticket',
          rate: 0.2,
          startedCount: 20,
          errorCount: 4,
          windowMinutes: 30,
          topReason: 'timeout',
          topReasonCount: 4,
          adminUrl: expect.stringContaining('/admin/code-reviews'),
          runbookUrl: CODE_REVIEW_RUNBOOK_URL,
        },
      ],
    });
  });

  it('returns healthy when model-not-found rows reach the error-spike threshold', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({ status: 'cancelled', terminal_reason: 'model_not_found' }),
      reviewValues({
        status: 'failed',
        terminal_reason: null,
        error_message: 'Model not found: kilo/retired-model',
      }),
      reviewValues({ status: 'cancelled', terminal_reason: 'model_not_found' }),
      reviewValues({
        status: 'failed',
        terminal_reason: null,
        error_message: 'Model not found: kilo/another-retired-model',
      }),
      ...Array.from({ length: 16 }, () => reviewValues()),
    ]);

    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ healthy: true, alerts: [] });
  });

  it('still returns an error-spike alert for non-model not-found failures', async () => {
    await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({ status: 'failed', error_message: 'Repository not found' }),
        reviewValues({ status: 'failed', error_message: 'Session not found' }),
        reviewValues({ status: 'failed', error_message: 'Checkout failed' }),
        reviewValues({ status: 'failed', error_message: 'GitHub unavailable' }),
        ...Array.from({ length: 16 }, () => reviewValues()),
      ]);

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({
      healthy: false,
      alerts: [expect.objectContaining({ kind: 'error_spike', errorCount: 4, rate: 0.2 })],
    });
  });

  it('ignores stale queued rows for health', async () => {
    await db.insert(cloud_agent_code_reviews).values(
      Array.from({ length: 20 }, () =>
        reviewValues({
          status: 'queued',
          created_at: minutesAgo(60),
          updated_at: minutesAgo(60),
          started_at: null,
          completed_at: null,
        })
      )
    );

    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ healthy: true, alerts: [] });
  });

  it('returns multiple alerts when multiple detectors trip', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      ...Array.from({ length: 3 }, () =>
        reviewValues({
          started_at: minutesAgo(71),
          created_at: minutesAgo(71),
          completed_at: minutesAgo(10),
        })
      ),
      reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
      reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
      reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
      reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
      reviewValues({ status: 'failed', terminal_reason: 'timeout' }),
      ...Array.from({ length: 17 }, () => reviewValues()),
    ]);

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.healthy).toBe(false);
    const kinds = body.alerts.map((alert: { kind: string }) => alert.kind);
    expect(kinds).toEqual(expect.arrayContaining(['slow_reviews', 'error_spike']));
  });

  it('fails open and captures every detector error to Sentry when the database is unreachable', async () => {
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockRejectedValue(new Error('DB unavailable'));

    try {
      const response = await GET(makeRequest());

      expect(response.status).toBe(200);
      expect(response.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('indeterminate');
      const body = await response.json();
      expect(body).toMatchObject({ healthy: true, alerts: [] });
      expect(mockCaptureException).toHaveBeenCalledTimes(2);
      const detectorTags = mockCaptureException.mock.calls
        .map(call => call[1].tags.detector)
        .sort();
      expect(detectorTags).toEqual(['error_spike', 'slow_reviews']);
      expect(mockCaptureException.mock.calls[0][1]).toMatchObject({
        tags: { endpoint: 'code-reviews/up', source: 'code_review_health_check' },
      });
    } finally {
      transactionSpy.mockRestore();
    }
  });
});
