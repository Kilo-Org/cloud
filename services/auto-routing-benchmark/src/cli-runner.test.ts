import { describe, expect, it, vi } from 'vitest';
import { BENCHMARK_ADMISSION_HEADERS } from '@kilocode/auto-routing-contracts';
import {
  BENCHMARK_CASE_STOP_HEADER as RUNNER_CASE_STOP_HEADER,
  BENCHMARK_CASE_STOP_REASONS as RUNNER_CASE_STOP_REASONS,
  PROBE_BODY_MAX_BYTES,
  PROBE_GATEWAY_ENDPOINTS,
  BenchmarkCaseCancelledError,
  BenchmarkCaseNotStartedError,
  CONTAINER_SCOPE_HEADER,
  DECIDER_CLI_TIMEOUT_MS,
  PAID_GENERATION_HEADER,
  cancelDeciderCase,
  caseInferenceProxyProblem,
  catalogLoadFailureDetail,
  checkPaidCaseAdmission,
  containerRunBody,
  containerScopeKey,
  debugRunCli,
  decodeContainerScopeHeader,
  decodePaidGenerationHeader,
  destroyDeciderCliContainer,
  encodeContainerScopeHeader,
  encodePaidGenerationHeader,
  fetchProbeThroughRunner,
  isCatalogLoadFailureResult,
  isExactModelUnavailableResult,
  isUnsupportedModelResult,
  recordedCaseError,
  parseContainerRunResponse,
  runDeciderCaseViaCli,
  trustedCaseStop,
  warmUpCliContainer,
} from './cli-runner';
import { DECIDER_CASES, FRONTIER_CASES, type DeciderCase } from './datasets/decider-cases';
import { materializeLongContext } from './datasets/long-context';

const benchCase = {
  id: 'case-1',
  taskType: 'implementation',
  subtaskType: 'feature_development',
  systemPrompt: 'system',
  userPrompt: 'user',
  check: { kind: 'exact', value: 'ok' },
} as const;

function createEnv(fetch: ReturnType<typeof vi.fn>) {
  const idFromName = vi.fn((name: string) => `id:${name}`);
  const get = vi.fn(() => ({ fetch }));
  return { env: { BENCH_RUNNER: { idFromName, get } } as unknown as Env, fetch };
}

async function readJsonBody(request: Request) {
  return JSON.parse(await request.clone().text()) as Record<string, unknown>;
}

const FINAL_ANSWER =
  '\n\nIMPORTANT: Your final message must contain ONLY the answer in the exact requested format - no explanations, no preamble, no extra words.';

describe('parseContainerRunResponse token usage', () => {
  it('stores uncached input beside cached reads for CLI consumers', () => {
    const result = parseContainerRunResponse(
      {
        exitCode: 0,
        durationMs: 12,
        stderrTail: '',
        stdoutLines: [
          JSON.stringify({
            type: 'step_finish',
            part: { tokens: { input: 11, cache: { read: 22 }, output: 44, reasoning: 55 } },
          }),
        ],
      },
      Date.now(),
      'candidate/model'
    );
    expect(result).toMatchObject({
      inputTokens: 11,
      cachedInputTokens: 22,
      outputTokens: 44,
      reasoningTokens: 55,
    });
  });

  it('does not resurrect a valid input total after an overflowing step', () => {
    const step = (tokens: Record<string, unknown>) =>
      JSON.stringify({ type: 'step_finish', part: { tokens } });
    const result = parseContainerRunResponse(
      {
        exitCode: 0,
        durationMs: 12,
        stderrTail: '',
        stdoutLines: [
          step({ input: Number.MAX_SAFE_INTEGER, cache: { read: 20 } }),
          step({ input: 10, cache: { read: 0 }, output: 44, reasoning: 55 }),
        ],
      },
      Date.now(),
      'candidate/model'
    );
    expect(result).toMatchObject({
      inputTokens: null,
      cachedInputTokens: 20,
      outputTokens: 44,
      reasoningTokens: 55,
    });
  });
});

describe('runDeciderCaseViaCli prompt', () => {
  async function sentPrompt(benchCase: (typeof DECIDER_CASES)[number]) {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
    );
    const { env } = createEnv(fetch);
    await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
    });
    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error('no container request');
    const body = await readJsonBody(request);
    if (typeof body.prompt !== 'string') throw new Error('prompt missing');
    return body.prompt;
  }

  it('sends an ordinary case without a snapshot', async () => {
    const ordinary = DECIDER_CASES.find(c => !c.longContext);
    if (!ordinary) throw new Error('dataset needs an ordinary case');
    expect(await sentPrompt(ordinary)).toBe(
      `${ordinary.systemPrompt}\n\n${ordinary.userPrompt}${FINAL_ANSWER}`
    );
  });

  it.each([
    ['efficient', DECIDER_CASES],
    ['frontier', FRONTIER_CASES],
  ])('sends a %s long-context case with its workspace snapshot', async (_router, cases) => {
    const longCase = cases.find(c => c.longContext);
    if (!longCase) throw new Error('dataset needs a long-context case');
    const materialized = materializeLongContext(longCase);
    const prompt = await sentPrompt(longCase);
    expect(prompt).toBe(
      `${materialized.systemPrompt}\n\n${materialized.userPrompt}${FINAL_ANSWER}`
    );
    expect(prompt).toContain('BEGIN WORKSPACE SNAPSHOT');
    expect(prompt.length).toBeGreaterThan(longCase.userPrompt.length * 10);
  });
});

