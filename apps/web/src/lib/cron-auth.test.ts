import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  cronAuthorizationRefusal,
  isCronAuthorizationValid,
  logCronAuthorizationRefusal,
} from '@/lib/cron-auth';
import type * as CounterRedisModule from '@/tests/helpers/counter-redis.helper';
import { counterRedis } from '@/tests/helpers/counter-redis.helper';

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () =>
    jest
      .requireActual<typeof CounterRedisModule>('@/tests/helpers/counter-redis.helper')
      .counterRedis.getClient(),
}));

const mockSentryLog = jest.fn();
const mockSentryLogger = jest.fn((..._args: unknown[]) => mockSentryLog);
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: (...args: unknown[]) => mockSentryLogger(...args),
}));

describe('cron authorization refusal logging', () => {
  const request = (authorization?: string) =>
    new Request('https://example.test/api/cron/fixture', {
      headers: authorization === undefined ? {} : { authorization },
    });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('warns for a named job with an invalid authorization header', () => {
    logCronAuthorizationRefusal(
      request('Bearer wrong-secret'),
      new Response(null, { status: 401 }),
      'dispatch-spend-alerts'
    );

    expect(mockSentryLogger).toHaveBeenCalledWith('cron', 'warning');
    expect(mockSentryLog).toHaveBeenCalledTimes(1);
    expect(mockSentryLog).toHaveBeenCalledWith(
      'SECURITY: Invalid dispatch-spend-alerts CRON authorization attempt: Invalid authorization header'
    );
  });

  it('warns for a named job with a missing authorization header', () => {
    logCronAuthorizationRefusal(
      request(),
      new Response(null, { status: 401 }),
      'dispatch-spend-alerts'
    );

    expect(mockSentryLog).toHaveBeenCalledTimes(1);
    expect(mockSentryLog).toHaveBeenCalledWith(
      'SECURITY: Invalid dispatch-spend-alerts CRON authorization attempt: Missing authorization header'
    );
  });

  it('warns for an unnamed job with a missing authorization header', () => {
    logCronAuthorizationRefusal(request(), new Response(null, { status: 401 }));

    expect(mockSentryLogger).toHaveBeenCalledWith('cron', 'warning');
    expect(mockSentryLog).toHaveBeenCalledTimes(1);
    expect(mockSentryLog).toHaveBeenCalledWith(
      'SECURITY: Invalid CRON job authorization attempt: Missing authorization header'
    );
  });

  it('warns for an unnamed job with an invalid authorization header', () => {
    logCronAuthorizationRefusal(
      request('Bearer wrong-secret'),
      new Response(null, { status: 401 })
    );

    expect(mockSentryLogger).toHaveBeenCalledWith('cron', 'warning');
    expect(mockSentryLog).toHaveBeenCalledTimes(1);
    expect(mockSentryLog).toHaveBeenCalledWith(
      'SECURITY: Invalid CRON job authorization attempt: Invalid authorization header'
    );
  });

  it('stays silent for non-401 refusals', () => {
    for (const status of [429, 503]) {
      logCronAuthorizationRefusal(
        request('Bearer wrong-secret'),
        new Response(null, { status }),
        'dispatch-spend-alerts'
      );
    }

    expect(mockSentryLogger).not.toHaveBeenCalled();
    expect(mockSentryLog).not.toHaveBeenCalled();
  });
});

describe('cron authorization', () => {
  it('accepts only the exact bearer secret', () => {
    expect(isCronAuthorizationValid('Bearer cron-secret', 'cron-secret')).toBe(true);
    expect(isCronAuthorizationValid('Bearer wrong-secret', 'cron-secret')).toBe(false);
    expect(isCronAuthorizationValid('Bearer cron-secret-extra', 'cron-secret')).toBe(false);
    expect(isCronAuthorizationValid(null, 'cron-secret')).toBe(false);
  });

  it('preserves exact legacy secret bytes without trimming or normalizing', () => {
    expect(isCronAuthorizationValid('Bearer  café', ' café')).toBe(true);
    expect(isCronAuthorizationValid('Bearer café', ' café')).toBe(false);
    expect(isCronAuthorizationValid('Bearer cafe\u0301', 'café')).toBe(false);
  });

  it('rejects every header when no secret is configured', () => {
    expect(isCronAuthorizationValid('Bearer ', '')).toBe(false);
  });
});

