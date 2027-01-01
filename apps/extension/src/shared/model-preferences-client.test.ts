/* eslint-disable max-lines, jest/no-hooks -- Covers the wire contract, error classification, and lastSelected fallbacks in one suite. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential } from './account-credential';
import {
  addModelFavorite,
  classifyModelPreferencesError,
  fetchModelPreferences,
  ModelPreferencesError,
  removeModelFavorite,
} from './model-preferences-client';

const jsonResponse = (body: unknown, init: ResponseInit = {}): Response =>
  Response.json(body, { ...init });
const favoritesEnvelope = (favorites: string[] = []) =>
  jsonResponse({ result: { data: { favorites, lastSelected: null } } });
const mutationEnvelope = () => jsonResponse({ result: { data: { success: true } } });

const requestUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

const firstRequest = <Request>(requests: Request[]): Request => {
  const [request] = requests;
  if (request === undefined) {
    throw new Error('Expected request to be captured.');
  }
  return request;
};

interface CapturedRequest {
  readonly body: string | undefined;
  readonly headers: Headers;
  readonly input: string;
  readonly method: string | undefined;
  readonly signal: AbortSignal | null | undefined;
}

const captureFetch = (
  handler: (request: CapturedRequest) => Response | Promise<Response>
): { readonly seen: CapturedRequest[] } => {
  const seen: CapturedRequest[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const request: CapturedRequest = {
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers: new Headers(init?.headers),
      input: requestUrl(input),
      method: init?.method,
      signal: init?.signal,
    };
    seen.push(request);
    return handler(request);
  });
  return { seen };
};

const createCredential = (
  tokenFor: AccountCredential['tokenFor'] = () => Promise.resolve('token-1')
): AccountCredential => ({
  apiBaseUrl: 'https://app.kilo.ai',
  identity: 'grant-1',
  tokenFor,
});

const clientOpts = (credential = createCredential()) => ({ credential });

const expectModelPreferencesError = async (
  run: () => Promise<unknown>,
  assert: (error: ModelPreferencesError) => void
): Promise<void> => {
  await expect(run()).rejects.toSatisfy((error: unknown) => {
    if (!(error instanceof ModelPreferencesError)) {
      throw new Error('expected ModelPreferencesError');
    }
    assert(error);
    return true;
  });
};

const classify = (status: number | null, trpcCode: string | null) =>
  classifyModelPreferencesError(new ModelPreferencesError('x', { status, trpcCode }));

const trpcError = ({
  code,
  httpStatus,
  message,
  rpcCode,
}: {
  readonly code: string;
  readonly httpStatus: number;
  readonly message: string;
  readonly rpcCode: number;
}) =>
  jsonResponse(
    { error: { code: rpcCode, data: { code, httpStatus }, message } },
    { status: httpStatus }
  );

describe('model preferences client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches personal preferences without an input query param', async () => {
    const tokenFor = vi.fn((_scope: string, _path?: string) => Promise.resolve('token-1'));
    const { seen } = captureFetch(() => favoritesEnvelope(['anthropic/claude-sonnet-4']));
    await expect(
      fetchModelPreferences({ credential: createCredential(tokenFor) })
    ).resolves.toStrictEqual({
      favorites: ['anthropic/claude-sonnet-4'],
      lastSelected: null,
    });
    const request = firstRequest(seen);
    expect({
      authorization: request.headers.get('authorization'),
      hasOrgHeader: request.headers.has('x-kilocode-organizationid'),
      input: request.input,
    }).toStrictEqual({
      authorization: 'Bearer token-1',
      hasOrgHeader: false,
      input: 'https://app.kilo.ai/api/trpc/modelPreferences.get',
    });
    expect(tokenFor).toHaveBeenCalledWith(
      'kilo-api:model-preferences.read',
      'modelPreferences.get'
    );
  });

  it('scopes org get via tRPC input and never sends the org header', async () => {
    const { seen } = captureFetch(() => favoritesEnvelope());
    await fetchModelPreferences({ ...clientOpts(), organizationId: 'org-1' });
    const request = firstRequest(seen);
    expect(request.input).toBe(
      `https://app.kilo.ai/api/trpc/modelPreferences.get?input=${encodeURIComponent(
        JSON.stringify({ organizationId: 'org-1' })
      )}`
    );
    expect(request.input).toContain('input=%7B%22organizationId%22%3A%22org-1%22%7D');
    expect(request.input).not.toContain('batch');
    expect(request.headers.has('x-kilocode-organizationid')).toBe(false);
  });

  it('parses a populated lastSelected object without breaking', async () => {
    captureFetch(() =>
      jsonResponse({
        result: {
          data: { favorites: ['model-a'], lastSelected: { model: 'model-a', variant: 'high' } },
        },
      })
    );
    // The lastSelected value passes through so the new-session form can reuse
    // This request instead of issuing its own.
    await expect(fetchModelPreferences(clientOpts())).resolves.toStrictEqual({
      favorites: ['model-a'],
      lastSelected: { model: 'model-a', variant: 'high' },
    });
  });

  it('degrades malformed lastSelected to null while keeping favorites', async () => {
    captureFetch(() =>
      jsonResponse({
        result: {
          data: { favorites: ['model-a'], lastSelected: { model: 42 } },
        },
      })
    );
    await expect(fetchModelPreferences(clientOpts())).resolves.toStrictEqual({
      favorites: ['model-a'],
      lastSelected: null,
    });
  });

  it('defaults a missing lastSelected to null', async () => {
    captureFetch(() =>
      jsonResponse({
        result: {
          data: { favorites: ['model-a'] },
        },
      })
    );
    await expect(fetchModelPreferences(clientOpts())).resolves.toStrictEqual({
      favorites: ['model-a'],
      lastSelected: null,
    });
  });

  it('strips unknown future lastSelected fields without dropping the selection', async () => {
    captureFetch(() =>
      jsonResponse({
        result: {
          data: {
            favorites: ['model-a'],
            lastSelected: { futureField: true, model: 'model-a', variant: 'high' },
          },
        },
      })
    );
    await expect(fetchModelPreferences(clientOpts())).resolves.toStrictEqual({
      favorites: ['model-a'],
      lastSelected: { model: 'model-a', variant: 'high' },
    });
  });

  it('posts add favorite with raw model JSON and the write scope', async () => {
    const tokenFor = vi.fn((_scope: string, _path?: string) => Promise.resolve('token-1'));
    const { seen } = captureFetch(() => mutationEnvelope());
    await addModelFavorite({
      credential: { ...createCredential(tokenFor), apiBaseUrl: 'https://app.kilo.ai/' },
      model: 'anthropic/claude-sonnet-4',
    });
    const request = firstRequest(seen);
    expect({
      authorization: request.headers.get('authorization'),
      body: request.body,
      contentType: request.headers.get('content-type'),
      hasOrgHeader: request.headers.has('x-kilocode-organizationid'),
      input: request.input,
      method: request.method,
    }).toStrictEqual({
      authorization: 'Bearer token-1',
      body: '{"model":"anthropic/claude-sonnet-4"}',
      contentType: 'application/json',
      hasOrgHeader: false,
      input: 'https://app.kilo.ai/api/trpc/modelPreferences.addFavorite',
      method: 'POST',
    });
    expect(tokenFor).toHaveBeenCalledWith(
      'kilo-api:model-preferences.write',
      'modelPreferences.addFavorite'
    );
  });

  it('posts remove favorite with raw model JSON and the write scope', async () => {
    const tokenFor = vi.fn((_scope: string, _path?: string) => Promise.resolve('token-1'));
    const { seen } = captureFetch(() => mutationEnvelope());
    await removeModelFavorite({
      credential: createCredential(tokenFor),
      model: 'anthropic/claude-sonnet-4',
    });
    const request = firstRequest(seen);
    expect({
      authorization: request.headers.get('authorization'),
      body: request.body,
      contentType: request.headers.get('content-type'),
      hasOrgHeader: request.headers.has('x-kilocode-organizationid'),
      input: request.input,
      method: request.method,
    }).toStrictEqual({
      authorization: 'Bearer token-1',
      body: '{"model":"anthropic/claude-sonnet-4"}',
      contentType: 'application/json',
      hasOrgHeader: false,
      input: 'https://app.kilo.ai/api/trpc/modelPreferences.removeFavorite',
      method: 'POST',
    });
    expect(tokenFor).toHaveBeenCalledWith(
      'kilo-api:model-preferences.write',
      'modelPreferences.removeFavorite'
    );
  });

  it('forwards a caller abort signal to the request', async () => {
    const controller = new AbortController();
    const { seen } = captureFetch(() => favoritesEnvelope());
    await fetchModelPreferences({ ...clientOpts(), signal: controller.signal });
    const request = firstRequest(seen);
    expect(request.signal).toBeDefined();
    controller.abort();
    expect(request.signal?.aborted).toBe(true);
  });

  it('calls the global fetch with the global receiver', async () => {
    const calls = { count: 0, globalReceiver: false };
    vi.stubGlobal('fetch', function fetchWithGlobalReceiver(this: unknown) {
      calls.count += 1;
      calls.globalReceiver = this === globalThis;
      return Promise.resolve(favoritesEnvelope());
    });
    await expect(fetchModelPreferences(clientOpts())).resolves.toStrictEqual({
      favorites: [],
      lastSelected: null,
    });
    expect(calls).toStrictEqual({ count: 1, globalReceiver: true });
  });

  it('classifies HTTP and tRPC auth failures as terminal', () => {
    expect(classify(401, null)).toBe('terminal');
    expect(classify(403, null)).toBe('terminal');
    expect(classify(200, 'UNAUTHORIZED')).toBe('terminal');
    expect(classify(200, 'FORBIDDEN')).toBe('terminal');
  });

  it('classifies non-auth failures and unknown errors as retryable', () => {
    expect(classify(404, null)).toBe('retryable');
    expect(classify(500, null)).toBe('retryable');
    expect(classify(400, 'BAD_REQUEST')).toBe('retryable');
    expect(classifyModelPreferencesError(new Error('network'))).toBe('retryable');
  });

  it('maps network fetch failures to retryable ModelPreferencesError', async () => {
    vi.stubGlobal('fetch', () => {
      throw new TypeError('Failed to fetch');
    });
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBeNull();
        expect(error.trpcCode).toBeNull();
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('maps HTTP 404 without tRPC envelope to retryable status 404', async () => {
    captureFetch(() => jsonResponse({ error: 'nope' }, { status: 404 }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(404);
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('maps an empty-body HTTP 403 to terminal status 403', async () => {
    captureFetch(() => new Response(null, { status: 403 }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(403);
        expect(classifyModelPreferencesError(error)).toBe('terminal');
      }
    );
  });

  it('maps a non-JSON HTTP 500 to retryable status 500', async () => {
    captureFetch(() => new Response('<html>bad gateway</html>', { status: 500 }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(500);
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it.each([
    ['empty', () => new Response(null, { status: 200 })],
    ['non-JSON', () => new Response('<html>captive portal</html>', { status: 200 })],
  ])('keeps HTTP 200 %s body failures retryable without a status', async (_label, makeResponse) => {
    captureFetch(makeResponse);
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBeNull();
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('keeps a 200 error envelope retryable without exposing a 2xx status', async () => {
    captureFetch(() =>
      trpcError({
        code: 'INTERNAL_SERVER_ERROR',
        httpStatus: 200,
        message: 'boom',
        rpcCode: -32_603,
      })
    );
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBeNull();
        expect(error.trpcCode).toBe('INTERNAL_SERVER_ERROR');
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('maps tRPC INTERNAL_SERVER_ERROR envelope to retryable', async () => {
    captureFetch(() =>
      trpcError({
        code: 'INTERNAL_SERVER_ERROR',
        httpStatus: 500,
        message: 'boom',
        rpcCode: -32_603,
      })
    );
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(500);
        expect(error.trpcCode).toBe('INTERNAL_SERVER_ERROR');
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('maps tRPC UNAUTHORIZED envelope to terminal with trpcCode', async () => {
    captureFetch(() =>
      trpcError({
        code: 'UNAUTHORIZED',
        httpStatus: 401,
        message: 'Unauthorized',
        rpcCode: -32_001,
      })
    );
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.trpcCode).toBe('UNAUTHORIZED');
        expect(classifyModelPreferencesError(error)).toBe('terminal');
      }
    );
  });

  it('maps malformed success envelopes to retryable ModelPreferencesError', async () => {
    captureFetch(() => jsonResponse({ not: 'an envelope' }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('never adds a batch query parameter on get', async () => {
    const { seen } = captureFetch(() => favoritesEnvelope());
    await fetchModelPreferences({ ...clientOpts(), organizationId: 'org-2' });
    expect(firstRequest(seen).input).not.toMatch(/[?&]batch=/);
  });
});
