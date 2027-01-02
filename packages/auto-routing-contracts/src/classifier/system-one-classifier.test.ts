import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedClassifierInput } from '../index';
import {
  buildClassifierRequest,
  ClassifierRunError,
  classifyInRegion,
  classifyWithSystemOne,
  createSystemOneClient,
  OPENROUTER_APP_TITLE,
  OPENROUTER_ATTRIBUTION_HEADERS,
  OPENROUTER_HTTP_REFERER,
  OPENROUTER_SYSTEM_ONE_URL,
  requestSystemOne,
  VERCEL_SYSTEM_ONE_URL,
} from './system-one-classifier';

const input = {
  apiKind: 'chat_completions',
  requestedModel: 'kilo-auto/efficient',
  systemPromptPrefix: 'You are Kilo Code.',
  userPromptPrefix: 'Add a members endpoint.',
  latestUserPromptPrefix: 'Actually, first fix the failing login test.',
  messageCount: 4,
  hasTools: true,
  stream: true,
  providerHints: { provider: null, providerOptions: null },
} satisfies NormalizedClassifierInput;

const client = { apiKey: 'sk-or-test', attributionHeaders: { 'X-Title': 'Kilo Code' } };

function choice(selected: string, probabilities: Record<string, number>) {
  return { type: 'choice', choice: selected, confidence: 0.7, probabilities };
}

function answers(routeKeyProbabilities: Record<string, number>) {
  const [topRouteKey] = Object.entries(routeKeyProbabilities).sort((a, b) => b[1] - a[1])[0];
  return {
    routeKey: choice(topRouteKey, routeKeyProbabilities),
    contextComplexity: choice('medium', { small: 0.2, medium: 0.7, large: 0.1 }),
    reasoningComplexity: choice('low', { low: 0.8, medium: 0.2, high: 0 }),
    riskLevel: choice('medium', { low: 0.3, medium: 0.6, high: 0.1 }),
    executionMode: choice('code_change', { code_change: 0.9, answer_only: 0.1 }),
    requiresTools: { type: 'noul', noul: 0.92 },
  };
}