describe('cron authorization refusal', () => {
  const request = (authorization: string) =>
    new Request('http://localhost/api/cron/fixture', { headers: { authorization } });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('admits the exact bearer and refuses any other as unauthorized', async () => {
    installServerSecretRead(async () => 'cron-secret');
    expect(await cronAuthorizationRefusal(request('Bearer cron-secret'))).toBeNull();
    const refusal = await cronAuthorizationRefusal(request('Bearer wrong-secret'));
    expect(refusal?.status).toBe(401);
    expect(refusal?.headers.get('WWW-Authenticate')).toBe('Bearer');
    expect(refusal?.headers.get('Cache-Control')).toBe('no-store');
    expect(refusal?.headers.get('Content-Type')).toContain('application/json');
    expect(await refusal?.json()).toEqual({ error: 'Unauthorized' });
  });

  it('answers a retryable 503 when the secret cannot be read', async () => {
    installServerSecretRead(Object.assign(async () => '', { fromSts: () => true }));
    const refusal = await cronAuthorizationRefusal(request('Bearer cron-secret'));
    expect(refusal?.status).toBe(503);
    expect(refusal?.headers.get('Retry-After')).toBe('30');
  });
});

describe('cron authorization attempt limit', () => {
  const attempt = (secret: string, address: string | null) =>
    cronAuthorizationRefusal(
      new Request('http://localhost/api/cron/fixture', {
        headers: {
          authorization: `Bearer ${secret}`,
          ...(address === null ? {} : { 'x-vercel-forwarded-for': address }),
        },
      })
    );

  beforeEach(() => {
    counterRedis.reset();
    installServerSecretRead(async () => 'cron-secret');
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('stops answering guesses from an address after ten, even the right one', async () => {
    for (let guess = 0; guess < 10; guess++) {
      expect((await attempt(`wrong-secret-${guess}`, '203.0.113.7'))?.status).toBe(401);
    }

    const limited = await attempt('cron-secret', '203.0.113.7');
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get('Retry-After')).toBe('60');
    expect(limited?.headers.get('Cache-Control')).toBe('no-store');

    expect(await attempt('cron-secret', '198.51.100.4')).toBeNull();
  });

  it('answers only ten guesses of a parallel burst and stores one more at most', async () => {
    const refusals = await Promise.all(
      Array.from({ length: 30 }, (_, guess) => attempt(`wrong-secret-${guess}`, '203.0.113.7'))
    );

    const statuses = refusals.map(refusal => refusal?.status);
    expect(statuses.filter(status => status === 401)).toHaveLength(10);
    expect(statuses.filter(status => status === 429)).toHaveLength(20);
    expect(counterRedis.setSizes()).toEqual([11]);
  });

  it('admits every scheduled job that starts at the same moment from one address', async () => {
    const refusals = await Promise.all(
      Array.from({ length: 40 }, () => attempt('cron-secret', '203.0.113.7'))
    );

    expect(refusals.every(refusal => refusal === null)).toBe(true);
  });

  it('never locks out a caller the platform did not name', async () => {
    for (let guess = 0; guess < 20; guess++) {
      expect((await attempt(`wrong-secret-${guess}`, null))?.status).toBe(401);
    }
    expect(await attempt('cron-secret', null)).toBeNull();
  });

  it('keeps scheduled jobs running while the limiter is down', async () => {
    counterRedis.takeDown();

    expect(await attempt('cron-secret', '203.0.113.7')).toBeNull();
    expect((await attempt('wrong-secret', '203.0.113.7'))?.status).toBe(401);
  });
});

it('authorizes every cron route and Discord gateway through cronAuthorizationRefusal', () => {
  const sourceRoot = join(__dirname, '..');
  const cronPath = 'app/api/cron';
  const routes = [
    ...readdirSync(join(sourceRoot, cronPath), { encoding: 'utf8', recursive: true })
      .filter(file => /(?:^|[/\\])route\.ts$/.test(file))
      .map(file => join(cronPath, file)),
    'app/api/discord/gateway/route.ts',
  ];
  expect(routes.length).toBeGreaterThan(1);

  // Route factories that authorize the request themselves before any work.
  const factories = {
    auditLogRetentionCron: 'lib/audit-log-retention.ts',
    createUtsAccountImportCron: 'lib/uts-account-import-cron.ts',
  };
  const refuses = (source: string) =>
    /\bcronAuthorizationRefusal\(\s*request\s*\)/.test(source) &&
    !/['"`]CRON_SECRET['"`]|\bisCronAuthorizationValid\b|['"`]Bearer\s/.test(source);
  const violations = [
    ...routes.filter(file => {
      const source = readFileSync(join(sourceRoot, file), 'utf8');
      if (refuses(source)) return false;
      return !Object.keys(factories).some(
        factory =>
          new RegExp(`\\b${factory}\\(`).test(source) &&
          !/['"`]CRON_SECRET['"`]|\bisCronAuthorizationValid\b/.test(source)
      );
    }),
    ...Object.values(factories).filter(
      file => !refuses(readFileSync(join(sourceRoot, file), 'utf8'))
    ),
  ];

  expect(violations).toEqual([]);
});