describe('runDeciderCaseViaCli isolated body', () => {
  async function sentBody(benchCase: DeciderCase) {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
    );
    const { env } = createEnv(fetch);
    await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
      variant: 'high',
    });
    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error('no container request');
    return readJsonBody(request);
  }

  it('isolates a tool-required case without a session', async () => {
    const body = await sentBody({ ...benchCase, requiredToolCalls: 1 });
    expect(body.isolated).toBe(true);
    expect(body).not.toHaveProperty('seed');
  });

  it('keeps the measured body of an ordinary case', async () => {
    const body = await sentBody(benchCase);
    expect(Object.keys(body)).toEqual([
      'model',
      'prompt',
      'kiloToken',
      'kiloApiUrl',
      'orgId',
      'timeoutMs',
      'variant',
      'resultCallback',
    ]);
  });
});
describe('runDeciderCaseViaCli', () => {
  it('passes orgId through to the container run request when provided', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({
        exitCode: 0,
        durationMs: 10,
        stdoutLines: [],
        stderrTail: '',
      })
    );
    const { env } = createEnv(fetch);

    await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
      orgId: 'org-123',
    });

    const request = fetch.mock.calls[0]?.[0];
    expect(request).toBeInstanceOf(Request);
    await expect(readJsonBody(request)).resolves.toMatchObject({
      model: 'vendor/model',
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
      orgId: 'org-123',
    });
  });

  it('passes canonical variant as the container body variant field', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({
        exitCode: 0,
        durationMs: 10,
        stdoutLines: [],
        stderrTail: '',
      })
    );
    const { env } = createEnv(fetch);

    await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
      variant: 'xhigh',
    });

    const request = fetch.mock.calls[0]?.[0];
    await expect(readJsonBody(request)).resolves.toMatchObject({ variant: 'xhigh' });
  });

  it('accepts legacy reasoningEffort alias for the same body field', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({
        exitCode: 0,
        durationMs: 10,
        stdoutLines: [],
        stderrTail: '',
      })
    );
    const { env } = createEnv(fetch);

    await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
      reasoningEffort: 'high',
    });

    const request = fetch.mock.calls[0]?.[0];
    await expect(readJsonBody(request)).resolves.toMatchObject({ variant: 'high' });
  });

  it('preserves response fields through the shared /run contract', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({
        exitCode: 0,
        durationMs: 10,
        stdoutLines: [],
        stderrTail: '',
        inferenceAttempted: true,
        stop: { reason: 'infra_unavailable', status: 503 },
      })
    );
    const { env } = createEnv(fetch);

    const result = await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'https://api.example.test',
    });

    expect(result).toMatchObject({
      inferenceAttempted: true,
      stop: { reason: 'infra_unavailable', status: 503 },
    });
  });

  it('containerRunBody resolves legacy reasoningEffort when variant is absent', () => {
    expect(
      containerRunBody({
        model: 'vendor/model',
        benchCase,
        kiloToken: 'kilo-user-token',
        kiloApiUrl: 'https://example.test',
        reasoningEffort: 'high',
      }).variant
    ).toBe('high');
  });

  it('falls back to legacy reasoningEffort when the request variant is explicitly null', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({
        exitCode: 0,
        durationMs: 10,
        stdoutLines: [],
        stderrTail: '',
      })
    );
    const { env } = createEnv(fetch);

    await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'https://example.test',
      variant: null,
      reasoningEffort: 'high',
    });

    const request = fetch.mock.calls[0]?.[0];
    await expect(readJsonBody(request)).resolves.toMatchObject({ variant: 'high' });
  });

  it('surfaces structured CLI rate-limit events without changing the measured result', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        exitCode: 0,
        durationMs: 37,
        stdoutLines: [JSON.stringify({ type: 'error', error: { data: { statusCode: 429 } } })],
        stderrTail: '',
      })
    );
    const { env } = createEnv(fetch);
    const result = await runDeciderCaseViaCli(env, {
      instanceName: 'benchmark-slot:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'fake-token',
      kiloApiUrl: 'http://isolated.invalid',
    });
    expect(result).toMatchObject({
      exitCode: 0,
      text: '',
      costUsd: null,
      latencyMs: 37,
      stderrTail: '\nHTTP 429 provider throttle',
    });
  });
});

