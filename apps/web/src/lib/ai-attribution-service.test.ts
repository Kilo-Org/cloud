import crypto from 'crypto';
import { inspect } from 'node:util';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  AIAttributionServiceError,
  createFlexibleAIAttributionTracker,
  deleteAIAttribution,
  getAIAttributionDebugData,
  getFileAttributionEvents,
  trackAIAttribution,
} from './ai-attribution-service';

const mockStsToken = jest.fn<Promise<string>, [string, { audience: string; scope: string }]>();

// The switch's STS arm, with the token client faked: the test observes only which contract
// reached the issuer.
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: (environment: string, request: { audience: string; scope: string }) =>
    mockStsToken(environment, request),
  stsCallerToken: (environment: string, request: { audience: string; scope: string }) =>
    mockStsToken(environment, request),
  stsServiceTokenFrom: jest.fn(),
  stsTokenFailure: (error: unknown) => ({
    errorName: error instanceof Error ? error.name : typeof error,
    reason: 'mint_failed',
  }),
}));

const fixture = {
  organization_id: 'org-example',
  project_id: 'project-example',
  file_path: 'a.ts',
};
const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const SECRET = 'legacy-attribution-secret';
const TOKEN = 'sts-attribution-token';
const originalRead = globalThis.__kilocodeServerSecretRead;

function setRuntime(values: Record<string, string | undefined>): void {
  jest.replaceProperty(process, 'env', { ...process.env, ...values });
}

/** The secret read the `legacy` arm uses; under `sts` it must never run. */
function installSecretReadSpy(): jest.Mock {
  const read = jest.fn(async () => {
    throw new Error('the legacy secret was read under sts');
  });
  installServerSecretRead(Object.assign(read, { fromSts: () => true }));
  return read;
}

let fetchSpy: jest.SpiedFunction<typeof fetch>;
let consoleError: jest.SpyInstance;

beforeEach(() => {
  mockStsToken.mockReset();
  fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify({ success: false, error: 'fixture' })));
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  jest.restoreAllMocks();
});

it('keeps the legacy attribution authorization header bytes', async () => {
  const env = 'fixture-env-key';
  setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: env });
  fetchSpy.mockResolvedValue(new Response(null, { status: 503 }));

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow(
    'AI Attribution service error (503)'
  );
  expect(fetchSpy).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  );
  const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
  expect(headers.get('x-admin-secret')).toBe(env);
  expect(headers.has('authorization')).toBe(false);
  expect(mockStsToken).not.toHaveBeenCalled();
});

