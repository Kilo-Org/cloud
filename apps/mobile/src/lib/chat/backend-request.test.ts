import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type BackendDiscoveryFetch,
  backendHeaders,
  discoverBackendModels,
  MAX_LISTED_MODELS,
  MAX_MODEL_LIST_BYTES,
} from './backend-request';
import { BackendInputError, BackendRequestError } from './backend-store';
import {
  discoveryAnswering,
  expectProblem,
  profile,
  stalledDiscovery,
  unreachableDiscovery,
} from './backend-request.test-helpers';

vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-crypto', () => ({ randomUUID: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

afterEach(() => vi.useRealTimers());

describe('remote backend requests', () => {
  it('uses only configured credentials and case-insensitive header overrides', () => {
    expect(backendHeaders(profile)).toEqual({
      authorization: 'Bearer private-key',
      'x-custom': 'private-header',
    });
    expect(backendHeaders({ ...profile, headers: { AUTHORIZATION: 'custom-auth' } })).toEqual({
      authorization: 'custom-auth',
    });
    expect(backendHeaders({ ...profile, apiKind: 'messages' })).toEqual({
      'x-api-key': 'private-key',
      'anthropic-version': '2023-06-01',
      'x-custom': 'private-header',
    });
    expect(backendHeaders({ ...profile, apiKey: '', headers: {} })).toEqual({});
  });

  it('discovers unique models without implicit tools or manual-list mutation', async () => {
    const transport = discoveryAnswering(
      JSON.stringify({ data: [{ id: 'found' }, { id: 'found' }, { id: 'other', name: 'Other' }] })
    );
    const found = await discoverBackendModels(profile, new AbortController().signal, transport);
    expect(found).toEqual([
      { id: 'found', name: 'found', tools: false, images: false, reasoning: false },
      { id: 'other', name: 'Other', tools: false, images: false, reasoning: false },
    ]);
    expect(profile.models[0]?.id).toBe('manual-model');
  });

  it('reports a caller abort as cancelled, not from the deadline', async () => {
    const controller = new AbortController();
    controller.abort();
    await expectProblem(
      discoverBackendModels(profile, controller.signal, stalledDiscovery),
      'cancelled'
    );
  });

  it('reports a deadline whose transport rejected with AbortError as timedOut', async () => {
    vi.useFakeTimers();
    const work = discoverBackendModels(profile, new AbortController().signal, stalledDiscovery);
    const outcome = expectProblem(work, 'timedOut');
    await vi.advanceTimersByTimeAsync(15_000);
    await outcome;
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [404, 'notFound'],
    [405, 'notFound'],
    [429, 'rateLimited'],
    [503, 'unavailable'],
    [400, 'invalidResponse'],
  ] as const)('renders a %i discovery refusal as %s', async (status, problem) => {
    // The refused body carries credentials; a wrong-model refusal does not.
    const body = status === 400 ? 'private-header' : 'no models here';
    await expectProblem(
      discoverBackendModels(
        profile,
        new AbortController().signal,
        discoveryAnswering(body, status)
      ),
      problem
    );
  });

  it.each([
    ['private-header', 200, 'invalidResponse'],
    [{ data: [{ id: '' }] }, 200, 'invalidResponse'],
    [{ data: [] }, 200, 'noModels'],
  ] as const)('renders discovery body %s with status %i as %s', async (body, status, problem) => {
    await expectProblem(
      discoverBackendModels(
        profile,
        new AbortController().signal,
        discoveryAnswering(typeof body === 'string' ? body : JSON.stringify(body), status)
      ),
      problem
    );
  });

  it('stops reading a model list that never ends', async () => {
    const chunk = new TextEncoder().encode(' '.repeat(1024 * 1024));
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull: controller => {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const transport: BackendDiscoveryFetch = async () => {
      await Promise.resolve();
      return { ok: true, status: 200, body: endless, text: () => new Response(endless).text() };
    };

    await expectProblem(
      discoverBackendModels(profile, new AbortController().signal, transport),
      'invalidResponse'
    );
    expect(sent).toBeLessThanOrEqual(MAX_MODEL_LIST_BYTES + 2 * chunk.byteLength);
  });

  it('still refuses a declared oversized list when cancelling its body rejects', async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel: () => Promise.reject(new Error('stream closed')),
    });
    const transport: BackendDiscoveryFetch = async () => {
      await Promise.resolve();
      return {
        ok: true,
        status: 200,
        headers: {
          get: name => (name === 'content-length' ? String(MAX_MODEL_LIST_BYTES + 1) : null),
        },
        body,
        text: () => Promise.resolve(''),
      };
    };

    await expectProblem(
      discoverBackendModels(profile, new AbortController().signal, transport),
      'invalidResponse'
    );
  });

  it('still refuses a streamed oversized list when cancelling its reader rejects', async () => {
    const chunk = new TextEncoder().encode(' '.repeat(MAX_MODEL_LIST_BYTES + 1));
    const body = new ReadableStream<Uint8Array>({
      pull: controller => {
        controller.enqueue(chunk);
      },
      cancel: () => Promise.reject(new Error('stream closed')),
    });
    const transport: BackendDiscoveryFetch = async () => {
      await Promise.resolve();
      return { ok: true, status: 200, body, text: () => new Response(body).text() };
    };

    await expectProblem(
      discoverBackendModels(profile, new AbortController().signal, transport),
      'invalidResponse'
    );
  });

  it('counts the bytes of a list that arrives without a stream', async () => {
    const note = 'é'.repeat(MAX_MODEL_LIST_BYTES / 2);
    await expectProblem(
      discoverBackendModels(
        profile,
        new AbortController().signal,
        discoveryAnswering(JSON.stringify({ data: [{ id: 'found' }], note }))
      ),
      'invalidResponse'
    );
  });

  it('refuses a list with more models than an endpoint may offer', async () => {
    const data = Array.from({ length: MAX_LISTED_MODELS + 1 }, (_, index) => ({ id: `m${index}` }));
    await expectProblem(
      discoverBackendModels(
        profile,
        new AbortController().signal,
        discoveryAnswering(JSON.stringify({ data }))
      ),
      'invalidResponse'
    );
  });

  it('preserves manual models when discovery is unsupported', async () => {
    await expectProblem(
      discoverBackendModels(
        profile,
        new AbortController().signal,
        discoveryAnswering('private-key', 404)
      ),
      'notFound'
    );
    expect(profile.models[0]?.id).toBe('manual-model');
  });

  it('renders a network rejection as unreachable', async () => {
    await expectProblem(
      discoverBackendModels(profile, new AbortController().signal, unreachableDiscovery),
      'unreachable'
    );
  });

  it('leaves draft validation failures on the input contract', async () => {
    // Missing apiKey, headers and allowLocalHttp; the connection schema omits the model list.
    const invalid: unknown = {
      baseUrl: 'https://remote.example/v1',
      apiKind: 'chat_completions',
      models: [],
    };
    const failure: unknown = await discoverBackendModels(
      invalid as Parameters<typeof discoverBackendModels>[0],
      new AbortController().signal
    ).then(
      () => null,
      (error: unknown) => error
    );
    // The form reads the input contract, so the request class must not shadow it.
    expect(failure).toBeInstanceOf(BackendInputError);
    expect(failure).not.toBeInstanceOf(BackendRequestError);
  });
});