describe('CLI catalog load failures', () => {
  const diagnostic =
    'Model not found: kilo/candidate/model. Failed to load the Kilo model catalog (network). Check your connection and credentials.';
  const emptyResult = { text: '', stderrTail: diagnostic, costUsd: null, timedOut: false };

  it.each([null, 0])('recognizes an unbilled catalog failure with cost %s', costUsd => {
    expect(isCatalogLoadFailureResult({ ...emptyResult, costUsd })).toBe(true);
    expect(
      isCatalogLoadFailureResult({
        ...emptyResult,
        costUsd,
        stderrTail: `\u001b[31m${diagnostic}\u001b[0m`,
      })
    ).toBe(true);
  });

  it.each([
    'HTTP 500 {"error":{"message":"Failed to load the Kilo model catalog (network)."}}',
    'provider error: No models are currently available.',
    'HTTP 500 Failed to load the Kilo model catalog (HTTP 500).',
  ])('never classifies wrapped upstream error text as a catalog failure: %j', stderrTail => {
    expect(isCatalogLoadFailureResult({ ...emptyResult, stderrTail })).toBe(false);
    expect(catalogLoadFailureDetail({ stderrTail })).toBeNull();
  });

  it('rejects a catalog diagnostic once inference was attempted', () => {
    expect(
      isCatalogLoadFailureResult({
        ...emptyResult,
        costUsd: 0,
        stderrTail: diagnostic,
        inferenceAttempted: true,
      })
    ).toBe(false);
    expect(
      catalogLoadFailureDetail({ stderrTail: diagnostic, inferenceAttempted: true })
    ).toBeNull();
    expect(
      catalogLoadFailureDetail({
        stderrTail: 'No models are currently available.',
        inferenceAttempted: true,
      })
    ).toBeNull();
  });

  it('parses inferenceAttempted from a container response and keeps it trusted', () => {
    const result = parseContainerRunResponse(
      {
        exitCode: 0,
        durationMs: 12,
        stdoutLines: [],
        stderrTail: diagnostic,
        inferenceAttempted: true,
      },
      Date.now(),
      'candidate/model'
    );
    expect(result.inferenceAttempted).toBe(true);
    expect(isCatalogLoadFailureResult(result)).toBe(false);
    expect(catalogLoadFailureDetail(result)).toBeNull();
    expect(result.unavailableModelId).toBeUndefined();
    expect(isExactModelUnavailableResult(result, 'candidate/model')).toBe(false);
  });

  it('keeps a structured lookup identity even after inference was attempted', () => {
    const result = parseContainerRunResponse(
      {
        exitCode: 1,
        durationMs: 12,
        stdoutLines: [
          JSON.stringify({
            type: 'error',
            error: {
              name: 'ProviderModelNotFoundError',
              data: { providerID: 'kilo', modelID: 'candidate/model' },
            },
          }),
        ],
        stderrTail: 'Model not found: kilo/candidate/model',
        inferenceAttempted: true,
      },
      Date.now(),
      'candidate/model'
    );
    expect(result.unavailableModelId).toBe('kilo/candidate/model');
    expect(isExactModelUnavailableResult(result, 'candidate/model')).toBe(true);
    expect(
      isExactModelUnavailableResult({ ...result, unavailableModelId: undefined }, 'candidate/model')
    ).toBe(false);
  });

  it('treats an empty catalog as a transient catalog failure', () => {
    const empty = {
      ...emptyResult,
      stderrTail: 'Model not found: kilo/candidate/model. No models are currently available.',
    };
    expect(isCatalogLoadFailureResult(empty)).toBe(true);
    expect(isExactModelUnavailableResult(empty, 'candidate/model')).toBe(false);
  });

  it.each([
    { text: 'answer' },
    { costUsd: 0.01 },
    { timedOut: true },
    { stderrTail: 'Provider API failed (network). Check your connection and credentials.' },
    { stderrTail: '' },
  ])('preserves measurements and unrelated failures: %j', overrides => {
    expect(isCatalogLoadFailureResult({ ...emptyResult, ...overrides })).toBe(false);
  });

  it.each([undefined, 'candidate/model', 'kilo/candidate/model'])(
    'rejects catalog failure as exact unavailability with stored identity %s',
    unavailableModelId => {
      expect(
        isExactModelUnavailableResult({ ...emptyResult, unavailableModelId }, 'candidate/model')
      ).toBe(false);
    }
  );

  it.each([
    { stdoutLines: [] },
    {
      stdoutLines: [
        JSON.stringify({
          type: 'error',
          error: {
            name: 'ProviderModelNotFoundError',
            data: { providerID: 'kilo', modelID: 'candidate/model' },
          },
        }),
      ],
    },
  ])('does not retain an unavailable identity from a catalog failure: %j', ({ stdoutLines }) => {
    const result = parseContainerRunResponse(
      { exitCode: 0, durationMs: 12, stdoutLines, stderrTail: diagnostic },
      Date.now(),
      'candidate/model'
    );
    expect(isCatalogLoadFailureResult(result)).toBe(true);
    expect(isExactModelUnavailableResult(result, 'candidate/model')).toBe(false);
    expect(result.unavailableModelId).toBeUndefined();
  });
});

describe('catalog load failure detail', () => {
  const prefix = 'Model not found: kilo/candidate/model. Failed to load the Kilo model catalog';

  it.each([
    [`${prefix} (HTTP 404).`, 'http_404'],
    [`${prefix} (HTTP 503).`, 'http_503'],
    [`${prefix} (network).`, 'network'],
    [`${prefix} (schema).`, 'schema'],
    [`${prefix} (unauthorized).`, 'unauthorized'],
    ['No models are currently available.', 'empty'],
    [`\u001b[31m${prefix} (HTTP 404).\u001b[0m`, 'http_404'],
  ])('classifies %j as %s', (stderrTail, expected) => {
    expect(catalogLoadFailureDetail({ stderrTail })).toBe(expected);
  });

  it('returns null for unrelated stderr instead of echoing its text', () => {
    const stderrTail = 'Provider API failed (network). Check your connection and credentials.';
    expect(catalogLoadFailureDetail({ stderrTail })).toBeNull();
    expect(catalogLoadFailureDetail({ stderrTail: '' })).toBeNull();
  });
});

describe('case-inference proxy catalog validation', () => {
  const proxy = {
    url: 'https://worker.test/case-inference',
    authorization: 'Bearer capability-token',
    invocation: 'invocation',
    catalog: {
      url: 'https://catalog.test',
      authorization: 'Bearer catalog-token',
      organizationId: 'benchmark-org',
      organizationAuthorization: 'Bearer organization-token',
    },
  };

  it('accepts a complete organization catalog pair', () => {
    expect(caseInferenceProxyProblem(proxy)).toBeNull();
  });

  it('keeps the catalog transport valid without an organization pair', () => {
    expect(
      caseInferenceProxyProblem({
        ...proxy,
        catalog: { url: proxy.catalog.url, authorization: proxy.catalog.authorization },
      })
    ).toBeNull();
  });

  it.each([
    { organizationId: undefined },
    { organizationAuthorization: undefined },
    { organizationId: '' },
    { organizationId: '.' },
    { organizationId: '..' },
    { organizationId: 'org/other' },
    { organizationId: 'org other' },
    { organizationId: 'org%2Fother' },
    { organizationId: 'org?other' },
    { organizationAuthorization: 'organization-token' },
    { organizationAuthorization: 'Bearer ' },
  ])('rejects an incomplete or unsafe organization catalog pair: %j', overrides => {
    expect(
      caseInferenceProxyProblem({
        ...proxy,
        catalog: { ...proxy.catalog, ...overrides },
      })
    ).toBe('catalog organization transport must be a safe organization id with a bearer token');
  });
});