it('sends nothing when the selected credential cannot be read', async () => {
  installServerSecretRead(
    Object.assign(
      async () => {
        throw new Error('selected read unavailable');
      },
      { fromSts: () => true }
    )
  );

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow('selected read unavailable');
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('does not send or disclose a malformed selected authorization value', async () => {
  installServerSecretRead(
    Object.assign(async () => 'attribution-first\r\nattribution-second', { fromSts: () => true })
  );

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow(
    /^AI Attribution authorization header is invalid$/
  );
  expect(fetchSpy).not.toHaveBeenCalled();
});

describe('sts', () => {
  const calls = [
    {
      name: 'GET /admin/attribution-events',
      path: '/admin/attribution-events',
      method: 'GET',
      scope: 'ai-attribution:admin.read',
      run: () => getFileAttributionEvents(fixture),
    },
    {
      name: 'GET /admin/debug-data',
      path: '/admin/debug-data',
      method: 'GET',
      scope: 'ai-attribution:admin.read',
      run: () => getAIAttributionDebugData(fixture),
    },
    {
      name: 'DELETE /admin/attribution/7',
      path: '/admin/attribution/7',
      method: 'DELETE',
      scope: 'ai-attribution:admin.write',
      run: () => deleteAIAttribution({ ...fixture, attribution_id: 7 }),
    },
    {
      name: 'POST /admin/attributions/track',
      path: '/admin/attributions/track',
      method: 'POST',
      scope: 'ai-attribution:admin.write',
      run: () =>
        trackAIAttribution({
          ...fixture,
          user_id: 'user-example',
          branch: 'main',
          status: 'accepted',
          task_id: null,
          lines_added: [],
          lines_removed: [],
        }),
    },
  ];

  test.each(calls)(
    '$name sends only the $scope token, never the secret',
    async ({ path, method, scope, run }) => {
      setRuntime({
        ...PRODUCTION,
        AI_ATTRIBUTION_ADMIN_SECRET: SECRET,
      });
      const secretRead = installSecretReadSpy();
      mockStsToken.mockResolvedValue(TOKEN);

      // The fixture body answers `success: false`, which the GETs surface as their own error; the
      // request itself is what this test pins.
      await run().catch(() => undefined);

      expect(mockStsToken).toHaveBeenCalledWith('production', {
        audience: 'ai-attribution',
        scope,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [requestUrl, init] = fetchSpy.mock.calls[0] ?? [];
      if (typeof requestUrl !== 'string') throw new Error('expected a URL string');
      const request = new URL(requestUrl);
      expect(request.origin).toBe('https://ai-attribution.kiloapps.io');
      expect(request.pathname).toBe(path);
      expect(init?.method).toBe(method);
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(headers.has('x-admin-secret')).toBe(false);
      expect(JSON.stringify(init)).not.toContain(SECRET);
      expect(secretRead).not.toHaveBeenCalled();
    }
  );

  it('a refused mint fails closed with no fetch and no legacy fallback', async () => {
    setRuntime({
      ...PRODUCTION,
      AI_ATTRIBUTION_ADMIN_SECRET: SECRET,
    });
    const secretRead = installSecretReadSpy();
    mockStsToken.mockRejectedValue(new Error('mint denied'));

    await expect(getFileAttributionEvents(fixture)).rejects.toMatchObject({
      name: 'ServiceSenderCredentialError',
      failure: { kind: 'unavailable', reason: 'mint_failed' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'ai attribution admin: no STS token; request refused',
      {
        variable: 'AI_ATTRIBUTION_SERVICE_URL',
        errorName: 'Error',
        reason: 'mint_failed',
      }
    );
  });
});

it('forwards debug pagination parameters and parses the next cursor', async () => {
  setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
  const nextCursor = { created_at: '2026-10-31 23:58:40', id: 1 };
  fetchSpy.mockResolvedValue(
    new Response(
      JSON.stringify({
        success: true,
        data: {
          doKey: 'org-example/project-example/a.ts',
          attributions: [],
          summary: {
            total_attributions: 0,
            total_lines_added: 0,
            total_lines_removed: 0,
            by_status: {},
            by_branch: {},
          },
          instance_summary: {
            total_attributions: 0,
            total_lines_added: 0,
            total_lines_removed: 0,
            by_status: {},
            by_branch: {},
          },
          nextCursor,
        },
      })
    )
  );

  const result = await getAIAttributionDebugData({
    ...fixture,
    limit: 25,
    cursor: nextCursor,
  });

  const [requestUrl] = fetchSpy.mock.calls[0] ?? [];
  if (typeof requestUrl !== 'string') throw new Error('expected a URL string');
  const request = new URL(requestUrl);
  expect(request.searchParams.get('limit')).toBe('25');
  expect(request.searchParams.get('cursor')).toBe(JSON.stringify(nextCursor));
  expect(result.success && result.data.nextCursor).toEqual(nextCursor);
});

it('validates debug attribution statuses through the shared contract', async () => {
  setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
  const debugBody = (status: string) => ({
    success: true,
    data: {
      doKey: 'org-example/project-example/a.ts',
      attributions: [
        {
          id: 1,
          user_id: 'user-example',
          organization_id: null,
          project_id: 'project-example',
          branch: 'main',
          file_path: 'a.ts',
          status,
          task_id: null,
          created_at: '2026-10-31 23:58:40',
          lines_added: [],
          lines_removed: [],
        },
      ],
      summary: {
        total_attributions: 1,
        total_lines_added: 0,
        total_lines_removed: 0,
        by_status: { accepted: 1 },
        by_branch: { main: 1 },
      },
    },
  });

  fetchSpy.mockResolvedValue(new Response(JSON.stringify(debugBody('accepted'))));
  const accepted = await getAIAttributionDebugData(fixture);
  expect(accepted.success && accepted.data.attributions[0]?.status).toBe('accepted');

  fetchSpy.mockResolvedValue(new Response(JSON.stringify(debugBody('pending'))));
  await expect(getAIAttributionDebugData(fixture)).rejects.toMatchObject({
    failure: 'upstream_error',
    message: 'AI Attribution service returned an invalid response',
  });
});

describe('createFlexibleAIAttributionTracker', () => {
  const hash = (line: string) => crypto.createHash('sha1').update(line.trim()).digest('hex');
  const eventsResponse = (events: { id: number; lineHashes: string[] }[]) =>
    new Response(
      JSON.stringify({
        success: true,
        data: { events: events.map(e => ({ ...e, taskId: null })) },
      })
    );

  it('processes chunks while the attribution fetch is still pending', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveFetch!: (response: Response) => void;
    const fetchStarted = new Promise<void>(resolve => {
      fetchSpy.mockImplementation(() => {
        resolve();
        return new Promise<Response>(r => {
          resolveFetch = r;
        });
      });
    });

    const tracker = createFlexibleAIAttributionTracker(fixture);

    await fetchStarted;
    tracker.processChunk({ codeChunk: 'line one\nline two', startLine: 1 });
    // Overlapping line 2 is deduplicated; line 3 is new.
    tracker.processChunk({ codeChunk: 'line two\nline three', startLine: 2 });
    expect(consoleWarn).not.toHaveBeenCalled();

    resolveFetch(eventsResponse([{ id: 1, lineHashes: [hash('line one'), hash('line three')] }]));

    await expect(tracker.getStats()).resolves.toEqual({
      totalLines: 3,
      totalAiLines: 2,
      retentionScore: 2 / 3,
    });
  });

  it('reports total lines with no AI lines when there are no attribution events', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(eventsResponse([]));

    const tracker = createFlexibleAIAttributionTracker(fixture);
    tracker.processChunk({ codeChunk: 'line one\nline two', startLine: 1 });

    await expect(tracker.getStats()).resolves.toEqual({
      totalLines: 2,
      totalAiLines: null,
      retentionScore: null,
    });
  });

  it('reports null stats for an empty file', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(eventsResponse([{ id: 1, lineHashes: [hash('line one')] }]));

    const tracker = createFlexibleAIAttributionTracker(fixture);

    await expect(tracker.getStats()).resolves.toEqual({
      totalLines: null,
      totalAiLines: null,
      retentionScore: null,
    });
  });

  it('catches a fetch failure immediately and returns null stats without unhandled rejection', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    fetchSpy.mockRejectedValue(new Error('worker down'));

    const tracker = createFlexibleAIAttributionTracker(fixture);
    // Let the rejection settle before any getStats() call.
    await new Promise(resolve => setImmediate(resolve));
    expect(consoleWarn).toHaveBeenCalledTimes(1);
    tracker.processChunk({ codeChunk: 'line one', startLine: 1 });

    await expect(tracker.getStats()).resolves.toEqual({
      totalLines: null,
      totalAiLines: null,
      retentionScore: null,
    });
  });
});

describe('upstream failure redaction', () => {
  const marker = 'canary-synthetic-attribution-marker';
  const canaryFixture = {
    organization_id: 'org-example',
    project_id: `project-${marker}`,
    file_path: `path-${marker}.ts`,
    branch: `branch-${marker}`,
  };

  function captureConsole() {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    return {
      warn,
      expectNoMarker() {
        for (const call of [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls]) {
          expect(inspect(call, { depth: null })).not.toContain(marker);
        }
      },
    };
  }

  async function expectSafeError(
    promise: Promise<unknown>,
    expectedMessage: string,
    expectedStatus: number
  ) {
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AIAttributionServiceError);
    expect(error).toMatchObject({ failure: 'upstream_error', status: expectedStatus });
    expect((error as Error).message).toBe(expectedMessage);
    expect((error as Error).cause).toBeUndefined();
    expect(inspect(error, { depth: null })).not.toContain(marker);
  }

  const callers = [
    { name: 'getFileAttributionEvents', run: () => getFileAttributionEvents(canaryFixture) },
    { name: 'getAIAttributionDebugData', run: () => getAIAttributionDebugData(canaryFixture) },
    {
      name: 'deleteAIAttribution',
      run: () => deleteAIAttribution({ ...canaryFixture, attribution_id: 7 }),
    },
  ];

  test.each(callers)(
    '$name discards a non-OK body without leaking its text or request parameters',
    async ({ run }) => {
      setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
      fetchSpy.mockResolvedValue(new Response(`upstream ${marker}`, { status: 502 }));
      const consoleSpies = captureConsole();

      await expectSafeError(run(), 'AI Attribution service error (502)', 502);
      consoleSpies.expectNoMarker();
    }
  );

  test.each(callers)(
    '$name hides parser details for a non-JSON success response',
    async ({ run }) => {
      setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
      fetchSpy.mockResolvedValue(new Response(`not-json ${marker}`));
      const consoleSpies = captureConsole();

      await expectSafeError(run(), 'AI Attribution service returned an invalid response', 200);
      consoleSpies.expectNoMarker();
    }
  );

  it('getFileAttributionEvents does not include the upstream error string on success:false', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: `upstream ${marker}` }))
    );
    const consoleSpies = captureConsole();

    await expectSafeError(
      getFileAttributionEvents(canaryFixture),
      'AI Attribution service returned an error response',
      200
    );
    consoleSpies.expectNoMarker();
  });

  it('tracker warns with only organization id, error name and HTTP status for a non-OK reply', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(new Response(`upstream ${marker}`, { status: 503 }));
    const consoleSpies = captureConsole();

    const tracker = createFlexibleAIAttributionTracker(canaryFixture);
    await expect(tracker.getStats()).resolves.toEqual({
      totalLines: null,
      totalAiLines: null,
      retentionScore: null,
    });
    expect(consoleSpies.warn).toHaveBeenCalledWith(
      'Failed to fetch AI attribution events, skipping AI line counting',
      {
        organization_id: canaryFixture.organization_id,
        errorName: 'AIAttributionServiceError',
        status: 503,
      }
    );
    consoleSpies.expectNoMarker();
  });

  it('tracker does not log parser details for a non-JSON success reply', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(new Response(`not-json ${marker}`));
    const consoleSpies = captureConsole();

    const tracker = createFlexibleAIAttributionTracker(canaryFixture);
    await expect(tracker.getStats()).resolves.toEqual({
      totalLines: null,
      totalAiLines: null,
      retentionScore: null,
    });
    expect(consoleSpies.warn).toHaveBeenCalledWith(
      'Failed to fetch AI attribution events, skipping AI line counting',
      {
        organization_id: canaryFixture.organization_id,
        errorName: 'AIAttributionServiceError',
        status: 200,
      }
    );
    consoleSpies.expectNoMarker();
  });

  it('tracker does not log a rejected fetch message', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockRejectedValue(new Error(`worker failed ${marker}`));
    const consoleSpies = captureConsole();

    const tracker = createFlexibleAIAttributionTracker(canaryFixture);
    await expect(tracker.getStats()).resolves.toEqual({
      totalLines: null,
      totalAiLines: null,
      retentionScore: null,
    });
    expect(consoleSpies.warn).toHaveBeenCalledWith(
      'Failed to fetch AI attribution events, skipping AI line counting',
      {
        organization_id: canaryFixture.organization_id,
        errorName: 'Error',
      }
    );
    consoleSpies.expectNoMarker();
  });
});

