import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import mistralPackage from '@mistralai/mistralai/package.json';
import type { EmbeddingService as EmbeddingServiceType } from './embedding-providers';
import webPackageJson from '../../../package.json';

type MockEmbeddingResponse = { data: { embedding: number[] | null }[] };

const mockCreate = jest.fn<(input: unknown) => Promise<MockEmbeddingResponse>>();

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: jest.fn(async () => 'test-api-key'),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header', () => ({
  providerApiKeyHeaderValue: jest.fn((apiKey: string) => apiKey),
}));

jest.mock('@mistralai/mistralai', () => ({
  Mistral: jest.fn().mockImplementation(() => ({
    embeddings: { create: mockCreate },
  })),
}));

const warnSpy = jest.spyOn(console, 'warn');
const randomSpy = jest.spyOn(Math, 'random');
let EmbeddingService!: typeof EmbeddingServiceType;
let service: EmbeddingServiceType;
const SECRET = 'super-secret-api-key';

beforeAll(async () => {
  ({ EmbeddingService } = await import('./embedding-providers'));
});

describe('embedding provider configuration', () => {
  test('mistral uses the shared default embedding dimension', async () => {
    const { DEFAULT_EMBEDDING_DIMENSIONS, EMBEDDING_CONFIGS } =
      await import('./embedding-providers');
    expect(EMBEDDING_CONFIGS.mistral.dimensions).toBe(DEFAULT_EMBEDDING_DIMENSIONS);
  });
});

describe('@mistralai/mistralai dependency', () => {
  it('keeps the installed SDK aligned with the version pinned by the web app', () => {
    const pinnedVersion = webPackageJson.dependencies['@mistralai/mistralai'];

    expect(pinnedVersion).toBe('4.1.0');
    expect(mistralPackage.version).toBe(pinnedVersion);
  });
});

function response(embedding: number[] = [1, 2]): MockEmbeddingResponse {
  return { data: [{ embedding }] };
}

function mistralError(statusCode: number, headers?: unknown): Error {
  return Object.assign(new Error(`Mistral rejected request with ${SECRET}`), {
    name: 'MistralError',
    statusCode,
    body: JSON.stringify({ message: `invalid body ${SECRET}` }),
    ...(headers === undefined ? {} : { headers }),
  });
}

function captureRejection(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error('Expected embedding request to fail');
    },
    (error: unknown) => {
      if (!(error instanceof Error)) throw new Error('Expected an Error rejection');
      return error;
    }
  );
}