describe('gateway model resolution failures', () => {
  const emptyResult = { text: '', stderrTail: '', costUsd: null, timedOut: false };
  const diagnostic = '\u001b[91m\u001b[1mError: \u001b[0mUnsupported model mimo-v2.5\n';

  it.each([null, 0])('recognizes an unbilled rejection with cost %s', costUsd => {
    expect(
      isUnsupportedModelResult(
        { ...emptyResult, costUsd, stderrTail: diagnostic },
        'xiaomi/mimo-v2.5'
      )
    ).toBe(true);
  });

  it('accepts the kilo-prefixed identifier', () => {
    expect(
      isUnsupportedModelResult(
        { ...emptyResult, stderrTail: 'Error: Unsupported model kilo/xiaomi/mimo-v2.5' },
        'xiaomi/mimo-v2.5'
      )
    ).toBe(true);
  });

  it('tolerates trailing punctuation and a suffix after the model name', () => {
    expect(
      isUnsupportedModelResult(
        {
          ...emptyResult,
          stderrTail: 'Error: Unsupported model mimo-v2.5. Pick another model to continue.',
        },
        'xiaomi/mimo-v2.5'
      )
    ).toBe(true);
    expect(
      isUnsupportedModelResult(
        { ...emptyResult, stderrTail: 'Unsupported model mimo-v2.5,' },
        'xiaomi/mimo-v2.5'
      )
    ).toBe(true);
  });

  it.each([
    { text: 'answer', stderrTail: diagnostic },
    { costUsd: 0.01, stderrTail: diagnostic },
    { timedOut: true, stderrTail: diagnostic },
    { inferenceAttempted: true, stderrTail: diagnostic },
    { stderrTail: 'Error: Unsupported model other/model' },
    { stderrTail: 'Error: Unsupported model mimo-v2.5-extra' },
    { stderrTail: 'Error: Model not found: kilo/xiaomi/mimo-v2.5.' },
  ])('does not treat other outcomes as a resolution failure: %j', overrides => {
    expect(isUnsupportedModelResult({ ...emptyResult, ...overrides }, 'xiaomi/mimo-v2.5')).toBe(
      false
    );
  });
});

describe('stored case errors', () => {
  const failed = { text: '', costUsd: 0, timedOut: false };
  const model = 'candidate/model';
  const lookupText = `\u001b[31mError:\u001b[0m\nModel not found: kilo/${model}.`;

  it('never stores post-inference provider text that reads as an unavailable model', () => {
    const stored = recordedCaseError(
      { ...failed, stderrTail: lookupText, inferenceAttempted: true },
      model
    );
    expect(stored).toContain(`Model not found: kilo/${model}`);
    // The unavailable-model repair classifies the stored text without the inference evidence.
    expect(isExactModelUnavailableResult({ ...failed, stderrTail: stored }, model)).toBe(false);
  });

  it('keeps every other error verbatim up to the stored length', () => {
    expect(recordedCaseError({ ...failed, stderrTail: lookupText }, model)).toBe(lookupText);
    const long = `HTTP 400 ${'x'.repeat(600)}`;
    expect(
      recordedCaseError({ ...failed, stderrTail: long, inferenceAttempted: true }, model)
    ).toBe(long.slice(0, 500));
  });
});

