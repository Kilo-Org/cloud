import { afterEach, describe, expect, it, vi } from 'vitest';

const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } })
  .process.env;

afterEach(() => {
  delete env['KILO_PORT_OFFSET'];
  vi.resetModules();
});

describe('local STS issuer defaults', () => {
  it('keeps the historical loopback issuer without an offset', async () => {
    vi.resetModules();
    const issuers = await import('./issuers');
    expect(issuers.LOCAL_PORT_OFFSET).toBe(0);
    expect(issuers.LOCAL_STS_ISSUER).toBe('http://localhost:8825');
    expect(issuers.STS_ISSUERS.development).toBe('http://localhost:8825');
    expect(issuers.localServiceOrigin(3000)).toBe('http://localhost:3000');
  });

  it('shifts the local STS issuer and origins by KILO_PORT_OFFSET', async () => {
    env['KILO_PORT_OFFSET'] = '1500';
    vi.resetModules();
    const issuers = await import('./issuers');
    expect(issuers.LOCAL_PORT_OFFSET).toBe(1500);
    expect(issuers.LOCAL_STS_ISSUER).toBe('http://localhost:10325');
    expect(issuers.STS_ISSUERS.development).toBe('http://localhost:10325');
    expect(issuers.localServiceOrigin(3000)).toBe('http://localhost:4500');
    expect(issuers.localServiceOrigin(3000, 25)).toBe('http://localhost:3025');
    expect(issuers.STS_ISSUERS.production).toBe('https://sts.kilo-sts.dev');
  });

  it('rejects an invalid port offset', async () => {
    env['KILO_PORT_OFFSET'] = 'not-a-port';
    vi.resetModules();
    await expect(import('./issuers')).rejects.toThrow('KILO_PORT_OFFSET');
  });
});
