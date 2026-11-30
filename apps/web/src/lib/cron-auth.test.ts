import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isCronAuthorizationValid } from '@/lib/cron-auth';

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

it('delegates cron route authorization to the shared comparator', () => {
  const cronDirectory = join(__dirname, '../app/api/cron');
  const routes = readdirSync(cronDirectory, { encoding: 'utf8', recursive: true }).filter(file =>
    /(?:^|[/\\])route\.ts$/.test(file)
  );
  expect(routes.length).toBeGreaterThan(0);

  const violations = routes.filter(file => {
    const source = readFileSync(join(cronDirectory, file), 'utf8');
    if (/['"`]Bearer\s/.test(source)) return true;
    if (!/['"`]CRON_SECRET['"`]/.test(source)) return false;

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