describe('exact CLI model unavailability', () => {
  const emptyResult = { text: '', stderrTail: '', costUsd: null, timedOut: false };

  it.each([
    { providerID: 'kilo', modelID: 'candidate/model', expected: true },
    { providerID: 'candidate', modelID: 'model', expected: true },
    { providerID: 'kilo', modelID: 'another/model', expected: false },
    { providerID: 'another', modelID: 'candidate/model', expected: false },
  ])(
    'matches structured lookup errors to the exact requested model: %j',
    ({ expected, ...data }) => {
      const result = parseContainerRunResponse(
        {
          exitCode: 0,
          durationMs: 12,
          stdoutLines: [
            JSON.stringify({ type: 'error', error: { name: 'ProviderModelNotFoundError', data } }),
          ],
          stderrTail: '',
        },
        Date.now(),
        'candidate/model'
      );
      expect(isExactModelUnavailableResult(result, 'candidate/model')).toBe(expected);
      expect(isExactModelUnavailableResult(result, 'different/model')).toBe(false);
    }
  );

  it('matches ANSI-colored diagnostics without confusing a different model or assistant output', () => {
    for (const diagnostic of [
      'Error: Model not found: kilo/candidate/model\nTry: `kilo models` to list available models',
      '\u001b[31mError:\u001b[0m Model not found: candidate/model',
      'Error: Model not found: kilo/candidate/model. Did you mean: candidate/other?',
    ]) {
      expect(
        isExactModelUnavailableResult({ ...emptyResult, stderrTail: diagnostic }, 'candidate/model')
      ).toBe(true);
    }
    expect(
      isExactModelUnavailableResult(
        { ...emptyResult, stderrTail: 'Model not found: kilo/another/model' },
        'candidate/model'
      )
    ).toBe(false);
    expect(
      isExactModelUnavailableResult(
        { ...emptyResult, text: 'Model not found: candidate/model' },
        'candidate/model'
      )
    ).toBe(false);
    expect(
      isExactModelUnavailableResult(
        { ...emptyResult, text: 'answer', stderrTail: 'Model not found: candidate/model' },
        'candidate/model'
      )
    ).toBe(false);
  });

  it('does not retain a lookup identity for an empty catalog', () => {
    const result = parseContainerRunResponse(
      {
        exitCode: 0,
        durationMs: 10,
        stdoutLines: [],
        stderrTail:
          'Error: Model not found: kilo/candidate/model. No models are currently available.',
      },
      Date.now(),
      'candidate/model'
    );
    expect(result.unavailableModelId).toBeUndefined();
    expect(isCatalogLoadFailureResult(result)).toBe(true);
    expect(isExactModelUnavailableResult(result, 'candidate/model')).toBe(false);
  });

  it.each([
    { costUsd: 0.01, timedOut: false },
    { costUsd: null, timedOut: true },
  ])('preserves billed or timed-out failures as measurements: %j', measured => {
    const failure = {
      ...emptyResult,
      ...measured,
      stderrTail: 'Model not found: kilo/candidate/model',
    };
    expect(isExactModelUnavailableResult(failure, 'candidate/model')).toBe(false);
    expect(
      isExactModelUnavailableResult(
        { ...failure, unavailableModelId: 'kilo/candidate/model' },
        'candidate/model'
      )
    ).toBe(false);
    const result = parseContainerRunResponse(
      {
        exitCode: 1,
        durationMs: 12,
        stdoutLines: [
          JSON.stringify({
            type: 'error',
            error: {
              name: 'ProviderModelNotFoundError',
              data: { providerID: 'kilo', modelID: 'candidate/model' },
            },
          }),
          JSON.stringify({ type: 'step_finish', part: { cost: measured.costUsd ?? 0 } }),
        ],
        stderrTail: failure.stderrTail,
        timedOut: measured.timedOut,
      },
      Date.now(),
      'candidate/model'
    );
    expect(result.unavailableModelId).toBeUndefined();
    expect(isExactModelUnavailableResult(result, 'candidate/model')).toBe(false);
  });

  it('does not treat missing lookup identity or ordinary provider API failures as unavailability', () => {
    for (const error of [
      { name: 'ProviderModelNotFoundError', data: { modelID: 'candidate/model' } },
      { name: 'APIError', data: { statusCode: 404 } },
    ]) {
      const failure = parseContainerRunResponse(
        {
          exitCode: 1,
          durationMs: 12,
          stdoutLines: [JSON.stringify({ type: 'error', error })],
          stderrTail: 'Provider API failed: resource not found',
        },
        Date.now(),
        'candidate/model'
      );
      expect(isExactModelUnavailableResult(failure, 'candidate/model')).toBe(false);
    }
  });

  it('parses each stdout line once while extracting throttle and model-lookup diagnostics', () => {
    const lines = [
      JSON.stringify({ type: 'error', error: { data: { statusCode: 429 } } }),
      JSON.stringify({
        type: 'error',
        error: {
          _tag: 'ProviderModelNotFoundError',
          data: { providerID: 'kilo', modelID: 'other/model' },
        },
      }),
      JSON.stringify({
        type: 'error',
        error: {
          name: 'ProviderModelNotFoundError',
          providerID: 'kilo',
          modelID: 'candidate/model',
        },
      }),
    ];
    const parseSpy = vi.spyOn(JSON, 'parse');
    let parseCalls = 0;
    let result: ReturnType<typeof parseContainerRunResponse> | undefined;
    try {
      result = parseContainerRunResponse(
        { exitCode: 0, durationMs: 12, stdoutLines: lines, stderrTail: '' },
        Date.now(),
        'candidate/model'
      );
      parseCalls = parseSpy.mock.calls.length;
    } finally {
      parseSpy.mockRestore();
    }
    expect(parseCalls).toBe(lines.length);
    expect(result?.stderrTail).toBe('\nHTTP 429 provider throttle');
    expect(result?.unavailableModelId).toBe('kilo/candidate/model');
  });
});

describe('debugRunCli', () => {
  it('sends a distinct per-run isolation scope on every debug request', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
    );
    const { env } = createEnv(fetch);
    const params = {
      model: 'vendor/model',
      prompt: 'hello',
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'https://api.example.com',
    };

    await debugRunCli(env, params);
    await debugRunCli(env, params);

    const scopes = fetch.mock.calls.map(call =>
      decodeContainerScopeHeader(call[0].headers.get(CONTAINER_SCOPE_HEADER))
    );
    expect(scopes[0]).not.toBeNull();
    expect(scopes[1]).not.toBeNull();
    expect(scopes[0]).not.toBe(scopes[1]);
  });
});

describe('warmUpCliContainer', () => {
  it('passes the run isolation scope to the container warmup request', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 10 })
    );
    const { env } = createEnv(fetch);

    await warmUpCliContainer(env, {
      instanceName: 'benchmark-slot:0',
      model: 'vendor/model',
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'https://api.example.com',
      orgId: 'org-123',
      runId: 'run-123',
      variant: 'high',
    });

    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error('no container request');
    const expected = encodeContainerScopeHeader({
      runId: 'run-123',
      model: 'vendor/model',
      variant: 'high',
    });
    expect(expected).not.toBeNull();
    expect(request.headers.get(CONTAINER_SCOPE_HEADER)).toBe(expected);
    expect(decodeContainerScopeHeader(request.headers.get(CONTAINER_SCOPE_HEADER))).toBe(
      containerScopeKey({ runId: 'run-123', model: 'vendor/model', variant: 'high' })
    );
  });

  it('passes orgId through to the container warmup request when provided', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 10 })
    );
    const { env } = createEnv(fetch);

    await warmUpCliContainer(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
      orgId: 'org-123',
    });

    const request = fetch.mock.calls[0]?.[0];
    expect(request).toBeInstanceOf(Request);
    await expect(readJsonBody(request)).resolves.toMatchObject({
      model: 'vendor/model',
      kiloToken: 'kilo-user-token',
      orgId: 'org-123',
    });
  });
});

