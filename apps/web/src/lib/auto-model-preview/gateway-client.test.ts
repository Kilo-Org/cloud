import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import type * as GatewayClientModule from './gateway-client';

const mockGenerateApiToken = jest.fn<(...args: unknown[]) => Promise<string>>();

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  TOKEN_EXPIRY: { fiveMinutes: 300 },
  generateApiToken: (...args: unknown[]) => mockGenerateApiToken(...args),
}));

let gatewayClient: typeof GatewayClientModule;

beforeAll(async () => {
  gatewayClient = await import('./gateway-client');
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerateApiToken.mockResolvedValue('gw-token-123');
});

const USER = { id: 'user-1', api_token_pepper: 'pepper-1' } as User;

const LIVE_FIXTURE = {
  model: 'google/gemini-2.5-flash-lite',
  predictedVariant: null,
  taskType: 'implementation' as const,
  subtaskType: 'feature_development' as const,
  classifierAttributes: {
    contextComplexity: 'medium' as const,
    reasoningComplexity: 'medium' as const,
    riskLevel: 'low' as const,
    executionMode: 'code_change' as const,
    requiresTools: true,
  },
  comparisons: {
    status: 'available' as const,
    tableVersion: 'rt_2026_12_16',
    tableGeneratedAt: '2026-12-16T10:00:00.000Z',
    candidates: [
      {
        model: 'google/gemini-2.5-flash-lite',
        variant: null,
        avgCostUsdPerBenchmarkCase: 0.01,
        taskFit: 'meets_threshold' as const,
        benchmarkRuns: 48,
        predicted: true,
        current: false,
      },
      {
        model: 'anthropic/claude-opus-4.6',
        variant: 'high',
        avgCostUsdPerBenchmarkCase: 0.16,
        taskFit: 'meets_threshold' as const,
        benchmarkRuns: 32,
        predicted: false,
        current: true,
      },
      {
        model: 'openai/gpt-5.4-mini',
        variant: null,
        avgCostUsdPerBenchmarkCase: null,
        taskFit: null,
        benchmarkRuns: null,
        predicted: false,
        current: false,
      },
    ],
  },
};

describe('resolveAutoRoutingPreviewGatewayOrigin', () => {
  it('follows AI_GATEWAY_URL, VERCEL_TARGET_ENV, and local port offset conventions', () => {
    expect(
      gatewayClient.resolveAutoRoutingPreviewGatewayOrigin({
        AI_GATEWAY_URL: 'https://custom-gw.example.com/ignored',
      })
    ).toBe('https://custom-gw.example.com');
    expect(
      gatewayClient.resolveAutoRoutingPreviewGatewayOrigin({ VERCEL_TARGET_ENV: 'production' })
    ).toBe('https://ai-gateway.kilo.ai');
    expect(
      gatewayClient.resolveAutoRoutingPreviewGatewayOrigin({ VERCEL_TARGET_ENV: 'staging' })
    ).toBe('https://staging-ai-gateway.kilo.ai');
    expect(gatewayClient.resolveAutoRoutingPreviewGatewayOrigin({})).toBe('http://localhost:3010');
    expect(gatewayClient.resolveAutoRoutingPreviewGatewayOrigin({ KILO_PORT_OFFSET: '4' })).toBe(
      'http://localhost:3014'
    );
  });
});

describe('mapGatewayAutoRoutingPreviewToResult', () => {
  it('maps live gateway classification, taxonomy labels, attributes, comparisons, and resolved model names', () => {
    const names = new Map([
      ['google/gemini-2.5-flash-lite', 'Gemini 2.5 Flash Lite'],
      ['anthropic/claude-opus-4.6', 'Claude Opus 4.6'],
    ]);
    const result = gatewayClient.mapGatewayAutoRoutingPreviewToResult({
      profile: 'efficient',
      gateway: {
        ...LIVE_FIXTURE,
        predictedVariant: 'medium',
      },
      resolveModelName: id => names.get(id),
    });

    expect(result).toEqual({
      profile: 'efficient',
      task: {
        category: 'Implementation · Feature Development',
        summary: 'Adding user-facing or system-facing behavior with product or runtime impact.',
      },
      attributes: {
        contextComplexity: 'Medium',
        reasoningComplexity: 'Medium',
        risk: { level: 'low' },
        executionMode: 'Code change',
        toolsRequired: true,
      },
      selection: {
        modelID: 'google/gemini-2.5-flash-lite',
        modelName: 'Gemini 2.5 Flash Lite',
        variant: 'medium',
        rationale: null,
      },
      candidates: [
        {
          modelID: 'google/gemini-2.5-flash-lite',
          modelName: 'Gemini 2.5 Flash Lite',
          variant: null,
          estimatedCostUsd: 0.01,
          taskFit: 'meets_threshold',
          benchmarkRuns: 48,
          predicted: true,
        },
        {
          modelID: 'anthropic/claude-opus-4.6',
          modelName: 'Claude Opus 4.6',
          variant: 'high',
          estimatedCostUsd: 0.16,
          taskFit: 'meets_threshold',
          benchmarkRuns: 32,
          predicted: false,
          current: true,
        },
        {
          modelID: 'openai/gpt-5.4-mini',
          modelName: 'openai/gpt-5.4-mini',
          variant: null,
          estimatedCostUsd: null,
          taskFit: null,
          benchmarkRuns: null,
          predicted: false,
        },
      ],
      comparisons: {
        status: 'available',
        tableVersion: 'rt_2026_12_16',
        tableGeneratedAt: '2026-12-16T10:00:00.000Z',
      },
      recommendation: null,
      illustrative: false,
    });
  });

  it('maps a null gateway model and unavailable comparisons while keeping live classification and attributes', () => {
    const result = gatewayClient.mapGatewayAutoRoutingPreviewToResult({
      profile: 'frontier',
      gateway: {
        model: null,
        predictedVariant: null,
        taskType: 'planning_design',
        subtaskType: 'technical_planning',
        classifierAttributes: {
          contextComplexity: 'large',
          reasoningComplexity: 'high',
          riskLevel: 'high',
          executionMode: 'multi_step_project',
          requiresTools: false,
        },
        comparisons: {
          status: 'unavailable',
          reason: 'no_benchmark_numbers',
        },
      },
    });

    expect(result.selection).toBeNull();
    expect(result.task.category).toBe('Planning and Design · Technical Planning');
    expect(result.attributes).toEqual({
      contextComplexity: 'Large',
      reasoningComplexity: 'High',
      risk: { level: 'high' },
      executionMode: 'Multi-step project',
      toolsRequired: false,
    });
    expect(result.candidates).toEqual([]);
    expect(result.comparisons).toEqual({
      status: 'unavailable',
      reason: 'no_benchmark_numbers',
    });
    expect(result.recommendation).toBeNull();
    expect(result.illustrative).toBe(false);
  });
});

