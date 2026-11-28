import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid, readConfiguredCronSecret } from '@/lib/cron-auth';

describe('cron authorization', () => {
  it('accepts only the exact bearer secret', () => {
    expect(isCronAuthorizationValid('Bearer cron-secret', 'cron-secret')).toBe(true);
    expect(isCronAuthorizationValid('Bearer wrong-secret', 'cron-secret')).toBe(false);
    expect(isCronAuthorizationValid('Bearer cron-secret-extra', 'cron-secret')).toBe(false);
    expect(isCronAuthorizationValid(null, 'cron-secret')).toBe(false);
  });

  it('rejects every header when no secret is configured', () => {
    expect(isCronAuthorizationValid('Bearer ', '')).toBe(false);
  });
});

describe('readConfiguredCronSecret', () => {
  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    process.env.CRON_SECRET = 'cron-secret';
  });

  it('reads the environment value on every call', async () => {
    process.env.CRON_SECRET = 'first-value';
    await expect(readConfiguredCronSecret()).resolves.toBe('first-value');
    process.env.CRON_SECRET = 'rotated-value';
    await expect(readConfiguredCronSecret()).resolves.toBe('rotated-value');
  });

  it('throws when the secret is unset', async () => {
    process.env.CRON_SECRET = '';
    await expect(readConfiguredCronSecret()).rejects.toThrow('CRON_SECRET is not configured');
  });

  it('reads the installed read as a required secret, ignoring the environment', async () => {
    process.env.CRON_SECRET = 'environment-value';
    const read = jest.fn(async (_name: string, _optional: boolean) => 'installed-value');
    installServerSecretRead(read);

    await expect(readConfiguredCronSecret()).resolves.toBe('installed-value');
    expect(read).toHaveBeenCalledWith('CRON_SECRET', false);
  });

  it('fails closed when the installed read rejects', async () => {
    process.env.CRON_SECRET = 'environment-value';
    installServerSecretRead(async () => {
      throw new Error('STS denied');
    });

    await expect(readConfiguredCronSecret()).rejects.toThrow('STS denied');
  });
});
