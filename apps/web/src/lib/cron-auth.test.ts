import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { cronAuthorizationRefusal, isCronAuthorizationValid } from '@/lib/cron-auth';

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
  });

  it('answers a retryable 503 when the secret cannot be read', async () => {
    installServerSecretRead(Object.assign(async () => '', { fromSts: () => true }));
    const refusal = await cronAuthorizationRefusal(request('Bearer cron-secret'));
    expect(refusal?.status).toBe(503);
    expect(refusal?.headers.get('Retry-After')).toBe('30');
  });
});

it('delegates cron and Discord gateway authorization to the shared comparator', () => {
  const sourceRoot = join(__dirname, '..');
  const cronPath = 'app/api/cron';
  const routes = readdirSync(join(sourceRoot, cronPath), { encoding: 'utf8', recursive: true })
    .filter(file => /(?:^|[/\\])route\.ts$/.test(file))
    .map(file => join(cronPath, file));
  expect(routes.length).toBeGreaterThan(0);

  const requiredFiles = ['lib/audit-log-retention.ts', 'app/api/discord/gateway/route.ts'];
  const violations = [...routes, ...requiredFiles].filter(file => {
    const source = readFileSync(join(sourceRoot, file), 'utf8');
    if (/['"`]Bearer\s/.test(source)) return true;
    if (!requiredFiles.includes(file) && !/['"`]CRON_SECRET['"`]/.test(source)) return false;

    const bindings = [
      ...source.matchAll(
        /\bconst\s+(\w+)\s*=\s*await\s+readServerSecret\(\s*['"`]CRON_SECRET['"`]\s*\)/g
      ),
    ];
    if (bindings.length === 0 || !/\bisCronAuthorizationValid\s*\(/.test(source)) return true;
    return bindings.some(([, name]) => {
      // A route can bind the secret, check that it is present, or pass it to the comparator.
      // Any other use can bypass the comparator, including a comparison via an aliased header.
      const approved = new RegExp(
        `\\bconst\\s+${name}\\s*=|\\bisCronAuthorizationValid\\s*\\([^;{}]*?,\\s*${name}\\s*\\)|!\\s*${name}\\b(?!\\s*[.?=<>!\\[])`,
        'g'
      );
      return new RegExp(`\\b${name}\\b`).test(source.replace(approved, ''));
    });
  });

  expect(violations).toEqual([]);
});
