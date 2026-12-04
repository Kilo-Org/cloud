import type * as ServerConfig from '@kilocode/web-shared/lib/config.server';

const mockConfig = {
  gitTokenServiceUrl: 'https://git-token-service.example.test',
};

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual = jest.requireActual<typeof ServerConfig>('@kilocode/web-shared/lib/config.server');
  return {
    ...actual,
    get GIT_TOKEN_SERVICE_API_URL() {
      return mockConfig.gitTokenServiceUrl;
    },
  };
});

jest.mock('./forge-token-mint', () => ({
  mintForgeAccountToken: jest.fn(),
  forgeTokenServiceOrigin: jest.fn(),
}));
jest.mock('../git-token-service-auth', () => ({
  gitTokenServiceAuth: jest.fn(),
}));

import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import {
  BitbucketRepositoryListResultSchema,
  fetchBitbucketRepositoriesFromTokenService,
  fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome,
} from './token-service-client';
import { forgeTokenServiceOrigin, mintForgeAccountToken } from './forge-token-mint';

const REPOSITORY_LIST_RESPONSE_MAX_BYTES = 4_194_304;
const REPOSITORY_LIST_URL = `${mockConfig.gitTokenServiceUrl}/internal/bitbucket/repositories`;
const WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';

function repository(index: number) {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    workspaceUuid: WORKSPACE_UUID,
    name: `repository-${index}`,
    fullName: `acme/repository-${index}`,
    private: true,
  };
}

function repositories(count: number) {
  return Array.from({ length: count }, (_value, index) => repository(index));
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function chunkedJsonResponse(totalBytes: number): Response {
  const chunkBytes = 1_048_576;
  const encoder = new TextEncoder();
  let emittedBytes = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (emittedBytes >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - emittedBytes);
      controller.enqueue(encoder.encode('x'.repeat(size)));
      emittedBytes += size;
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/json' } });
}

function pendingStreamBody(): ReadableStream<Uint8Array> {
  // A body that never yields: the call resolves only while the declared size is
  // checked before the stream is read.
  return new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
  });
}

function mockFetchResponse(response: Response) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async () => response);
}

beforeEach(() => {
  // The sender chosen by the current modes: the STS caller token with the browser UTS proof, or
  // the legacy credential when no proof rides along.
  jest.mocked(gitTokenServiceAuth).mockImplementation(async (...args) => {
    const utsBearer = args[4];
    const headers: Record<string, string> =
      utsBearer === undefined
        ? { 'x-test-sender': 'legacy' }
        : {
            'x-kilo-service-authorization': 'sts-caller-fixture',
            'x-kilo-git-user-assertion': utsBearer,
          };
    return utsBearer === undefined ? { headers } : { headers, redirect: 'error' };
  });
});

describe('BitbucketRepositoryListResultSchema', () => {
  it.each(['insufficient_permissions', 'invalid_request'] as const)(
    'accepts the static token-service %s result',
    status => {
      expect(BitbucketRepositoryListResultSchema.parse({ status })).toEqual({ status });
    }
  );
});

describe('fetchBitbucketRepositoriesFromTokenService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts a repository listing at the maximum repository count', async () => {
    const fetchMock = mockFetchResponse(
      jsonResponse({
        status: 'available',
        repositories: repositories(BITBUCKET_MAX_REPOSITORY_ITEMS),
      })
    );

    const result = await fetchBitbucketRepositoriesFromTokenService('repository-list-user');

    expect(result.status).toBe('available');
    expect(result.status === 'available' ? result.repositories.length : 0).toBe(
      BITBUCKET_MAX_REPOSITORY_ITEMS
    );
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(REPOSITORY_LIST_URL);
    expect(init?.redirect).toBe('manual');
  });

  it('answers temporarily_unavailable for a listing above the maximum repository count', async () => {
    mockFetchResponse(
      jsonResponse({
        status: 'available',
        repositories: repositories(BITBUCKET_MAX_REPOSITORY_ITEMS + 1),
      })
    );

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user')
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
  });

  it('answers temporarily_unavailable for a declared Content-Length above the response byte ceiling', async () => {
    const response = new Response(pendingStreamBody(), {
      headers: {
        'content-type': 'application/json',
        'content-length': String(REPOSITORY_LIST_RESPONSE_MAX_BYTES + 1),
      },
    });
    mockFetchResponse(response);

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user')
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(response.bodyUsed).toBe(false);
  });

  it('answers temporarily_unavailable for a streamed body above the response byte ceiling', async () => {
    mockFetchResponse(chunkedJsonResponse(REPOSITORY_LIST_RESPONSE_MAX_BYTES + 1_048_576));

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user')
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
  });

  it('answers temporarily_unavailable for a non-JSON content type', async () => {
    mockFetchResponse(
      new Response(JSON.stringify({ status: 'available', repositories: [] }), {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      })
    );

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user')
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
  });

  it('answers temporarily_unavailable for a response reported as redirected', async () => {
    const response = new Response(pendingStreamBody(), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    Object.defineProperty(response, 'redirected', { value: true });
    mockFetchResponse(response);

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user')
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(response.bodyUsed).toBe(false);
  });

  it('answers temporarily_unavailable for a 302 response with manual redirects', async () => {
    const fetchMock = mockFetchResponse(
      new Response(null, {
        status: 302,
        headers: { location: 'https://redirected.example.test/' },
      })
    );

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user')
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(init?.redirect).toBe('manual');
  });
});

