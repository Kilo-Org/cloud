import {
  installServerSecretRead,
  memoizeLatest,
  readOptionalServerSecret,
  readServerSecret,
  serverSecretReadInstalled,
} from './server-secret';
import { projectReadsSecret, serverSecretNames } from './server-secret-names';

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('readServerSecret without an installed read', () => {
  it('returns the environment value, empty when unset, for both kinds of read', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await expect(readServerSecret('STRIPE_SECRET_KEY')).resolves.toBe('');
    await expect(readOptionalServerSecret('STRIPE_SECRET_KEY')).resolves.toBe('');
    process.env.STRIPE_SECRET_KEY = 'env-value';
    await expect(readServerSecret('STRIPE_SECRET_KEY')).resolves.toBe('env-value');
    await expect(readOptionalServerSecret('STRIPE_SECRET_KEY')).resolves.toBe('env-value');
  });

  it('reads the environment on each call, never once at module load', async () => {
    process.env.STRIPE_SECRET_KEY = 'first';
    await expect(readServerSecret('STRIPE_SECRET_KEY')).resolves.toBe('first');
    process.env.STRIPE_SECRET_KEY = 'second';
    await expect(readServerSecret('STRIPE_SECRET_KEY')).resolves.toBe('second');
  });
});

describe('readServerSecret with an installed read', () => {
  it('passes the name and whether the read is optional, and ignores the environment', async () => {
    process.env.STRIPE_SECRET_KEY = 'env-value';
    const read = jest.fn<Promise<string>, [string, boolean]>(async () => 'delivered');
    installServerSecretRead(read);
    expect(serverSecretReadInstalled()).toBe(true);
    await expect(readServerSecret('STRIPE_SECRET_KEY')).resolves.toBe('delivered');
    await expect(readOptionalServerSecret('NEVERBOUNCE_API_KEY')).resolves.toBe('delivered');
    expect(read.mock.calls).toEqual([
      ['STRIPE_SECRET_KEY', false],
      ['NEVERBOUNCE_API_KEY', true],
    ]);
  });
});

describe('memoizeLatest', () => {
  it('builds once per distinct set of arguments and rebuilds on a change', () => {
    const build = jest.fn((key: string, id: string) => ({ key, id }));
    const clientFor = memoizeLatest(build);
    const first = clientFor('a', '1');
    expect(clientFor('a', '1')).toBe(first);
    const rotated = clientFor('b', '1');
    expect(rotated).not.toBe(first);
    expect(clientFor('b', '2')).not.toBe(rotated);
    expect(build).toHaveBeenCalledTimes(3);
  });

  it('does not remember a build that throws', () => {
    const build = jest
      .fn<{ key: string }, [string]>()
      .mockImplementationOnce(() => {
        throw new Error('bad key');
      })
      .mockImplementation(key => ({ key }));
    const clientFor = memoizeLatest(build);
    expect(() => clientFor('a')).toThrow('bad key');
    expect(clientFor('a')).toEqual({ key: 'a' });
    expect(build).toHaveBeenCalledTimes(2);
  });
});

describe('server secret names', () => {
  it.each(['web', 'ai-gateway'] as const)('lists each %s name once, sorted', project => {
    const names = serverSecretNames(project);
    expect(new Set(names).size).toBe(names.length);
    expect([...names]).toEqual([...names].sort());
    for (const name of names) expect(projectReadsSecret(project, name)).toBe(true);
  });

  it('keeps web-only names out of the gateway list', () => {
    expect(projectReadsSecret('web', 'CRON_SECRET')).toBe(true);
    expect(projectReadsSecret('ai-gateway', 'CRON_SECRET')).toBe(false);
  });
});