describe('destroyDeciderCliContainer', () => {
  it('calls the container admin destroy endpoint for the instance name', async () => {
    const fetch = vi.fn(async () => new Response('destroyed', { status: 200 }));
    const idFromName = vi.fn((name: string) => `id:${name}`);
    const get = vi.fn(() => ({ fetch }));
    const env = { BENCH_RUNNER: { idFromName, get } } as unknown as Env;

    await destroyDeciderCliContainer(env, { instanceName: 'run:model:2' });

    expect(idFromName).toHaveBeenCalledWith('run:model:2');
    expect(get).toHaveBeenCalledWith('id:run:model:2');
    expect(fetch).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: 'http://container/admin/destroy',
      })
    );
  });

  it('throws when the container destroy endpoint fails', async () => {
    const fetch = vi.fn(async () => new Response('nope', { status: 500 }));
    const env = {
      BENCH_RUNNER: {
        idFromName: (name: string) => `id:${name}`,
        get: () => ({ fetch }),
      },
    } as unknown as Env;

    await expect(destroyDeciderCliContainer(env, { instanceName: 'run:model:2' })).rejects.toThrow(
      'container /admin/destroy failed: HTTP 500 nope'
    );
  });
});

const paidExecution = {
  runId: 'run-1',
  model: 'vendor/model',
  variant: 'high',
  rep: 2,
  caseId: 'case-1',
  token: 'claim-token',
  attemptStartedAt: 1_700_000_000_000,
};

describe('cancelDeciderCase', () => {
  it('sends the paid generation to the instance cancel endpoint', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ cancelled: true, state: 'killed' }, { status: 200 })
    );
    const { env } = createEnv(fetch);

    await expect(
      cancelDeciderCase(env, { instanceName: 'run:model:2', execution: paidExecution })
    ).resolves.toEqual({ cancelled: true, state: 'killed' });

    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error('no container request');
    expect(request).toBeInstanceOf(Request);
    expect(request.method).toBe('POST');
    expect(request.url).toBe('http://container/cancel');
    expect(await readJsonBody(request)).toEqual({ execution: paidExecution });
  });

  it('reports a stale generation as not running', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ cancelled: false, state: 'not_running' }, { status: 200 })
    );
    const { env } = createEnv(fetch);

    await expect(
      cancelDeciderCase(env, { instanceName: 'run:model:2', execution: paidExecution })
    ).resolves.toEqual({ cancelled: false, state: 'not_running' });
  });

  it('refuses to cancel without the ledger generation', async () => {
    const fetch = vi.fn(async () => Response.json({ cancelled: false, state: 'not_running' }));
    const { env } = createEnv(fetch);
    const { attemptStartedAt: _attemptStartedAt, ...withoutGeneration } = paidExecution;

    await expect(
      cancelDeciderCase(env, { instanceName: 'run:model:2', execution: withoutGeneration })
    ).rejects.toThrow('cancelDeciderCase requires execution.attemptStartedAt');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an unexpected container answer', async () => {
    const fetch = vi.fn(async () => Response.json({ cancelled: true, state: 'paused' }));
    const { env } = createEnv(fetch);

    await expect(
      cancelDeciderCase(env, { instanceName: 'run:model:2', execution: paidExecution })
    ).rejects.toThrow('container /cancel returned an unexpected body');
  });
});

describe('runDeciderCaseViaCli cancellation', () => {
  const params = {
    instanceName: 'run:model:0',
    model: 'vendor/model',
    benchCase,
    kiloToken: 'kilo-user-token',
    kiloApiUrl: 'http://host.docker.internal:3000',
  };

  it('reports a cancelled case as terminal instead of a container failure', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ error: 'case cancelled', cancelled: true }, { status: 409 })
    );
    const { env } = createEnv(fetch);

    await expect(runDeciderCaseViaCli(env, params)).rejects.toBeInstanceOf(
      BenchmarkCaseCancelledError
    );
    await expect(runDeciderCaseViaCli(env, params)).rejects.toThrow('container /run cancelled');
  });

  it('keeps an unrelated conflict a plain container failure', async () => {
    const fetch = vi.fn(async () => Response.json({ error: 'claim changed' }, { status: 409 }));
    const { env } = createEnv(fetch);

    await expect(runDeciderCaseViaCli(env, params)).rejects.toThrow(
      'container /run failed: HTTP 409'
    );
  });

  it.each([
    ['the canonical generation is no longer executing', 409, 'not_live'],
    ['admission cannot be verified', 503, 'ledger_unavailable'],
  ] as const)('reports known not started when %s', async (_kind, status, reason) => {
    const fetch = vi.fn(async () =>
      Response.json(
        { error: 'case not live', started: false, cancelled: false, reason },
        { status }
      )
    );
    const { env } = createEnv(fetch);

    const failure = await runDeciderCaseViaCli(env, params).catch(error => error);
    expect(failure).toBeInstanceOf(BenchmarkCaseNotStartedError);
    if (!(failure instanceof BenchmarkCaseNotStartedError)) throw new Error('wrong error');
    expect(failure.reason).toBe(reason);
  });
});

const generation = {
  runId: 'run-1',
  model: 'vendor/model',
  variant: 'high',
  rep: 2,
  caseId: 'case-1',
  attemptStartedAt: 1_700_000_000_000,
};

