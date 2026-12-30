import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockedWarnExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  AUTO_ROUTING_WORKER_URL: '',
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: (...args: unknown[]) => mockedWarnExceptInTest(...args),
}));

import {
  fetchAutoRoutingPreview,
  fetchCustomRouterDecision,
  fetchEfficientAutoDecision,
} from './auto-routing-decision';
import type { EfficientDecisionParams } from './auto-routing-decision';
import { installAutoRoutingSender, type AutoRoutingSender } from './auto-routing-sender';
import {
  detectRequiredInputModalities,
  estimateRoutingTokens,
  normalizeClassifierInput,
  type ClassifierPolicy,
  type CustomRouterDefinition,
} from '@kilocode/auto-routing-contracts';
import { parseTraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';

const originalFetch = globalThis.fetch;
const mockedFetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;

function makeParams(): EfficientDecisionParams {
  return {
    apiKind: 'chat_completions',
    body: {
      model: 'kilo-auto/efficient',
      stream: true,
      messages: [
        { role: 'system', content: 'You are Kilo Code.' },
        { role: 'user', content: 'Fix the parser bug.' },
      ],
    },
    requestedModel: 'kilo-auto/efficient',
    providerHints: { provider: null, providerOptions: null },
    bodyBytes: 512,
    userId: 'user-1',
    organizationId: 'org-1',
    sessionId: 'task-123',
    machineId: 'machine-1',
    clientRequestId: 'req-1',
    mode: 'code',
    userAgent: 'Kilo-Code/1.2.3',
    feature: null,
    parentSessionId: null,
  };
}

const options = {
  workerUrl: 'https://auto-routing.example.com',
};

/** The decide routes admit only an STS token, so a test installs this sender when it needs one. */
const stsSender: AutoRoutingSender = async () => ({
  kind: 'sts',
  authorization: 'Bearer decide-test-sts',
});

const validDecision = {
  model: 'anthropic/claude-haiku-4',
  taskType: 'implementation' as const,
  subtaskType: 'feature_development' as const,
  source: 'benchmark' as const,
  tableVersion: 'v1',
  sticky: false,
};

const validResponse = {
  cost: 0.001,
  decision: validDecision,
  classifierResult: null,
};

const previewResponse = {
  model: validDecision.model,
  predictedVariant: null,
  taskType: validDecision.taskType,
  subtaskType: validDecision.subtaskType,
  classifierAttributes: {
    contextComplexity: 'medium',
    reasoningComplexity: 'high',
    riskLevel: 'low',
    executionMode: 'code_change',
    requiresTools: true,
  },
};

describe('fetchAutoRoutingPreview', () => {
  const originalSender = globalThis.__kilocodeAutoRoutingSender;
  const sender = jest.fn<AutoRoutingSender>();

  beforeEach(() => {
    jest.clearAllMocks();
    globalThis.fetch = mockedFetch;
    sender.mockResolvedValue({ kind: 'sts', authorization: 'Bearer preview-test-sts' });
    installAutoRoutingSender(sender);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.__kilocodeAutoRoutingSender = originalSender;
  });

  const draft = () => {
    const input = normalizeClassifierInput('chat_completions', makeParams().body);
    if (!input) throw new Error('Expected normalized draft fixture');
    return { input, userId: 'user-1', organizationId: null, router: 'efficient' as const };
  };

  it('never calls the live decide route when the worker is too old to preview', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(fetchAutoRoutingPreview(draft(), options)).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledWith('Auto routing preview worker unavailable', {
        status: 404,
      });
    } finally {
      warnSpy.mockRestore();
    }
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledWith(
      new URL('https://auto-routing.example.com/preview'),
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer preview-test-sts' }),
        redirect: 'error',
      })
    );
    expect(sender).toHaveBeenCalledWith(
      'decide',
      expect.objectContaining({ url: new URL(options.workerUrl) })
    );
  });

  it('tells a classifier refusal from an unavailable worker', async () => {
    mockedFetch.mockResolvedValueOnce(
      Response.json({ error: 'classifier_not_allowed' }, { status: 403 })
    );
    await expect(fetchAutoRoutingPreview(draft(), options)).resolves.toBe('classifier_not_allowed');
  });

  it('logs cfRay and contentType when preview returns a non-OK response', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockedFetch.mockResolvedValueOnce(
      new Response('<html>Blocked</html>', {
        status: 403,
        headers: {
          'content-type': 'text/html; charset=UTF-8',
          'cf-ray': 'a6df405acafe3267-BEG',
        },
      })
    );

    try {
      await expect(fetchAutoRoutingPreview(draft(), options)).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledWith('Auto routing preview worker unavailable', {
        status: 403,
        cfRay: 'a6df405acafe3267-BEG',
        contentType: 'text/html',
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('leaves the worker uncalled when the sender has no credential', async () => {
    sender.mockResolvedValueOnce({ kind: 'unavailable', reason: 'misconfigured' });
    await expect(fetchAutoRoutingPreview(draft(), options)).resolves.toBeNull();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('keeps a prediction when the worker response omits comparison metadata', async () => {
    const prediction = {
      model: validDecision.model,
      predictedVariant: null,
      taskType: validDecision.taskType,
      subtaskType: validDecision.subtaskType,
      classifierAttributes: {
        contextComplexity: 'medium',
        reasoningComplexity: 'high',
        riskLevel: 'low',
        executionMode: 'code_change',
        requiresTools: true,
      },
    };
    mockedFetch.mockResolvedValueOnce(Response.json(prediction));

    await expect(fetchAutoRoutingPreview(draft(), options)).resolves.toEqual(prediction);
  });

  it('forwards validated trace context headers without altering the JSON body', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'congo=t61rcWkgMzE';
    const traceContext = parseTraceContext(new Headers({ traceparent, tracestate }));
    mockedFetch.mockResolvedValueOnce(Response.json(previewResponse));

    await fetchAutoRoutingPreview(draft(), { ...options, traceContext });

    const [, init] = mockedFetch.mock.calls[0];
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer preview-test-sts');
    expect(headers['content-type']).toBe('application/json');
    expect(headers.traceparent).toBe(traceparent);
    expect(headers.tracestate).toBe(tracestate);
    expect(JSON.parse(init?.body as string)).not.toHaveProperty('traceContext');
    expect(JSON.parse(init?.body as string)).not.toHaveProperty('traceparent');
  });

  it('drops a malformed tracestate but keeps a valid traceparent', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const traceContext = parseTraceContext(
      new Headers({ traceparent, tracestate: 'x'.repeat(513) })
    );
    mockedFetch.mockResolvedValueOnce(Response.json(previewResponse));

    await fetchAutoRoutingPreview(draft(), { ...options, traceContext });

    const [, init] = mockedFetch.mock.calls[0];
    const headers = init?.headers as Record<string, string>;
    expect(headers.traceparent).toBe(traceparent);
    expect(headers.tracestate).toBeUndefined();
  });

  it('drops trace headers entirely when traceparent is malformed', async () => {
    const traceContext = parseTraceContext(
      new Headers({
        traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        tracestate: 'congo=t61rcWkgMzE',
      })
    );
    mockedFetch.mockResolvedValueOnce(Response.json(previewResponse));

    await fetchAutoRoutingPreview(draft(), { ...options, traceContext });

    const [, init] = mockedFetch.mock.calls[0];
    const headers = init?.headers as Record<string, string>;
    expect(headers.traceparent).toBeUndefined();
    expect(headers.tracestate).toBeUndefined();
  });
});

const poolDefinition: CustomRouterDefinition = {
  id: '00000000-0000-4000-8000-000000000001',
  ownerType: 'org',
  ownerId: 'org-1',
  slug: 'team',
  name: 'Team',
  baseRouter: 'efficient',
  mode: 'cost_per_accuracy',
  entries: [
    {
      kind: 'gateway',
      model: '~anthropic/latest',
      servingPin: {
        model: 'anthropic/claude-sonnet-4.6',
        pinnedAt: '2026-11-20T00:00:00.000Z',
        source: 'observed',
      },
    },
  ],
  defaultEntryKey: 'gateway:~anthropic/latest',
};

describe('fetchEfficientAutoDecision', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    globalThis.fetch = mockedFetch;
    installAutoRoutingSender(stsSender);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.__kilocodeAutoRoutingSender = undefined;
  });

  it('returns the decision on a 200 response with valid body', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    const result = await fetchEfficientAutoDecision(makeParams(), options);

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedFetch.mock.calls[0];
    expect(url).toBe('https://auto-routing.example.com/decide');
    expect(init).toMatchObject({ method: 'POST' });
    const headers = init?.headers as Headers;
    expect(headers.get('authorization')).toBe('Bearer decide-test-sts');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();
    expect(result).toMatchObject({ decision: validDecision, costUsd: 0.001 });
  });

  it('forwards validated trace context headers on the decide call', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'congo=t61rcWkgMzE';
    const traceContext = parseTraceContext(new Headers({ traceparent, tracestate }));
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(makeParams(), { ...options, traceContext });

    const [, init] = mockedFetch.mock.calls[0];
    const headers = init?.headers as Headers;
    expect(headers.get('authorization')).toBe('Bearer decide-test-sts');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBe(tracestate);
    expect(JSON.parse(init?.body as string)).not.toHaveProperty('traceContext');
  });

  describe('routing record compatibility', () => {
    const candidate = {
      model: 'anthropic/claude-haiku-4',
      variant: null,
      accuracy: 0.9,
      avgCostUsd: 0.002,
      estimatedRequestCostUsd: null,
    };
    const ranking = {
      mode: {
        configured: 'cheapest',
        source: 'user',
        effective: 'best_accuracy',
        override: 'no_candidate_meets_threshold',
      },
      freshPick: { model: 'anthropic/claude-haiku-4', variant: null },
      candidates: [candidate],
      candidateCount: 1,
    } as const;
    const unknownRanking = { mode: null, freshPick: null, candidates: null, candidateCount: null };
    const respond = (decision: unknown) =>
      mockedFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ ...validResponse, decision }), { status: 200 })
      );

    describe.each(['efficient', 'frontier'] as const)('%s switch reasons', router => {
      it.each([
        ['threshold', 'threshold', 1],
        ['cost', 'cost', 2],
        ['capability', 'capability', 3],
        ['future_reason', null, null],
      ])(
        'reads %s as %s and keeps the rest of the decision',
        async (switchReason, expected, code) => {
          const requestedModel = `kilo-auto/${router}`;
          const decision = {
            ...validDecision,
            variant: 'high',
            switchReason,
            routing: { labelSource: 'fresh', switched: true, ...ranking },
          };
          respond(decision);

          const result = await fetchEfficientAutoDecision(
            { ...makeParams(), router, requestedModel },
            options
          );

          expect(result).toMatchObject({
            decision: { ...decision, switchReason: expected },
            costUsd: validResponse.cost,
            routingUsage: {
              picked_model: decision.model,
              picked_variant: decision.variant,
              model_switched: true,
              switch_reason: code,
            },
          });
        }
      );
    });

    it('still rejects a future reason paired with conflicting serving variants', async () => {
      respond({
        ...validDecision,
        switchReason: 'future_reason',
        variant: 'high',
        reasoningEffort: 'low',
      });

      expect(await fetchEfficientAutoDecision(makeParams(), options)).toBeNull();
    });

    const classifierResult = {
      classification: {
        taskType: 'implementation',
        subtaskType: 'feature_development',
        contextComplexity: 'medium',
        reasoningComplexity: 'high',
        riskLevel: 'low',
        executionMode: 'code_change',
        requiresTools: true,
        confidence: 0.82,
      },
      normalized: {
        apiKind: 'chat_completions',
        requestedModel: 'kilo-auto/efficient',
        systemPromptPrefix: 'You are Kilo Code.',
        userPromptPrefix: 'Fix the parser bug.',
        latestUserPromptPrefix: null,
        messageCount: 2,
        hasTools: false,
        stream: true,
        providerHints: { provider: null, providerOptions: null },
      },
    };

    it.each([
      ['efficient', 'fresh', classifierResult],
      ['efficient', 'cached', classifierResult],
      ['efficient', 'sticky', null],
      ['frontier', 'fresh', classifierResult],
      ['frontier', 'cached', classifierResult],
      ['frontier', 'sticky', null],
    ] as const)('keeps a %s %s response from a new worker', async (router, labelSource, result) => {
      const decision = { ...validDecision, routing: { labelSource, switched: false, ...ranking } };
      mockedFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ cost: 0, decision, classifierResult: result }), {
          status: 200,
        })
      );
      const fetched = await fetchEfficientAutoDecision({ ...makeParams(), router }, options);
      expect(fetched).toMatchObject({ decision, costUsd: 0 });
    });

    it('accepts a decision from a worker that predates the record', async () => {
      respond(validDecision);
      const result = await fetchEfficientAutoDecision(makeParams(), options);
      expect(result).toMatchObject({ decision: validDecision, costUsd: 0.001 });
      expect(result?.decision).not.toHaveProperty('routing');
    });

    it('reads each invalid or missing field as unknown without losing the rest', async () => {
      respond({ ...validDecision, routing: { labelSource: 'guessed', futureField: 1 } });
      const invalid = await fetchEfficientAutoDecision(makeParams(), options);
      expect(invalid?.decision?.routing).toEqual({
        labelSource: null,
        switched: null,
        ...unknownRanking,
      });
      respond({ ...validDecision, routing: { labelSource: 'sticky', switched: 'yes' } });
      const partial = await fetchEfficientAutoDecision(makeParams(), options);
      expect(partial?.decision?.routing).toEqual({
        labelSource: 'sticky',
        switched: null,
        ...unknownRanking,
      });
      expect(partial?.decision?.model).toBe(validDecision.model);
    });

    it.each([
      [
        'a malformed variant',
        { model: 'anthropic/claude-haiku-4', variant: '' },
        { model: 'anthropic/claude-haiku-4', variant: null },
      ],
      ['a malformed model', { model: 7, variant: 'high' }, { model: null, variant: 'high' }],
      [
        'a missing variant',
        { model: 'anthropic/claude-haiku-4' },
        { model: 'anthropic/claude-haiku-4', variant: null },
      ],
      [
        'a valid pick',
        { model: 'anthropic/claude-haiku-4', variant: 'high' },
        { model: 'anthropic/claude-haiku-4', variant: 'high' },
      ],
      ['not an object', 'anthropic/claude-haiku-4', null],
    ])('keeps each fresh pick member on its own with %s', async (_, freshPick, expected) => {
      respond({ ...validDecision, routing: { labelSource: 'fresh', switched: false, freshPick } });
      const result = await fetchEfficientAutoDecision(makeParams(), options);
      expect(result?.decision?.routing?.freshPick).toEqual(expected);
      expect(result?.decision?.model).toBe(validDecision.model);
    });

    it('reads an invalid ranking field as unknown and keeps the rest', async () => {
      respond({
        ...validDecision,
        routing: {
          labelSource: 'fresh',
          switched: true,
          ...ranking,
          mode: { ...ranking.mode, effective: 'fastest' },
          candidates: Array.from({ length: 11 }, () => candidate),
          candidateCount: -1,
        },
      });
      const result = await fetchEfficientAutoDecision(makeParams(), options);
      expect(result?.decision?.routing).toEqual({
        labelSource: 'fresh',
        switched: true,
        mode: { ...ranking.mode, effective: null },
        freshPick: ranking.freshPick,
        candidates: null,
        candidateCount: null,
      });
    });

    it.each([
      ['a string', 'fresh'],
      ['null', null],
      ['an array', []],
    ])('keeps the decision when the record is %s', async (_, value) => {
      respond({ ...validDecision, routing: value });
      const result = await fetchEfficientAutoDecision(makeParams(), options);
      expect(result).toMatchObject({ decision: validDecision, costUsd: 0.001 });
      expect(result?.decision?.routing).toBeUndefined();
    });

    it.each([
      ['efficient', 'fresh', classifierResult, 1],
      ['efficient', 'cached', classifierResult, 2],
      ['frontier', 'fresh', classifierResult, 1],
      ['frontier', 'cached', classifierResult, 2],
    ] as const)(
      'maps a %s %s pick with its classifier attributes before the result is dropped',
      async (router, labelSource, result, source) => {
        const decision = {
          ...validDecision,
          variant: 'high',
          switchReason: 'cost',
          routing: { labelSource, switched: true },
        };
        mockedFetch.mockResolvedValueOnce(
          new Response(JSON.stringify({ cost: 0, decision, classifierResult: result }), {
            status: 200,
          })
        );

        const fetched = await fetchEfficientAutoDecision({ ...makeParams(), router }, options);

        expect(fetched?.routingUsage).toMatchObject({
          task_type: 1,
          subtask_type: 1,
          context_complexity: 2,
          reasoning_complexity: 3,
          risk_level: 1,
          execution_mode: 2,
          requires_tools: true,
          classification_source: source,
          model_switched: true,
          switch_reason: 2,
          picked_model: validDecision.model,
          picked_variant: 'high',
          routing_table_version: 'v1',
        });
        expect(fetched?.routingUsage).not.toHaveProperty('routing_outcome');
        expect(fetched?.routingUsage).not.toHaveProperty('parent_session_id');
        // Reporting fields only: neither the prompt nor the normalized input is carried.
        const serialized = JSON.stringify(fetched?.routingUsage);
        expect(serialized).not.toContain('Fix the parser bug.');
        expect(serialized).not.toContain('You are Kilo Code.');
      }
    );

    it('leaves the classifier attributes unknown on a sticky pick', async () => {
      const decision = { ...validDecision, routing: { labelSource: 'sticky', switched: false } };
      mockedFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ cost: 0, decision, classifierResult: null }), {
          status: 200,
        })
      );

      const fetched = await fetchEfficientAutoDecision(makeParams(), options);

      expect(fetched?.routingUsage).toMatchObject({
        task_type: 1,
        subtask_type: 1,
        context_complexity: null,
        reasoning_complexity: null,
        risk_level: null,
        execution_mode: null,
        requires_tools: null,
        classification_source: 3,
        model_switched: false,
        switch_reason: null,
        picked_model: validDecision.model,
      });
    });

    it('maps a response from a worker that predates the record with an unknown source', async () => {
      respond(validDecision);

      const fetched = await fetchEfficientAutoDecision(makeParams(), options);

      expect(fetched?.routingUsage).toMatchObject({
        task_type: 1,
        classification_source: null,
        model_switched: null,
        picked_model: validDecision.model,
        routing_table_version: 'v1',
      });
    });

    it('maps a null decision to unknown routing fields', async () => {
      mockedFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ cost: 0, decision: null, classifierResult: null }), {
          status: 200,
        })
      );

      const fetched = await fetchEfficientAutoDecision(makeParams(), options);

      expect(fetched?.decision).toBeNull();
      expect(Object.values(fetched?.routingUsage ?? { missing: true }).every(v => v === null)).toBe(
        true
      );
    });
  });

  it('sends the product feature and parent session for classifier usage', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(
      { ...makeParams(), feature: 'cli', parentSessionId: 'ses_parent' },
      options
    );

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string)).toMatchObject({
      feature: 'cli',
      parentSessionId: 'ses_parent',
    });
  });

  it('omits an absent feature and parent session from the worker payload', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(makeParams(), options);

    const [, init] = mockedFetch.mock.calls[0];
    const body: unknown = JSON.parse(init?.body as string);
    expect(body).not.toHaveProperty('feature');
    expect(body).not.toHaveProperty('parentSessionId');
  });

  it.each([
    [{ classifierProvider: { data_collection: 'deny', zdr: true } } as const],
    [
      {
        allowedClassifiers: {
          'fixture/classifier': { model: 'fixture/classifier', only: ['fixture-host'] },
        },
      },
    ],
    [{ allowedClassifiers: {} }],
    [
      {
        allowedClassifiers: {},
        regionalClassifiers: {
          region: 'eu' as const,
          models: { 'fixture/classifier': { model: 'fixture/classifier', only: ['fixture-host'] } },
        },
      },
    ],
    [{ classifierProvider: {} }, {}],
  ])('sends the classifier policy %j', async (policy: ClassifierPolicy, expected = policy) => {
    mockedFetch.mockImplementation(async () => Response.json(validResponse));
    const params = { ...makeParams(), ...policy };

    await fetchEfficientAutoDecision(params, options);
    await fetchCustomRouterDecision(
      { ...params, customRouter: { scope: 'user', slug: 'mine' } },
      options
    );

    const sent = mockedFetch.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(
      sent.map(({ classifierProvider, allowedClassifiers, regionalClassifiers }) => ({
        classifierProvider,
        allowedClassifiers,
        regionalClassifiers,
      }))
    ).toEqual([expected, expected]);
  });

  it('keeps the omitted router on the efficient default payload', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(makeParams(), options);

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string)).not.toHaveProperty('router');
  });

  it('never carries a pool definition without a custom router reference', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(
      { ...makeParams(), customRouterDefinition: poolDefinition },
      options
    );

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string)).not.toHaveProperty('customRouterDefinition');
  });

  it('sends frontier independently with privacy hints and denied models', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(
      {
        ...makeParams(),
        router: 'frontier',
        requestedModel: 'kilo-auto/frontier',
        providerHints: { provider: { data_collection: 'deny' }, providerOptions: null },
        deniedModelIds: ['openai/gpt-4o'],
      },
      options
    );

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string)).toMatchObject({
      router: 'frontier',
      input: {
        requestedModel: 'kilo-auto/frontier',
        providerHints: { provider: { data_collection: 'deny' }, providerOptions: null },
      },
      routingPolicy: { deniedModelIds: ['openai/gpt-4o'] },
    });
  });

  it('returns a null frontier decision when its table is missing', async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ cost: 0, decision: null, classifierResult: null }), {
        status: 200,
      })
    );

    expect(
      await fetchEfficientAutoDecision(
        { ...makeParams(), router: 'frontier', requestedModel: 'kilo-auto/frontier' },
        options
      )
    ).toMatchObject({ decision: null, costUsd: 0 });
  });

  it('preserves zero classifier cost for worker-owned billing', async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ...validResponse,
          cost: 0,
        }),
        { status: 200 }
      )
    );
    expect(await fetchEfficientAutoDecision(makeParams(), options)).toMatchObject({
      decision: validDecision,
      costUsd: 0,
    });
  });

  it('includes denied model ids in the worker payload', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(
      { ...makeParams(), deniedModelIds: ['openai/gpt-4o'] },
      options
    );

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string)).toMatchObject({
      routingPolicy: { deniedModelIds: ['openai/gpt-4o'] },
    });
  });

  it('includes the organization id in the worker payload when present', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(makeParams(), options);

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string)).toMatchObject({
      userId: 'user-1',
      organizationId: 'org-1',
    });
  });

  it('returns null and logs status, cfRay, and normalized contentType on a non-OK response', async () => {
    const onError = jest.fn();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockedFetch.mockResolvedValueOnce(
      new Response('<html>Blocked</html>', {
        status: 403,
        headers: {
          'content-type': 'text/html; charset=UTF-8',
          'cf-ray': 'a6df405acafe3267-BEG',
        },
      })
    );

    try {
      const result = await fetchEfficientAutoDecision(makeParams(), { ...options, onError });

      expect(result).toBeNull();
      expect(onError).toHaveBeenCalledWith('Efficient auto decision request failed', {
        error: 'status 403',
        cfRay: 'a6df405acafe3267-BEG',
        contentType: 'text/html',
      });
      const eventLine = logSpy.mock.calls
        .map(args => String(args[0]))
        .find(line => line.includes('"auto_routing_decide_client"'));
      expect(eventLine).toBeDefined();
      expect(JSON.parse(eventLine!)).toMatchObject({
        event: 'auto_routing_decide_client',
        outcome: 'http_error',
        status: 403,
        cfRay: 'a6df405acafe3267-BEG',
        contentType: 'text/html',
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('omits cfRay and contentType when absent on a non-OK response', async () => {
    const onError = jest.fn();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockedFetch.mockResolvedValueOnce(new Response(null, { status: 500 }));

    try {
      const result = await fetchEfficientAutoDecision(makeParams(), { ...options, onError });

      expect(result).toBeNull();
      expect(onError).toHaveBeenCalledWith('Efficient auto decision request failed', {
        error: 'status 500',
      });
      const eventLine = logSpy.mock.calls
        .map(args => String(args[0]))
        .find(line => line.includes('"auto_routing_decide_client"'));
      expect(eventLine).toBeDefined();
      const parsed = JSON.parse(eventLine!);
      expect(parsed).toMatchObject({
        event: 'auto_routing_decide_client',
        outcome: 'http_error',
        status: 500,
      });
      expect(parsed).not.toHaveProperty('cfRay');
      expect(parsed).not.toHaveProperty('contentType');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('returns null and calls onError when fetch rejects (timeout/abort)', async () => {
    const onError = jest.fn();
    mockedFetch.mockRejectedValueOnce(new Error('The operation was aborted'));

    const result = await fetchEfficientAutoDecision(makeParams(), { ...options, onError });

    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledWith('Efficient auto decision request failed', {
      error: 'The operation was aborted',
    });
  });

  it('returns null and calls onError on a schema-invalid response body', async () => {
    const onError = jest.fn();
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ unexpected: 'shape' }), { status: 200 })
    );

    const result = await fetchEfficientAutoDecision(makeParams(), { ...options, onError });

    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledWith('Efficient auto decision response invalid', {
      error: 'invalid_response',
    });
  });

  it('returns null when normalization fails (unclassifiable body)', async () => {
    const result = await fetchEfficientAutoDecision(
      { ...makeParams(), body: { stream: true } },
      options
    );

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('returns null when workerUrl is not configured', async () => {
    const result = await fetchEfficientAutoDecision(makeParams(), {
      ...options,
      workerUrl: '',
    });

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('requires an https or loopback worker endpoint', async () => {
    const result = await fetchEfficientAutoDecision(makeParams(), {
      ...options,
      workerUrl: 'http://worker.example.com',
    });

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('sends over loopback http', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(makeParams(), {
      ...options,
      workerUrl: 'http://127.0.0.1:8799',
    });

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [url] = mockedFetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8799/decide');
  });

  it('returns null without calling the worker when the sender has no credential', async () => {
    installAutoRoutingSender(async () => ({ kind: 'unavailable', reason: 'misconfigured' }));
    const result = await fetchEfficientAutoDecision(makeParams(), options);

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('returns decision: null with costUsd when the worker returns a null decision', async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ cost: 0.001, decision: null, classifierResult: null }), {
        status: 200,
      })
    );

    const result = await fetchEfficientAutoDecision(makeParams(), options);

    expect(result).toMatchObject({ decision: null, costUsd: 0.001 });
  });

  it('forwards requiredInputModalities=["image"] into constraints for an image-bearing body', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    const imageBody = {
      model: 'kilo-auto/efficient',
      stream: true,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this picture?' },
            {
              type: 'image_url',
              image_url: { url: 'https://example.com/cat.png' },
            },
          ],
        },
      ],
    };

    await fetchEfficientAutoDecision({ ...makeParams(), body: imageBody }, options);

    const [, init] = mockedFetch.mock.calls[0];
    const body = JSON.parse(init?.body as string);
    expect(body.constraints?.requiredInputModalities).toEqual(['image']);
    expect(detectRequiredInputModalities(imageBody)).toEqual(['image']);
  });

  it('omits requiredInputModalities from constraints (and the whole constraints key when no other field is present) for a text-only body', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    await fetchEfficientAutoDecision(makeParams(), options);

    const [, init] = mockedFetch.mock.calls[0];
    const body = JSON.parse(init?.body as string);
    // The default `makeParams()` body is short text that may or may not
    // produce a positive token estimate. We only assert the modality
    // contract here: the key must never be `[]` (i.e. empty), and when
    // there's no prompt-token estimate either the whole `constraints`
    // key must be absent.
    if ('constraints' in body) {
      expect(body.constraints.requiredInputModalities).toBeUndefined();
    } else {
      expect(body.constraints).toBeUndefined();
    }
  });

  it('forwards the promptTokensEstimate returned by estimateRoutingTokens unchanged', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify(validResponse), { status: 200 }));

    const longText =
      'Please summarize this long document. ' +
      'The quick brown fox jumps over the lazy dog. '.repeat(200);
    const body = {
      model: 'kilo-auto/efficient',
      stream: true,
      messages: [
        { role: 'system', content: 'You are Kilo Code.' },
        { role: 'user', content: longText },
      ],
    };

    await fetchEfficientAutoDecision({ ...makeParams(), body }, options);

    const [, init] = mockedFetch.mock.calls[0];
    const sent = JSON.parse(init?.body as string);
    const expected = estimateRoutingTokens(body);
    expect(expected).toBeGreaterThan(0);
    expect(sent.constraints?.promptTokensEstimate).toBe(expected);
  });
});

