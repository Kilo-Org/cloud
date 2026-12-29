import { assertLocalOnlyTargets, LocalTargetError } from './local-targets';

describe('assertLocalOnlyTargets', () => {
  it('accepts explicit loopback API and Blob origins', () => {
    expect(
      assertLocalOnlyTargets(
        { apiBaseUrl: 'http://127.0.0.1:53001', blobUrl: 'http://127.0.0.1:53002' },
        {}
      )
    ).toEqual({
      apiBaseUrl: 'http://127.0.0.1:53001',
      blobUrl: 'http://127.0.0.1:53002',
    });
  });

  it.each([
    ['https://app.kilo.ai', 'http://127.0.0.1:53002'],
    ['http://example.com:53001', 'http://127.0.0.1:53002'],
    ['http://127.0.0.1:53001/path', 'http://127.0.0.1:53002'],
    ['http://127.0.0.1:53001?host=example.com', 'http://127.0.0.1:53002'],
    ['http://127.0.0.1:53001', 'https://blob.vercel-storage.com'],
    ['http://localhost:53001', 'http://localhost:53001'],
  ])('rejects api=%s blob=%s', (apiBaseUrl, blobUrl) => {
    expect(() => assertLocalOnlyTargets({ apiBaseUrl, blobUrl }, {})).toThrow(LocalTargetError);
  });

  it('rejects URLs with embedded credentials', () => {
    const withCredentials = new URL('http://127.0.0.1:53001');
    withCredentials.username = 'fixture-user';
    withCredentials.password = 'fixture-pass';
    expect(() =>
      assertLocalOnlyTargets(
        { apiBaseUrl: withCredentials.toString(), blobUrl: 'http://127.0.0.1:53002' },
        {}
      )
    ).toThrow(LocalTargetError);
  });

  it('rejects missing targets instead of defaulting to Production', () => {
    expect(() => assertLocalOnlyTargets({ blobUrl: 'http://127.0.0.1:53002' }, {})).toThrow(
      LocalTargetError
    );
    expect(() => assertLocalOnlyTargets({ apiBaseUrl: 'http://127.0.0.1:53001' }, {})).toThrow(
      LocalTargetError
    );
  });

  it('rejects Vercel production environments', () => {
    expect(() =>
      assertLocalOnlyTargets(
        { apiBaseUrl: 'http://127.0.0.1:53001', blobUrl: 'http://127.0.0.1:53002' },
        { VERCEL_ENV: 'production' }
      )
    ).toThrow(LocalTargetError);
    expect(() =>
      assertLocalOnlyTargets(
        { apiBaseUrl: 'http://127.0.0.1:53001', blobUrl: 'http://127.0.0.1:53002' },
        { VERCEL: '1' }
      )
    ).toThrow(LocalTargetError);
  });
});