async function flushMicrotasks() {
  await jest.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  mockCreate.mockReset();
  warnSpy.mockReset().mockImplementation(() => {});
  randomSpy.mockReset().mockReturnValue(0.5);
  jest.useFakeTimers();
  service = new EmbeddingService('mistral');
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

afterAll(() => {
  warnSpy.mockRestore();
  randomSpy.mockRestore();
});

describe('embedding provider deterministic failures', () => {
  it.each([400, 401, 403, 404, 413, 422])(
    'fails fast on HTTP %i with one attempt and no retry delay',
    async statusCode => {
      mockCreate.mockRejectedValueOnce(mistralError(statusCode));

      const rejection = captureRejection(service.embedSingle('input'));
      await flushMicrotasks();
      const error = await rejection;

      expect(error.message).toBe('Mistral embedding failed after all retries');
      expect(error.message).not.toContain(SECRET);
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    }
  );

  it.each([
    ['SDKValidationError', 'validation failed'],
    ['AbortError', 'request aborted'],
    ['InvalidRequestError', 'invalid request'],
  ])('fails fast on deterministic %s errors', async (name, message) => {
    mockCreate.mockRejectedValueOnce(Object.assign(new Error(message), { name }));

    const rejection = captureRejection(service.embedSingle('input'));
    await flushMicrotasks();
    const error = await rejection;

    expect(error.message).toBe('Mistral embedding failed after all retries');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('fails fast on unclassified non-network errors', async () => {
    mockCreate.mockRejectedValueOnce(new Error(`unexpected provider failure ${SECRET}`));

    const rejection = captureRejection(service.embedSingle('input'));
    await flushMicrotasks();
    const error = await rejection;

    expect(error.message).toBe('Mistral embedding failed after all retries');
    expect(error.message).not.toContain(SECRET);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('embedding provider transient failures', () => {
  it.each([408, 425, 429, 500, 502, 503, 504])(
    'retries HTTP %i and succeeds on a later attempt',
    async statusCode => {
      mockCreate
        .mockRejectedValueOnce(mistralError(statusCode))
        .mockResolvedValueOnce(response([3, 4]));

      const result = service.embedSingle('input');
      await jest.advanceTimersByTimeAsync(10_000);

      await expect(result).resolves.toEqual({ embedding: [3, 4] });
      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['ConnectionError', 'RequestTimeoutError', 'TimeoutError'])(
    'retries transient %s SDK errors',
    async name => {
      mockCreate
        .mockRejectedValueOnce(Object.assign(new Error(`temporary ${SECRET}`), { name }))
        .mockResolvedValueOnce(response());

      const result = service.embedSingle('input');
      await jest.advanceTimersByTimeAsync(10_000);

      await expect(result).resolves.toEqual({ embedding: [1, 2] });
      expect(mockCreate).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'])(
    'inspects bounded cause chains for transient network code %s',
    async code => {
      const inner = Object.assign(new Error('transport failed'), { code });
      const outer = Object.assign(new Error('embedding call failed'), { cause: inner });
      mockCreate.mockRejectedValueOnce(outer).mockResolvedValueOnce(response());

      const result = service.embedSingle('input');
      await jest.advanceTimersByTimeAsync(10_000);

      await expect(result).resolves.toEqual({ embedding: [1, 2] });
      expect(mockCreate).toHaveBeenCalledTimes(2);
    }
  );

  it('retries fetch-failed TypeErrors', async () => {
    mockCreate
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(response());

    const result = service.embedSingle('input');
    await jest.advanceTimersByTimeAsync(10_000);

    await expect(result).resolves.toEqual({ embedding: [1, 2] });
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });
});

describe('embedding provider retry delays', () => {
  it('uses jittered exponential backoff and stops after three failed attempts', async () => {
    randomSpy.mockReturnValue(0.5);
    mockCreate
      .mockRejectedValueOnce(mistralError(503))
      .mockRejectedValueOnce(mistralError(503))
      .mockRejectedValueOnce(mistralError(503));

    const rejection = captureRejection(service.embedSingle('input'));

    await flushMicrotasks();
    expect(mockCreate).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(749);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockCreate).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(1499);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);

    const error = await rejection;
    expect(error.message).toBe('Mistral embedding failed after all retries');
    expect(error.message).not.toContain(SECRET);
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    const warningText = warnSpy.mock.calls.flat().join(' ');
    expect(warningText).not.toContain(SECRET);
    expect(warningText).not.toContain('invalid body');
  });

  it.each([
    [0, 500, 1000],
    [1, 1000, 2000],
  ])(
    'keeps equal jitter within [50%%, 100%%] for random value %s',
    async (randomValue, firstDelayMs, secondDelayMs) => {
      randomSpy.mockReturnValue(randomValue);
      mockCreate
        .mockRejectedValueOnce(mistralError(503))
        .mockRejectedValueOnce(mistralError(503))
        .mockResolvedValueOnce(response());

      const result = service.embedSingle('input');
      await flushMicrotasks();
      expect(mockCreate).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(firstDelayMs - 1);
      expect(mockCreate).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(mockCreate).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(secondDelayMs - 1);
      expect(mockCreate).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(mockCreate).toHaveBeenCalledTimes(3);

      await expect(result).resolves.toEqual({ embedding: [1, 2] });
    }
  );

  it('honors a Retry-After header instead of the jittered backoff', async () => {
    randomSpy.mockReturnValue(0);
    mockCreate
      .mockRejectedValueOnce(mistralError(429, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(response());

    const result = service.embedSingle('input');
    await flushMicrotasks();
    expect(mockCreate).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1999);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockCreate).toHaveBeenCalledTimes(2);

    await expect(result).resolves.toEqual({ embedding: [1, 2] });
  });

  it('reads Retry-After from rawResponse Headers and caps excessive delays', async () => {
    randomSpy.mockReturnValue(0);
    const error = mistralError(503);
    Object.assign(error, {
      rawResponse: { status: 503, headers: new Headers({ 'retry-after': '120' }) },
    });
    mockCreate.mockRejectedValueOnce(error).mockResolvedValueOnce(response());

    const result = service.embedSingle('input');
    await flushMicrotasks();
    expect(mockCreate).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(29_999);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockCreate).toHaveBeenCalledTimes(2);

    await expect(result).resolves.toEqual({ embedding: [1, 2] });
  });
});