describe('runDeciderCaseViaCli isolation scope', () => {
  it('sends a distinct per-run scope when there is no result callback', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
    );
    const { env } = createEnv(fetch);
    const params = {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'https://api.example.com',
    };

    await runDeciderCaseViaCli(env, params);
    await runDeciderCaseViaCli(env, params);

    const requests = fetch.mock.calls.map(call => call[0]);
    const scopes = requests.map(request =>
      decodeContainerScopeHeader(request.headers.get(CONTAINER_SCOPE_HEADER))
    );
    expect(scopes[0]).not.toBeNull();
    expect(scopes[1]).not.toBeNull();
    expect(scopes[0]).not.toBe(scopes[1]);
    for (const request of requests) {
      expect(request.headers.get(PAID_GENERATION_HEADER)).toBeNull();
    }
  });
});

describe('paid generation header', () => {
  it('round-trips the ledger generation without dropping claim or fence details', () => {
    const execution = { ...generation, token: 'claim-token', canonicalGeneration: 4 };
    const encoded = encodePaidGenerationHeader(execution);
    if (encoded === null) throw new Error('generation header was not encoded');
    expect(decodePaidGenerationHeader(encoded)).toEqual(execution);
  });

  const incompleteGeneration = btoa(
    JSON.stringify({
      runId: 'run-1',
      model: 'vendor/model',
      variant: 'high',
      rep: 2,
      caseId: 'case-1',
    })
  );
  it.each([null, 'not-base64!', incompleteGeneration])(
    'rejects a header that is not one complete generation: %s',
    value => {
      expect(decodePaidGenerationHeader(value)).toBeNull();
    }
  );

  it('rejects generations outside the canonical callback identity bounds', () => {
    expect(encodePaidGenerationHeader({ ...generation, token: 'claim-token', rep: -1 })).toBeNull();
    expect(
      encodePaidGenerationHeader({ ...generation, token: 'claim-token', runId: 'r'.repeat(257) })
    ).toBeNull();
  });

  it('is sent with a decider run that has a ledgered start', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
    );
    const { env } = createEnv(fetch);
    await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
      variant: 'high',
      resultCallback: {
        url: 'https://bench.test/container/case-result',
        execution: { ...generation, token: 'claim-token' },
        authorization: 'Bearer case-result-capability',
        claim: 'case-result-claim',
      },
    });

    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error('no container request');
    expect(decodePaidGenerationHeader(request.headers.get(PAID_GENERATION_HEADER))).toEqual({
      ...generation,
      token: 'claim-token',
    });
  });
});

function admissionDb(first: () => Promise<unknown>) {
  const sql: string[] = [];
  const bindings: unknown[][] = [];
  const db = {
    prepare: (statement: string) => {
      sql.push(statement);
      return {
        bind: (...values: unknown[]) => {
          bindings.push(values);
          return { first };
        },
      };
    },
  } as unknown as D1Database;
  return { db, sql, bindings };
}

const admittedGeneration = { ...generation, token: 'claim-token' };

describe('checkPaidCaseAdmission', () => {
  it('accepts the running canonical generation this start claimed', async () => {
    const { db, sql, bindings } = admissionDb(async () => ({ generation: 4 }));

    await expect(checkPaidCaseAdmission(db, admittedGeneration)).resolves.toEqual({
      live: true,
      generation: 4,
    });
    expect(sql[0]).toContain('benchmark_case_runs');
    expect(sql[0]).toContain('executor_run_id = ?');
    expect(sql[0]).toContain('executor_token = ?');
    expect(sql[0]).toContain("status = 'running'");
    expect(bindings[0]).toEqual([
      generation.runId,
      generation.model,
      generation.variant,
      generation.rep,
      generation.caseId,
      'claim-token',
      new Date(generation.attemptStartedAt).toISOString(),
      null,
      null,
      null,
      null,
    ]);
  });

  it('rejects a generation that paused, settled or was superseded', async () => {
    await expect(
      checkPaidCaseAdmission(admissionDb(async () => null).db, admittedGeneration)
    ).resolves.toEqual({ live: false, reason: 'not_live' });
  });

  it('fails closed when admission cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      checkPaidCaseAdmission(
        admissionDb(async () => {
          throw new Error('D1_ERROR: overloaded');
        }).db,
        admittedGeneration
      )
    ).resolves.toEqual({ live: false, reason: 'ledger_unavailable' });
  });
});

const caseInference = {
  url: 'https://worker.test/case-inference',
  authorization: 'Bearer capability-token',
  invocation: 'eyJzdGFydGVkQXQiOjF9',
  invocationHeader: 'x-kilo-benchmark-case',
};

const probeParams = {
  instanceName: 'run:model:0',
  execution: { ...generation, token: 'claim-token' },
  endpoint: 'responses' as const,
  inference: caseInference,
  body: '{"model":"vendor/model"}',
};