describe('fetchCustomRouterDecision', () => {
  const customParams = () => ({
    ...makeParams(),
    router: 'efficient' as const,
    customRouter: { scope: 'org' as const, slug: 'team' },
    requestedModel: 'kilo-auto/custom/org/team',
    deniedModelIds: ['openai/gpt-4o'],
  });
  const customDecision = {
    ...validDecision,
    entry: { kind: 'gateway' as const, model: validDecision.model },
    stale: false,
    fallback: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    globalThis.fetch = mockedFetch;
    installAutoRoutingSender(stsSender);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.__kilocodeAutoRoutingSender = undefined;
  });

  function errorResponse(code: string, status: number) {
    return Response.json({ error: { code, message: `${code} message` } }, { status });
  }

  it('sends the router reference without client entries and returns the decision', async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...validResponse, cost: 0, decision: customDecision }), {
        status: 200,
      })
    );

    const result = await fetchCustomRouterDecision(customParams(), options);

    const [, init] = mockedFetch.mock.calls[0];
    const sent = JSON.parse(init?.body as string);
    expect(sent).toMatchObject({
      router: 'efficient',
      customRouter: { scope: 'org', slug: 'team' },
      input: { requestedModel: 'kilo-auto/custom/org/team' },
      routingPolicy: { deniedModelIds: ['openai/gpt-4o'] },
      userId: 'user-1',
      organizationId: 'org-1',
    });
    expect(sent).not.toHaveProperty('clientEntries');
    expect(sent).not.toHaveProperty('customRouterDefinition');
    expect(result).toEqual({ kind: 'ok', decision: customDecision, costUsd: 0 });
  });

  it('forwards the trusted pool definition the gateway derived its policy from', async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...validResponse, cost: 0, decision: customDecision }), {
        status: 200,
      })
    );

    await fetchCustomRouterDecision(
      { ...customParams(), customRouterDefinition: poolDefinition },
      options
    );

    const [, init] = mockedFetch.mock.calls[0];
    const sent = JSON.parse(init?.body as string);
    expect(sent.customRouterDefinition).toEqual(poolDefinition);
  });

  it('never takes the pool definition from the request body', async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...validResponse, cost: 0, decision: customDecision }), {
        status: 200,
      })
    );

    const params = customParams();
    await fetchCustomRouterDecision(
      {
        ...params,
        body: {
          ...(params.body as Record<string, unknown>),
          customRouterDefinition: { ...poolDefinition, slug: 'forged' },
        },
      },
      options
    );

    const [, init] = mockedFetch.mock.calls[0];
    const sent = JSON.parse(init?.body as string);
    expect(sent).not.toHaveProperty('customRouterDefinition');
  });

  it.each([
    ['router_not_found', 404],
    ['custom_router_unavailable', 422],
  ])('passes the worker %s rejection through', async (code, status) => {
    mockedFetch.mockResolvedValueOnce(errorResponse(code, status));

    expect(await fetchCustomRouterDecision(customParams(), options)).toEqual({
      kind: 'rejected',
      code,
      message: `${code} message`,
    });
  });

  it.each([
    ['internal_error', 500],
    ['unauthorized', 401],
    ['forbidden', 403],
    ['quota_exceeded', 429],
    ['invalid_request', 400],
  ])(
    'reports the worker %s error as unavailable instead of passing it to the caller',
    async (code, status) => {
      const onError = jest.fn();
      mockedFetch.mockResolvedValueOnce(errorResponse(code, status));

      expect(await fetchCustomRouterDecision(customParams(), { ...options, onError })).toEqual({
        kind: 'unavailable',
      });
      expect(onError).toHaveBeenCalledWith('Efficient auto decision request failed', {
        error: `status ${status}`,
        contentType: 'application/json',
      });
    }
  );

  it('does not log an expected router rejection as a failure', async () => {
    const onError = jest.fn();
    mockedFetch.mockResolvedValueOnce(errorResponse('router_not_found', 404));

    await fetchCustomRouterDecision(customParams(), { ...options, onError });

    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-contract error body', () => new Response('Bad Gateway', { status: 502 })],
    ['an invalid success body', () => new Response(JSON.stringify({ unexpected: true }))],
  ])('reports %s as unavailable', async (_name, response) => {
    mockedFetch.mockResolvedValueOnce(response());

    expect(await fetchCustomRouterDecision(customParams(), options)).toEqual({
      kind: 'unavailable',
    });
  });

  it('reports a timeout as unavailable', async () => {
    mockedFetch.mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'));

    expect(await fetchCustomRouterDecision(customParams(), options)).toEqual({
      kind: 'unavailable',
    });
  });

  it('reports a missing worker configuration as unavailable', async () => {
    expect(await fetchCustomRouterDecision(customParams(), { ...options, workerUrl: '' })).toEqual({
      kind: 'unavailable',
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('requires an https or loopback worker endpoint', async () => {
    expect(
      await fetchCustomRouterDecision(customParams(), {
        ...options,
        workerUrl: 'http://worker.example.com',
      })
    ).toEqual({ kind: 'unavailable' });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('rejects an unclassifiable body as an invalid request', async () => {
    expect(
      await fetchCustomRouterDecision({ ...customParams(), body: { stream: true } }, options)
    ).toEqual({
      kind: 'rejected',
      code: 'invalid_request',
      message: 'Messages cannot be classified',
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('forwards validated trace context headers on the custom-router decide call', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'congo=t61rcWkgMzE';
    const traceContext = parseTraceContext(new Headers({ traceparent, tracestate }));
    mockedFetch.mockResolvedValueOnce(
      Response.json({ cost: 0, decision: customDecision, classifierResult: null })
    );

    await fetchCustomRouterDecision(customParams(), { ...options, traceContext });

    const [, init] = mockedFetch.mock.calls[0];
    const headers = init?.headers as Headers;
    expect(headers.get('authorization')).toBe('Bearer decide-test-sts');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBe(tracestate);
    expect(JSON.parse(init?.body as string)).not.toHaveProperty('traceContext');
  });
});