describe('fetchGatewayAutoRoutingPreview', () => {
  it('posts bearer-authenticated preview payload with org header, client IP, currentModel, and 8000-char prompt cap', async () => {
    const fetchImpl = jest.fn<typeof fetch>(async () => Response.json(LIVE_FIXTURE));
    const longPrompt = `  ${'a'.repeat(9_000)}  `;

    const result = await gatewayClient.fetchGatewayAutoRoutingPreview({
      user: USER,
      headersList: new Headers({ 'x-forwarded-for': '203.0.113.42' }),
      organizationId: 'a4f1c2d3-0000-4000-8000-9a1b2c3d4e01',
      prompt: longPrompt,
      profile: 'frontier',
      currentModel: { model: 'anthropic/claude-opus-4.6', variant: 'high' },
      gatewayOrigin: 'https://ai-gateway.kilo.ai',
      fetchImpl,
    });

    expect(result).toEqual(LIVE_FIXTURE);
    expect(mockGenerateApiToken).toHaveBeenCalledWith(
      USER,
      {
        internalApiUse: true,
        organizationId: 'a4f1c2d3-0000-4000-8000-9a1b2c3d4e01',
      },
      { expiresIn: 300 }
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('https://ai-gateway.kilo.ai/api/v1/auto-routing/preview');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer gw-token-123');
    expect(headers.get(ORGANIZATION_ID_HEADER)).toBe('a4f1c2d3-0000-4000-8000-9a1b2c3d4e01');
    expect(headers.get('x-forwarded-for')).toBe('203.0.113.42');
    const sentBody = JSON.parse(String(init?.body)) as {
      prompt: string;
      profile: string;
      currentModel?: { model: string; variant: string | null };
    };
    expect(sentBody.profile).toBe('frontier');
    expect(sentBody.currentModel).toEqual({
      model: 'anthropic/claude-opus-4.6',
      variant: 'high',
    });
    expect(sentBody.prompt).toHaveLength(
      gatewayClient.GATEWAY_AUTO_ROUTING_PREVIEW_MAX_PROMPT_CHARS
    );
  });

  it.each([
    [429, 'TOO_MANY_REQUESTS'],
    [401, 'UNAUTHORIZED'],
    [402, 'PRECONDITION_FAILED'],
    [403, 'FORBIDDEN'],
    [400, 'BAD_REQUEST'],
    [503, 'SERVICE_UNAVAILABLE'],
  ] as const)('maps gateway HTTP %s to TRPCError %s', async (status, expectedCode) => {
    const fetchImpl = jest.fn<typeof fetch>(async () =>
      Response.json({ error: 'gateway_error' }, { status })
    );

    await expect(
      gatewayClient.fetchGatewayAutoRoutingPreview({
        user: USER,
        prompt: 'Add a draft routing preview.',
        profile: 'efficient',
        gatewayOrigin: 'https://ai-gateway.kilo.ai',
        fetchImpl,
      })
    ).rejects.toMatchObject({ code: expectedCode });
  });

  it('throws SERVICE_UNAVAILABLE when the gateway is unreachable or returns an invalid schema', async () => {
    const networkFailure = jest.fn<typeof fetch>(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(
      gatewayClient.fetchGatewayAutoRoutingPreview({
        user: USER,
        prompt: 'Add a draft routing preview.',
        profile: 'efficient',
        gatewayOrigin: 'http://localhost:3010',
        fetchImpl: networkFailure,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    const invalidBody = jest.fn<typeof fetch>(async () => Response.json({ unexpected: true }));
    await expect(
      gatewayClient.fetchGatewayAutoRoutingPreview({
        user: USER,
        prompt: 'Add a draft routing preview.',
        profile: 'efficient',
        gatewayOrigin: 'http://localhost:3010',
        fetchImpl: invalidBody,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
});
