import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  handleProvidersRequest,
  withDirectByokProviders,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/providers';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server',
  () => ({ getModelsByProviderSnapshot: jest.fn() })
);

const mockedGetModelsByProviderSnapshot = jest.mocked(getModelsByProviderSnapshot);
const PUBLIC_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=60';

function request(headers?: Record<string, string>, method = 'GET') {
  return new Request('https://example.test/api/v1/providers', { method, headers });
}

function provider(slug: string, name: string) {
  return {
    name,
    displayName: name,
    slug,
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    models: [],
  };
}

describe('withDirectByokProviders', () => {
  test('adds direct BYOK providers missing from the snapshot, sorted by name', () => {
    expect(
      withDirectByokProviders(
        [provider('anthropic', 'Anthropic'), provider('z-ai', 'Z.AI')],
        [provider('synthetic', 'Synthetic'), provider('edenai', 'Eden AI')]
      ).map(entry => entry.slug)
    ).toEqual(['anthropic', 'edenai', 'synthetic', 'z-ai']);
  });

  test('keeps the snapshot entry when a slug is already listed', () => {
    const snapshotEntry = provider('synthetic', 'Synthetic (snapshot)');

    expect(withDirectByokProviders([snapshotEntry], [provider('synthetic', 'Synthetic')])).toEqual([
      snapshotEntry,
    ]);
  });

  test('includes the defined direct BYOK listings by default', () => {
    const slugs = withDirectByokProviders([]).map(entry => entry.slug);

    expect(slugs).toContain('synthetic');
    expect(slugs).not.toContain('zai-coding');
  });

  test('lists direct BYOK providers with the public data policy names', () => {
    const policies = new Map(
      withDirectByokProviders([]).map(entry => [entry.slug, entry.dataPolicy])
    );

    expect(policies.get('synthetic')).toMatchObject({ training: false, retainsPrompts: false });
    expect(policies.get('neuralwatt')).toMatchObject({ training: false, retainsPrompts: true });
    expect(policies.get('edenai')).toMatchObject({ training: true, retainsPrompts: true });
    expect(policies.get('synthetic')).not.toHaveProperty('noTraining');
    expect(policies.get('synthetic')).not.toHaveProperty('zdr');
  });
});

describe('handleProvidersRequest', () => {
  const snapshot = {
    providers: [provider('alpha', 'Alpha')],
    total_providers: 1,
    total_models: 0,
    generated_at: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetModelsByProviderSnapshot.mockResolvedValue(snapshot);
  });

  test('serves the public provider list with cache and validator headers', async () => {
    const response = await handleProvidersRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    const body = (await response.json()) as { data: Array<{ slug: string }> };
    expect(body.data.map(entry => entry.slug)).toEqual(expect.arrayContaining(['alpha']));
  });

  test('preserves canonical provider metadata from the snapshot', async () => {
    mockedGetModelsByProviderSnapshot.mockResolvedValue({
      providers: [
        {
          ...provider('alpha', 'Alpha'),
          headquarters: 'US',
          datacenters: ['us-east-1'],
          dataPolicy: {
            training: false,
            retainsPrompts: true,
            canPublish: false,
            termsOfServiceURL: 'https://www.anthropic.com/legal/commercial-terms',
            privacyPolicyURL: 'https://www.anthropic.com/legal/privacy',
          },
          icon: {
            url: 'https://example.test/icon.svg',
            className: 'rounded-sm',
            treatment: 'light',
            darkUrl: 'https://example.test/icon-dark.svg',
          },
          byokOnly: true,
        },
      ],
      total_providers: 1,
      total_models: 0,
      generated_at: '2026-01-01T00:00:00.000Z',
    });

    const response = await handleProvidersRequest(request());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<Record<string, unknown>> };
    const alpha = body.data.find(entry => entry.slug === 'alpha');

    expect(alpha).toMatchObject({
      headquarters: 'US',
      datacenters: ['us-east-1'],
      dataPolicy: {
        termsOfServiceURL: 'https://www.anthropic.com/legal/commercial-terms',
        privacyPolicyURL: 'https://www.anthropic.com/legal/privacy',
      },
      icon: {
        url: 'https://example.test/icon.svg',
        className: 'rounded-sm',
        treatment: 'light',
        darkUrl: 'https://example.test/icon-dark.svg',
      },
      byokOnly: true,
    });
    expect(alpha).not.toHaveProperty('models');
  });

  test('returns 304 for a matching If-None-Match', async () => {
    const initial = await handleProvidersRequest(request());
    const etag = initial.headers.get('ETag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const response = await handleProvidersRequest(request({ 'If-None-Match': `W/${etag}` }));

    expect(response.status).toBe(304);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toBe(etag);
  });

  test('HEAD returns the GET headers with an empty body', async () => {
    const get = await handleProvidersRequest(request());
    const head = await handleProvidersRequest(request(undefined, 'HEAD'));

    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('ETag')).toBe(get.headers.get('ETag'));
    expect(head.headers.get('Content-Type')).toBe(get.headers.get('Content-Type'));
    expect(head.headers.get('Content-Length')).toBe(get.headers.get('Content-Length'));
    expect(head.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(head.headers.get('Vary')).toBe('Authorization');
  });

  test('preserves 503 for HEAD when the snapshot is unavailable', async () => {
    mockedGetModelsByProviderSnapshot.mockResolvedValue(null);

    const response = await handleProvidersRequest(request(undefined, 'HEAD'));

    expect(response.status).toBe(503);
    expect(await response.text()).toBe('');
  });
});