describe('trackAIAttribution', () => {
  const trackRequest = {
    organization_id: fixture.organization_id,
    user_id: 'user-example',
    project_id: fixture.project_id,
    branch: 'main',
    file_path: fixture.file_path,
    status: 'accepted' as const,
    task_id: null,
    lines_added: [{ line_number: 0, line_hash: 'a'.repeat(40) }],
    lines_removed: [{ line_number: 1, line_hash: '' }],
  };
  const trackResult = {
    id: 42,
    user_id: trackRequest.user_id,
    project_id: trackRequest.project_id,
    organization_id: trackRequest.organization_id,
    branch: trackRequest.branch,
    file_path: trackRequest.file_path,
    status: trackRequest.status,
    task_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    linesAdded: 1,
    linesRemoved: 1,
  };

  it('serializes the payload as JSON and returns the parsed attribution', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: trackResult }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(trackAIAttribution(trackRequest)).resolves.toEqual(trackResult);

    const [requestUrl, init] = fetchSpy.mock.calls[0] ?? [];
    if (typeof requestUrl !== 'string') throw new Error('expected a URL string');
    expect(new URL(requestUrl).pathname).toBe('/admin/attributions/track');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual(trackRequest);
  });

  it('sanitizes a success:false response body', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: 'raw upstream detail' }))
    );

    const error = await trackAIAttribution(trackRequest).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AIAttributionServiceError);
    expect(error).toMatchObject({ failure: 'upstream_error', status: 200 });
    expect((error as Error).message).not.toContain('raw upstream detail');
  });

  test.each([
    { status: 400, failure: 'bad_request' },
    { status: 413, failure: 'payload_too_large' },
    { status: 429, failure: 'too_many_requests' },
    { status: 500, failure: 'upstream_error' },
    { status: 503, failure: 'upstream_error' },
  ] as const)(
    'maps upstream HTTP $status to $failure without leaking the body',
    async ({ status, failure }) => {
      setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
      fetchSpy.mockResolvedValue(new Response('raw upstream detail', { status }));

      const error = await trackAIAttribution(trackRequest).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(AIAttributionServiceError);
      expect(error).toMatchObject({ failure, status });
      expect((error as Error).message).not.toContain('raw upstream detail');
    }
  );

  it('sanitizes a malformed success response', async () => {
    setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: SECRET });
    fetchSpy.mockResolvedValue(new Response('not-json'));

    await expect(trackAIAttribution(trackRequest)).rejects.toMatchObject({
      name: 'AIAttributionServiceError',
      failure: 'upstream_error',
      status: 200,
    });
  });
});