function mockFetch(response: Response) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('classifyWithSystemOne', () => {
  it('sends the preview data-collection policy to System One', async () => {
    const fetchMock = mockFetch(
      Response.json({
        answers: answers({ 'implementation/feature_development': 1 }),
        usage: { cost: 0.000265 },
      })
    );

    await classifyWithSystemOne(client, input, 'typesafe/jev-1.13', { data_collection: 'deny' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(OPENROUTER_SYSTEM_ONE_URL);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    expect(body?.provider).toEqual({ data_collection: 'deny' });
  });

  it('rejects an oversized response even when it is otherwise valid', async () => {
    mockFetch(
      Response.json({
        answers: answers({ 'implementation/feature_development': 1 }),
        usage: { cost: 0.000265 },
        padding: 'x'.repeat(64 * 1024),
      })
    );
    await expect(classifyWithSystemOne(client, input, 'typesafe/jev-1.13')).rejects.toMatchObject({
      failureStage: 'invalid_response',
      cost: null,
    });
  });

  it('rejects an answer with too many probabilities', async () => {
    const probabilities = Object.fromEntries(
      Array.from({ length: 257 }, (_, index) => [`implementation/feature_${index}`, 0])
    );
    mockFetch(
      Response.json({
        answers: answers({ 'implementation/feature_development': 1, ...probabilities }),
        usage: { cost: 0.000265 },
      })
    );
    await expect(classifyWithSystemOne(client, input, 'typesafe/jev-1.13')).rejects.toMatchObject({
      failureStage: 'invalid_response',
    });
  });

  it('keeps the policy on the retry', async () => {
    const fetchMock = mockFetch(new Response(null, { status: 403 }));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const provider = { data_collection: 'deny' as const, zdr: true, only: ['typesafe'] };

    await expect(
      classifyWithSystemOne(client, input, 'typesafe/jev-1.13', provider)
    ).rejects.toThrow('System One returned HTTP 403');

    const providers = fetchMock.mock.calls.map(([, init]) =>
      typeof init.body === 'string' ? JSON.parse(init.body).provider : null
    );
    expect(providers).toEqual([provider, provider]);
  });

  it('sends the classifier questions to OpenRouter System One and decodes the answers', async () => {
    const fetchMock = mockFetch(
      Response.json({
        id: 'gen-1',
        model: 'typesafe/jev-1.13-20260917',
        answers: answers({
          'debugging/test_repair': 0.8,
          'implementation/feature_development': 0.2,
        }),
        usage: { input_tokens: 6300, output_tokens: 0, cost: 0.000265 },
      })
    );

    await expect(classifyWithSystemOne(client, input, 'typesafe/jev-1.13')).resolves.toEqual({
      cost: 0.000265,
      classifierModel: 'typesafe/jev-1.13',
      classification: {
        taskType: 'debugging',
        subtaskType: 'test_repair',
        contextComplexity: 'medium',
        reasoningComplexity: 'low',
        riskLevel: 'medium',
        executionMode: 'code_change',
        requiresTools: true,
        confidence: 0.7,
      },
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(OPENROUTER_SYSTEM_ONE_URL);
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer sk-or-test',
      'X-Title': 'Kilo Code',
    });
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    expect(body).not.toHaveProperty('provider');
    expect(body).toEqual(
      JSON.parse(JSON.stringify(buildClassifierRequest(input, 'typesafe/jev-1.13')))
    );
  });

  it('picks the task type by summed probability before the subtype', async () => {
    // The single most likely route key is implementation/*, but debugging holds more mass.
    mockFetch(
      Response.json({
        id: 'gen-2',
        model: 'typesafe/jev-1.13',
        answers: answers({
          'implementation/feature_development': 0.4,
          'debugging/bug_fixing': 0.35,
          'debugging/root_cause_analysis': 0.25,
        }),
        usage: { input_tokens: 1, output_tokens: 0, cost: 0 },
      })
    );

    const result = await classifyWithSystemOne(client, input, 'typesafe/jev-1.13');

    expect(result.classification).toMatchObject({
      taskType: 'debugging',
      subtaskType: 'bug_fixing',
    });
  });

  it('refuses redirects without replaying the classifier request', async () => {
    const fetchMock = mockFetch(Response.redirect('https://other.example/', 307));

    await expect(classifyWithSystemOne(client, input, 'typesafe/jev-1.13')).rejects.toMatchObject({
      failureStage: 'http_307',
      cost: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');
  });

  it('throws an http-stage error without billing or retrying when OpenRouter rejects the request', async () => {
    const fetchMock = mockFetch(new Response('{"error":"bad model"}', { status: 400 }));

    await expect(
      classifyWithSystemOne(client, input, 'google/gemini-2.5-flash-lite')
    ).rejects.toMatchObject({
      name: 'ClassifierRunError',
      failureStage: 'http_400',
      cost: null,
      classifierModel: 'google/gemini-2.5-flash-lite',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries once after a rate limit and returns the second answer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 429 }))
      .mockResolvedValueOnce(
        Response.json({
          id: 'gen-5',
          model: 'typesafe/jev-1.13',
          answers: answers({ 'investigation/repo_exploration': 1 }),
          usage: { input_tokens: 10, output_tokens: 0, cost: 0.0003 },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await classifyWithSystemOne(client, input, 'typesafe/jev-1.13');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.cost).toBe(0.0003);
    expect(result.classification.subtaskType).toBe('repo_exploration');
  });

  it('skips the retry when maxTotalMs leaves less than a viable second attempt', async () => {
    const fetchMock = mockFetch(new Response('busy', { status: 429 }));

    await expect(
      classifyWithSystemOne(client, input, 'typesafe/jev-1.13', undefined, { maxTotalMs: 500 })
    ).rejects.toMatchObject({ failureStage: 'http_429', cost: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caps the retry timeout to the remaining maxTotalMs budget', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 429 }))
      .mockResolvedValueOnce(
        Response.json({
          id: 'gen-6',
          model: 'typesafe/jev-1.13',
          answers: answers({ 'investigation/repo_exploration': 1 }),
          usage: { input_tokens: 10, output_tokens: 0, cost: 0.0001 },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    await classifyWithSystemOne(client, input, 'typesafe/jev-1.13', undefined, {
      maxTotalMs: 1_000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(timeoutSpy.mock.calls[0][0]).toBe(1_000);
    const retryTimeoutMs = timeoutSpy.mock.calls[1][0];
    expect(retryTimeoutMs).toBeGreaterThanOrEqual(500);
    expect(retryTimeoutMs).toBeLessThan(1_000);
  });

  it('reports the billed cost when a successful response lacks a classifier answer', async () => {
    const { routeKey: _routeKey, ...withoutRouteKey } = answers({ 'debugging/bug_fixing': 1 });
    mockFetch(
      Response.json({
        id: 'gen-3',
        model: 'typesafe/jev-1.13',
        answers: withoutRouteKey,
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.00042 },
      })
    );

    const error = await classifyWithSystemOne(client, input, 'typesafe/jev-1.13').catch(
      (e: unknown) => e
    );

    expect(error).toBeInstanceOf(ClassifierRunError);
    expect(error).toMatchObject({
      failureStage: 'invalid_response',
      cost: 0.00042,
      schemaIssueSummary: ['answers.routeKey:invalid_type'],
    });
  });

  it('rejects route probabilities whose keys are not exact taxonomy criteria', async () => {
    mockFetch(
      Response.json({
        id: 'gen-7',
        model: 'typesafe/jev-1.13',
        answers: answers({ 'debugging/bug_fixing/extra': 1 }),
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.00017 },
      })
    );

    await expect(classifyWithSystemOne(client, input, 'typesafe/jev-1.13')).rejects.toMatchObject({
      failureStage: 'invalid_response',
      cost: 0.00017,
    });
  });

  it('ignores non-taxonomy route keys when summing task probabilities', async () => {
    mockFetch(
      Response.json({
        id: 'gen-8',
        model: 'typesafe/jev-1.13',
        answers: answers({
          'implementation/feature_development': 0.4,
          'debugging/bug_fixing/extra': 0.6,
        }),
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.00011 },
      })
    );

    const result = await classifyWithSystemOne(client, input, 'typesafe/jev-1.13');

    expect(result.classification).toMatchObject({
      taskType: 'implementation',
      subtaskType: 'feature_development',
    });
  });

  it('ignores non-taxonomy route keys when selecting the subtype', async () => {
    mockFetch(
      Response.json({
        id: 'gen-9',
        model: 'typesafe/jev-1.13',
        answers: answers({
          'debugging/bug_fixing': 0.4,
          'debugging/root_cause_analysis/extra': 0.6,
        }),
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.00013 },
      })
    );

    const result = await classifyWithSystemOne(client, input, 'typesafe/jev-1.13');

    expect(result.classification).toMatchObject({
      taskType: 'debugging',
      subtaskType: 'bug_fixing',
    });
  });

  it('rejects an answer outside the taxonomy', async () => {
    mockFetch(
      Response.json({
        id: 'gen-4',
        model: 'typesafe/jev-1.13',
        answers: {
          ...answers({ 'debugging/bug_fixing': 1 }),
          riskLevel: choice('extreme', { extreme: 1 }),
        },
        usage: { input_tokens: 10, output_tokens: 0, cost: 0.0001 },
      })
    );

    await expect(classifyWithSystemOne(client, input, 'typesafe/jev-1.13')).rejects.toMatchObject({
      failureStage: 'invalid_response',
      cost: 0.0001,
    });
  });

  it('wraps a network failure that persists after the retry as a transport-stage error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );

    await expect(classifyWithSystemOne(client, input, 'typesafe/jev-1.13')).rejects.toMatchObject({
      failureStage: 'transport',
      cost: null,
      message: 'fetch failed',
    });
  });
});

describe('classifyInRegion', () => {
  const target = { model: 'lab/decider', only: ['vertex'], region: 'eu' as const };
  const pinned = { only: ['vertex'], inferenceRegion: { scope: 'zone', geoRegion: 'eu' } };
  const answered = answers({ 'debugging/bug_fixing': 1 });

  function sentRequests(fetchMock: ReturnType<typeof mockFetch>) {
    return fetchMock.mock.calls.map(([url, init]) => ({
      url,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    }));
  }

  function vercelResponse(gateway: object) {
    return Response.json({
      model: 'lab/decider',
      answers: answered,
      usage: { input_tokens: 10, output_tokens: 0 },
      provider_metadata: { gateway },
    });
  }

  it.each([
    [undefined, {}],
    [{ data_collection: 'allow' as const, zdr: false }, {}],
    [
      { data_collection: 'deny' as const, zdr: true },
      { disallowPromptTraining: true, zeroDataRetention: true },
    ],
  ])('pins the Vercel request to the region under %j', async (policy, dataHandling) => {
    const fetchMock = mockFetch(
      vercelResponse({
        cost: '0.0000132',
        marketCost: '0.0000132',
        routing: { finalProvider: 'vertex' },
      })
    );

    await expect(classifyInRegion('vck-test', input, target, policy)).resolves.toMatchObject({
      cost: 0.0000132,
      inferenceProvider: 'vertex',
      classification: { taskType: 'debugging', subtaskType: 'bug_fixing' },
    });

    const [{ url, body }] = sentRequests(fetchMock);
    expect(url).toBe(VERCEL_SYSTEM_ONE_URL);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer vck-test' });
    expect(body).toEqual({
      ...JSON.parse(JSON.stringify(buildClassifierRequest(input, 'lab/decider'))),
      providerOptions: { gateway: { ...pinned, ...dataHandling } },
    });
  });

  it.each([
    ['an unserved region', async () => new Response(null, { status: 400 }), 1, 'http_400'],
    ['a rejected key', async () => new Response(null, { status: 401 }), 1, 'http_401'],
    ['an outage', async () => new Response(null, { status: 503 }), 2, 'http_503'],
    ['a timeout', () => Promise.reject(new Error('timed out')), 2, 'transport'],
  ])('never leaves the pinned route after %s', async (_name, respond, attempts, failureStage) => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => respond());
    vi.stubGlobal('fetch', fetchMock);

    await expect(classifyInRegion('vck-test', input, target)).rejects.toMatchObject({
      failureStage,
      cost: null,
    });

    const sent = sentRequests(fetchMock);
    expect(sent).toHaveLength(attempts);
    for (const { url, body } of sent) {
      expect(url).toBe(VERCEL_SYSTEM_ONE_URL);
      expect(body.providerOptions.gateway).toEqual(pinned);
    }
  });

  it('bills the market cost when a provider key of the Vercel team served the request', async () => {
    mockFetch(vercelResponse({ cost: '0', marketCost: '0.00000891' }));
    await expect(classifyInRegion('vck-test', input, target)).resolves.toMatchObject({
      cost: 0.00000891,
    });
  });

  it.each([{ finalProvider: null }, null, 'vertex'])(
    'keeps the cost when the routing metadata is %j',
    async routing => {
      mockFetch(vercelResponse({ marketCost: '0.00001', routing }));
      await expect(classifyInRegion('vck-test', input, target)).resolves.toMatchObject({
        cost: 0.00001,
        inferenceProvider: undefined,
      });
    }
  );

  it('uses the market cost when the other cost is malformed', async () => {
    mockFetch(vercelResponse({ cost: 'n/a', marketCost: '0.00001' }));
    await expect(classifyInRegion('vck-test', input, target)).resolves.toMatchObject({
      cost: 0.00001,
    });
  });

  it.each([
    {},
    { marketCost: '1e999' },
    { cost: '0' },
    { cost: '' },
    { marketCost: 'NaN' },
    { cost: 0.1 },
  ])('reports an unknown cost instead of zero for %j', async gateway => {
    mockFetch(vercelResponse(gateway));
    await expect(classifyInRegion('vck-test', input, target)).rejects.toMatchObject({
      failureStage: 'invalid_response',
      cost: null,
    });
  });

  it('keeps the billed cost of an answer it cannot use', async () => {
    mockFetch(
      Response.json({
        answers: {},
        provider_metadata: {
          gateway: { marketCost: '0.00002', routing: { finalProvider: 'vertex' } },
        },
      })
    );
    await expect(classifyInRegion('vck-test', input, target)).rejects.toMatchObject({
      failureStage: 'invalid_response',
      cost: 0.00002,
      inferenceProvider: 'vertex',
    });
  });
});

describe('request serialization', () => {
  it('serializes standard classifier request bodies byte-equivalently', async () => {
    const model = 'typesafe/jev-1.13';
    const provider = { data_collection: 'deny' as const, only: ['typesafe'] };
    const openRouterFetch = mockFetch(
      Response.json({
        answers: answers({ 'implementation/feature_development': 1 }),
        usage: { cost: 0.000265 },
      })
    );
    await classifyWithSystemOne(client, input, model, provider);
    expect(openRouterFetch.mock.calls[0][1].body).toBe(
      JSON.stringify(buildClassifierRequest(input, model, provider))
    );

    const target = { model: 'lab/decider', only: ['vertex'], region: 'eu' as const };
    const policy = { data_collection: 'deny' as const, zdr: true };
    const regionFetch = mockFetch(
      Response.json({
        model: 'lab/decider',
        answers: answers({ 'debugging/bug_fixing': 1 }),
        usage: { input_tokens: 10, output_tokens: 0 },
        provider_metadata: {
          gateway: { marketCost: '0.00001', routing: { finalProvider: 'vertex' } },
        },
      })
    );
    await classifyInRegion('vck-test', input, target, policy);
    expect(regionFetch.mock.calls[0][1].body).toBe(
      JSON.stringify({
        ...buildClassifierRequest(input, 'lab/decider'),
        providerOptions: {
          gateway: {
            only: ['vertex'],
            inferenceRegion: { scope: 'zone', geoRegion: 'eu' },
            zeroDataRetention: true,
            disallowPromptTraining: true,
          },
        },
      })
    );
  });

  it('does not reserialize the static questions taxonomy for standard requests', async () => {
    const fetchMock = mockFetch(
      Response.json({
        answers: answers({ 'debugging/bug_fixing': 1 }),
        usage: { cost: 0.000265 },
      })
    );
    const taxonomy = buildClassifierRequest(input, 'typesafe/jev-1.13').questions;
    const taxonomyJson = JSON.stringify(taxonomy);
    const serializeSpy = vi.spyOn(JSON, 'stringify');

    await classifyWithSystemOne(client, input, 'typesafe/jev-1.13');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const taxonomySerializations = serializeSpy.mock.calls.filter(([value]) => {
      if (typeof value !== 'object' || value === null) return false;
      return value === taxonomy || (value as { questions?: unknown }).questions === taxonomy;
    });
    expect(taxonomySerializations).toHaveLength(0);
    const serializedChars = serializeSpy.mock.results.reduce(
      (sum, result) => sum + (result.type === 'return' ? String(result.value).length : 0),
      0
    );
    expect(serializedChars).toBeLessThan(taxonomyJson.length);
  });

  it('keeps JSON.stringify for requests with custom questions', async () => {
    const fetchMock = mockFetch(Response.json({}));
    const request = { model: 'typesafe/jev-1.13', questions: { custom: true } };

    await requestSystemOne(client, request, 'typesafe/jev-1.13');

    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify(request));
  });

  it('reuses one serialized body across retried attempts', async () => {
    const serializeSpy = vi.spyOn(JSON, 'stringify');
    const bodies: string[] = [];
    const serializeCallsAtAttempt: number[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(typeof init.body === 'string' ? init.body : '');
      serializeCallsAtAttempt.push(serializeSpy.mock.calls.length);
      return bodies.length === 1
        ? new Response('busy', { status: 429 })
        : Response.json({
            answers: answers({ 'debugging/bug_fixing': 1 }),
            usage: { cost: 0.0003 },
          });
    });
    vi.stubGlobal('fetch', fetchMock);

    await classifyWithSystemOne(client, input, 'typesafe/jev-1.13');

    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(serializeCallsAtAttempt[1]).toBe(serializeCallsAtAttempt[0]);
  });
});

describe('buildClassifierRequest', () => {
  it('does not split surrogate pairs at any classifier prompt-prefix boundary', () => {
    const state = buildClassifierRequest(
      {
        ...input,
        systemPromptPrefix: `${'s'.repeat(199)}😀suffix`,
        userPromptPrefix: `${'u'.repeat(799)}😀suffix`,
        latestUserPromptPrefix: `${'l'.repeat(799)}😀suffix`,
      },
      'm'
    ).state;
    expect(state.systemPromptPrefix).toBe('s'.repeat(199));
    expect(state.initialUserPromptPrefix).toBe('u'.repeat(799));
    expect(state.latestUserPromptPrefix).toBe('l'.repeat(799));
  });

  it('retains complete surrogate pairs and unchanged shorter prefixes', () => {
    const state = buildClassifierRequest(
      {
        ...input,
        systemPromptPrefix: `${'s'.repeat(198)}😀suffix`,
        userPromptPrefix: `${'u'.repeat(798)}😀suffix`,
        latestUserPromptPrefix: 'short 😀 prompt',
      },
      'm'
    ).state;
    expect(state.systemPromptPrefix).toBe(`${'s'.repeat(198)}😀`);
    expect(state.initialUserPromptPrefix).toBe(`${'u'.repeat(798)}😀`);
    expect(state.latestUserPromptPrefix).toBe('short 😀 prompt');
  });

  it('sends the latest user turn only when it differs from the first turn', () => {
    expect(buildClassifierRequest(input, 'm').state.latestUserPromptPrefix).toBe(
      'Actually, first fix the failing login test.'
    );
    expect(
      buildClassifierRequest({ ...input, latestUserPromptPrefix: input.userPromptPrefix }, 'm')
        .state.latestUserPromptPrefix
    ).toBeNull();
  });
});

describe('OpenRouter attribution', () => {
  it('uses the canonical Kilo Code attribution headers', () => {
    expect(OPENROUTER_HTTP_REFERER).toBe('https://kilocode.ai');
    expect(OPENROUTER_APP_TITLE).toBe('Kilo Code');
    expect(OPENROUTER_ATTRIBUTION_HEADERS).toEqual({
      'HTTP-Referer': 'https://kilocode.ai',
      'X-Title': 'Kilo Code',
    });
  });

  it('returns a fresh mutable attribution header copy per client', () => {
    const first = createSystemOneClient('example-client-one');
    const second = createSystemOneClient('example-client-two');
    first.attributionHeaders['X-Title'] = 'mutated';
    expect(second.attributionHeaders).toEqual(OPENROUTER_ATTRIBUTION_HEADERS);
    expect(OPENROUTER_ATTRIBUTION_HEADERS['X-Title']).toBe('Kilo Code');
  });

  it('rejects an empty API key', () => {
    expect(() => createSystemOneClient('')).toThrow('OPENROUTER_API_KEY is not configured');
  });
});
