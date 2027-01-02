/* eslint-disable max-lines, vitest/no-hooks -- Covers the wire contract, error classification, and lastSelected fallbacks in one suite; the global fetch stub is restored after each case. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential } from './account-credential';
import type { FetchLike } from './kilo-api-url';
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
}

const captureFetch = (
  handler: (request: CapturedRequest) => Response | Promise<Response>
): { readonly fetch: FetchLike; readonly seen: CapturedRequest[] } => {
  const seen: CapturedRequest[] = [];
  return {
    fetch: (input, init) => {
      const request: CapturedRequest = {
        body: typeof init?.body === 'string' ? init.body : undefined,
        headers: new Headers(init?.headers),
        input: String(input),
        method: init?.method,
      };
      seen.push(request);
      return handler(request);
    },
    seen,
  };
};

const useFetch = (
  handler: (request: CapturedRequest) => Response | Promise<Response>
): { readonly fetch: FetchLike; readonly seen: CapturedRequest[] } => {
  const captured = captureFetch(handler);
  vi.stubGlobal('fetch', captured.fetch);
  return captured;
};

const networkFetch: FetchLike = () => {
  throw new TypeError('Failed to fetch');
};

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

const makeCredential = ({
  apiBaseUrl = 'https://app.kilo.ai',
  tokenFor = () => Promise.resolve('token-1'),
}: {
  readonly apiBaseUrl?: string;
  readonly tokenFor?: AccountCredential['tokenFor'];
} = {}): AccountCredential => ({
  apiBaseUrl,
  identity: 'grant-1',
  tokenFor,
});

const clientOpts = (credential: AccountCredential = makeCredential()) => ({ credential });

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
    const { seen } = useFetch(() => favoritesEnvelope(['anthropic/claude-sonnet-4']));
    await expect(
      fetchModelPreferences({
        credential: makeCredential({ apiBaseUrl: 'https://app.kilo.ai/' }),
      })
    ).resolves.toStrictEqual({
      favorites: ['anthropic/claude-sonnet-4'],
      lastSelected: null,
    });
    const request = firstRequest(seen);
    expect({
      hasOrgHeader: request.headers.has('x-kilocode-organizationid'),
      input: request.input,
      method: request.method,
    }).toStrictEqual({
      hasOrgHeader: false,
      input: 'https://app.kilo.ai/api/trpc/modelPreferences.get',
      method: 'GET',
    });
    expect(request.input).not.toContain('batch');
    expect(request.headers.get('authorization')).toBe('Bearer token-1');
  });

  it('scopes org get via tRPC input and never sends the org header', async () => {
    const { seen } = useFetch(() => favoritesEnvelope());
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
    useFetch(() =>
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
    useFetch(() =>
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
    useFetch(() =>
      jsonResponse({
        result: {
          data: {
            favorites: ['model-a'],
          },
        },
      })
    );
    await expect(fetchModelPreferences(clientOpts())).resolves.toStrictEqual({
      favorites: ['model-a'],
      lastSelected: null,
    });
  });

  it('strips unknown future lastSelected fields without dropping the selection', async () => {
    useFetch(() =>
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

  it('posts add favorite with raw model JSON and no scope', async () => {
    const { seen } = useFetch(() => mutationEnvelope());
    await addModelFavorite({
      credential: makeCredential({ apiBaseUrl: 'https://app.kilo.ai/' }),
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
  });

  it('posts remove favorite with raw model JSON and no scope', async () => {
    const { seen } = useFetch(() => mutationEnvelope());
    await removeModelFavorite({
      credential: makeCredential({ apiBaseUrl: 'https://app.kilo.ai/' }),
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
    useFetch(() => networkFetch(''));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('maps HTTP 404 without tRPC envelope to retryable status 404', async () => {
    useFetch(() => jsonResponse({ error: 'nope' }, { status: 404 }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(404);
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('maps an empty HTTP 403 response to terminal with its status', async () => {
    useFetch(() => new Response(null, { status: 403 }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(403);
        expect(classifyModelPreferencesError(error)).toBe('terminal');
      }
    );
  });

  it('keeps the HTTP status when a tRPC error envelope has null data', async () => {
    useFetch(() =>
      jsonResponse({ error: { code: -32_001, data: null, message: 'Forbidden' } }, { status: 403 })
    );
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(403);
        expect(classifyModelPreferencesError(error)).toBe('terminal');
      }
    );
  });

  it('keeps a tRPC code when a sibling status field is malformed', async () => {
    useFetch(() =>
      jsonResponse({
        error: {
          code: -32_001,
          data: { code: 'UNAUTHORIZED', httpStatus: 'not-a-number' },
          message: 'Unauthorized',
        },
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

  it('keeps the HTTP status when the error body is a non-object JSON value', async () => {
    useFetch(() => jsonResponse(null, { status: 403 }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(error.status).toBe(403);
        expect(classifyModelPreferencesError(error)).toBe('terminal');
      }
    );
  });

  it('maps tRPC INTERNAL_SERVER_ERROR envelope to retryable', async () => {
    useFetch(() =>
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
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('maps tRPC UNAUTHORIZED envelope to terminal with trpcCode', async () => {
    useFetch(() =>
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
    useFetch(() => jsonResponse({ not: 'an envelope' }));
    await expectModelPreferencesError(
      () => fetchModelPreferences(clientOpts()),
      error => {
        expect(classifyModelPreferencesError(error)).toBe('retryable');
      }
    );
  });

  it('never adds a batch query parameter on get', async () => {
    const { seen } = useFetch(() => favoritesEnvelope());
    await fetchModelPreferences({ ...clientOpts(), organizationId: 'org-2' });
    expect(firstRequest(seen).input).not.toMatch(/[?&]batch=/);
  });
});