describe('trusted case stop', () => {
  it('lists exactly the reasons the Worker router emits', () => {
    expect([...RUNNER_CASE_STOP_REASONS]).toEqual([
      'paused',
      'no_payer',
      'cancelled',
      'not_live',
      'case_limit_exceeded',
      'infra_unavailable',
      'server_misconfigured',
      'model_permanently_failed',
    ]);
    expect(RUNNER_CASE_STOP_HEADER).toBe('x-kilo-benchmark-stop');
    expect([...PROBE_GATEWAY_ENDPOINTS]).toEqual(['chat/completions', 'messages', 'responses']);
    expect([...BENCHMARK_ADMISSION_HEADERS]).toEqual([
      'x-kilo-benchmark-admission',
      'x-kilo-benchmark-usage-id',
      'x-kilo-benchmark-model-request-id',
    ]);
  });

  it.each([
    ['paused', 409],
    ['no_payer', 402],
    ['cancelled', 499],
    ['not_live', 409],
    ['case_limit_exceeded', 403],
    ['infra_unavailable', 503],
    ['server_misconfigured', 500],
    ['model_permanently_failed', 409],
  ] as const)('trusts a Worker refusal carrying %s', (reason, status) => {
    const response = new Response('{}', {
      status,
      headers: { 'x-kilo-benchmark-stop': reason },
    });
    expect(trustedCaseStop(response)).toEqual({ reason, status });
  });

  it('ignores the marker on an admitted reply, whatever the body says', () => {
    for (const admission of ['admitted', 'refused_by_provider']) {
      const response = new Response('provider text: paused / no_payer', {
        status: 200,
        headers: { 'x-kilo-benchmark-admission': admission, 'x-kilo-benchmark-stop': 'paused' },
      });
      expect(trustedCaseStop(response)).toBeNull();
    }
  });

  it('ignores an unknown reason or a bare header', () => {
    for (const value of ['bill_me_later', '']) {
      const response = new Response('{}', {
        status: 409,
        headers: { 'x-kilo-benchmark-stop': value },
      });
      expect(trustedCaseStop(response)).toBeNull();
    }
    expect(trustedCaseStop(new Response('{}', { status: 409 }))).toBeNull();
  });

  it('carries the stop into a cancelled run error', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json(
        { error: 'case cancelled', cancelled: true },
        { status: 409, headers: { 'x-kilo-benchmark-stop': 'paused' } }
      )
    );
    const { env } = createEnv(fetch);

    const failure = await runDeciderCaseViaCli(env, {
      instanceName: 'run:model:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'kilo-user-token',
      kiloApiUrl: 'http://host.docker.internal:3000',
    }).catch(error => error);

    expect(failure).toBeInstanceOf(BenchmarkCaseCancelledError);
    if (!(failure instanceof BenchmarkCaseCancelledError)) throw new Error('wrong error');
    expect(failure.stop).toEqual({ reason: 'paused', status: 409 });
  });
});

describe('fetchProbeThroughRunner', () => {
  it('sends only the endpoint, envelope and body to the runner object', async () => {
    const fetch = vi.fn(
      async (_request: Request) =>
        new Response('event: done\n', { headers: { 'content-type': 'text/event-stream' } })
    );
    const { env } = createEnv(fetch);

    const response = await fetchProbeThroughRunner(env, probeParams);

    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error('no container request');
    expect(request.url).toBe('http://container/probe');
    expect(await readJsonBody(request)).toEqual({
      execution: probeParams.execution,
      endpoint: 'responses',
      inference: caseInference,
      body: probeParams.body,
      timeoutMs: DECIDER_CLI_TIMEOUT_MS,
    });
  });

  it('reports a cancelled probe as terminal', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json(
        { error: 'case cancelled', cancelled: true },
        { status: 409, headers: { 'x-benchmark-runner': 'cancelled' } }
      )
    );
    const { env } = createEnv(fetch);

    await expect(fetchProbeThroughRunner(env, probeParams)).rejects.toBeInstanceOf(
      BenchmarkCaseCancelledError
    );
  });

  it('reports other runner failures as transport errors', async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json(
        { error: 'timeout' },
        { status: 504, headers: { 'x-benchmark-runner': 'timeout' } }
      )
    );
    const { env } = createEnv(fetch);

    await expect(fetchProbeThroughRunner(env, probeParams)).rejects.toThrow(
      'container /probe timeout'
    );
  });

  it.each(['not_live', 'ledger_unavailable'] as const)(
    'reports known not started when admission refuses a probe with %s',
    async reason => {
      const fetch = vi.fn(async (_request: Request) =>
        Response.json(
          { error: reason, cancelled: false },
          {
            status: reason === 'ledger_unavailable' ? 503 : 409,
            headers: { 'x-benchmark-runner': reason },
          }
        )
      );
      const { env } = createEnv(fetch);

      const failure = await fetchProbeThroughRunner(env, probeParams).catch(error => error);
      expect(failure).toBeInstanceOf(BenchmarkCaseNotStartedError);
      if (!(failure instanceof BenchmarkCaseNotStartedError)) throw new Error('wrong error');
      expect(failure.reason).toBe(reason);
    }
  );

  it('refuses a multibyte body whose UTF-8 bytes exceed the budget', async () => {
    const fetch = vi.fn();
    const { env } = createEnv(fetch);
    const body = '\u00e9'.repeat(PROBE_BODY_MAX_BYTES / 2 + 1);

    await expect(fetchProbeThroughRunner(env, { ...probeParams, body })).rejects.toThrow(
      'probe request rejected'
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts a multibyte body whose UTF-8 bytes exactly meet the budget', async () => {
    const fetch = vi.fn(async (_request: Request) => new Response('event: done\n'));
    const { env } = createEnv(fetch);
    const body = '\u00e9'.repeat(PROBE_BODY_MAX_BYTES / 2);

    await expect(fetchProbeThroughRunner(env, { ...probeParams, body })).resolves.toBeInstanceOf(
      Response
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an endpoint outside the case route', { endpoint: 'https://evil.test/x' as 'responses' }],
    ['a non-bearer authorization', { inference: { ...caseInference, authorization: 'bot-token' } }],
    ['a non-base64url invocation', { inference: { ...caseInference, invocation: 'a b' } }],
  ])('refuses %s before reaching the runner', async (_kind, overrides) => {
    const fetch = vi.fn();
    const { env } = createEnv(fetch);

    await expect(fetchProbeThroughRunner(env, { ...probeParams, ...overrides })).rejects.toThrow(
      'probe request rejected'
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
