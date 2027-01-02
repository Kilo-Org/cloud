import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('local STS issuer defaults', () => {
  it.each([undefined, 'auto'])(
    'keeps the loopback issuer with KILO_PORT_OFFSET=%s',
    async offset => {
      vi.stubEnv('KILO_PORT_OFFSET', offset);
      const issuers = await import('./issuers');
      expect(issuers.LOCAL_PORT_OFFSET).toBe(0);
      expect(issuers.LOCAL_STS_ISSUER).toBe('http://localhost:8825');
      expect(issuers.STS_ISSUERS.development).toBe('http://localhost:8825');
      expect(issuers.localServiceOrigin(3000)).toBe('http://localhost:3000');
    }
  );

  it('shifts the local STS issuer and origins by KILO_PORT_OFFSET', async () => {
    vi.stubEnv('KILO_PORT_OFFSET', '1500');
    const issuers = await import('./issuers');
    expect(issuers.LOCAL_PORT_OFFSET).toBe(1500);
    expect(issuers.LOCAL_STS_ISSUER).toBe('http://localhost:10325');
    expect(issuers.STS_ISSUERS.development).toBe('http://localhost:10325');
    expect(issuers.localServiceOrigin(3000)).toBe('http://localhost:4500');
    expect(issuers.localServiceOrigin(3000, 25)).toBe('http://localhost:3025');
    expect(issuers.STS_ISSUERS.production).toBe('https://sts.kilo-sts.dev');
  });

  it.each(['not-a-port', '-1', '5001'])('rejects KILO_PORT_OFFSET=%s', async offset => {
    vi.stubEnv('KILO_PORT_OFFSET', offset);
    await expect(import('./issuers')).rejects.toThrow('KILO_PORT_OFFSET');
  });
});