describe('fetchBitbucketRepositoriesFromTokenService UTS arm', () => {
  const originalIssuer = process.env.GIT_FORGE_TOKEN_ISSUER;
  const mint = jest.mocked(mintForgeAccountToken);
  const origin = jest.mocked(forgeTokenServiceOrigin);
  const auth = jest.mocked(gitTokenServiceAuth);
  const ORG = '123e4567-e89b-12d3-a456-426614174030';
  const session = {
    userId: 'repository-list-user',
    headersList: new Headers(),
    scopedUtsBrowserSession: true,
    webSessionId: '123e4567-e89b-12d3-a456-426614174031',
    webSessionPepper: 'pepper',
  };

  beforeEach(() => {
    process.env.GIT_FORGE_TOKEN_ISSUER = 'uts';
    mint.mockReset();
    origin.mockReset().mockReturnValue('https://git-token-service.example.test');
    auth.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalIssuer === undefined) delete process.env.GIT_FORGE_TOKEN_ISSUER;
    else process.env.GIT_FORGE_TOKEN_ISSUER = originalIssuer;
  });

  it('mints one organization-bound UTS token and never the HS256 signer', async () => {
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    const fetchMock = mockFetchResponse(
      jsonResponse({ status: 'available', repositories: repositories(1) })
    );

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG, session)
    ).resolves.toEqual({ status: 'available', repositories: repositories(1) });
    expect(mint).toHaveBeenCalledWith(session, ORG);
    expect(auth).toHaveBeenCalledWith(
      '/internal/bitbucket/repositories',
      'repository-list-user',
      ORG,
      undefined,
      'uts-token'
    );
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(init?.headers).toEqual({
      Accept: 'application/json',
      'x-kilo-service-authorization': 'sts-caller-fixture',
      'x-kilo-git-user-assertion': 'uts-token',
    });
    expect(init?.redirect).toBe('error');
  });

  it('refuses a selected UTS call whose sender is not STS instead of downgrading', async () => {
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    auth.mockRejectedValueOnce(new Error('browser issuer requires STS'));
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await expect(
      fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome('repository-list-user', ORG, session)
    ).resolves.toEqual({ result: { status: 'not_connected' }, refusal: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses before minting when the organization is missing', async () => {
    const fetchMock = mockFetchResponse(jsonResponse({}));

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user', undefined, session)
    ).resolves.toEqual({ status: 'invalid_request' });
    expect(mint).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a refused session to not_connected and never falls back to the local signer', async () => {
    mint.mockResolvedValue({ kind: 'refused' });
    const fetchMock = mockFetchResponse(jsonResponse({}));

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG, session)
    ).resolves.toEqual({ status: 'not_connected' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
  });

  it('keeps UTS unavailability retryable', async () => {
    mint.mockResolvedValue({ kind: 'retryable' });

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG, session)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(auth).not.toHaveBeenCalled();
  });

  it('maps a service authentication refusal to not_connected and keeps 503 retryable', async () => {
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    mockFetchResponse(new Response(null, { status: 403 }));

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG, session)
    ).resolves.toEqual({ status: 'not_connected' });

    mockFetchResponse(new Response(null, { status: 503 }));
    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG, session)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
  });

  it('maps a receiver 400 to the permanent invalid_request result', async () => {
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    mockFetchResponse(new Response(null, { status: 400 }));

    await expect(
      fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG, session)
    ).resolves.toEqual({ status: 'invalid_request' });
  });

  it('marks an HTTP refusal as a refusal in the outcome', async () => {
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    mockFetchResponse(new Response(null, { status: 403 }));

    await expect(
      fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome('repository-list-user', ORG, session)
    ).resolves.toEqual({ result: { status: 'not_connected' }, refusal: true });
  });

  it('does not mark an ordinary not_connected listing body as a refusal', async () => {
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    mockFetchResponse(jsonResponse({ status: 'not_connected' }));

    await expect(
      fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome('repository-list-user', ORG, session)
    ).resolves.toEqual({ result: { status: 'not_connected' }, refusal: false });
  });

  it('refuses to send the UTS bearer to an unregistered origin', async () => {
    origin.mockReturnValue('https://elsewhere.example.test');
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await expect(
      fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome('repository-list-user', ORG, session)
    ).resolves.toEqual({ result: { status: 'not_connected' }, refusal: true });
    expect(mint).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a malformed token-service URL before minting', async () => {
    const previousUrl = mockConfig.gitTokenServiceUrl;
    mockConfig.gitTokenServiceUrl = 'not a url';
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    const fetchMock = jest.spyOn(globalThis, 'fetch');
    try {
      await expect(
        fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome('repository-list-user', ORG, session)
      ).resolves.toEqual({ result: { status: 'not_connected' }, refusal: true });
      expect(mint).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      mockConfig.gitTokenServiceUrl = previousUrl;
    }
  });

  it('stays on the legacy arm without a browser context or with the flag off', async () => {
    mint.mockResolvedValue({ kind: 'issued', token: 'uts-token' });
    mockFetchResponse(jsonResponse({ status: 'available', repositories: [] }));

    await fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG);
    process.env.GIT_FORGE_TOKEN_ISSUER = 'legacy';
    await fetchBitbucketRepositoriesFromTokenService('repository-list-user', ORG, session);

    expect(mint).not.toHaveBeenCalled();
    expect(auth).toHaveBeenCalledTimes(2);
    expect(auth.mock.calls.every(call => call[4] === undefined)).toBe(true);
  });
});
