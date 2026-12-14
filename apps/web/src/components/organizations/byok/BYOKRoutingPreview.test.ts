import { describe, expect, it } from '@jest/globals';
import { describeRouteStep, failsAtStep, isRoutingPreviewModelId } from './BYOKRoutingPreview';
import type { ByokRoutePreviewStep } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';

const NAMES: Record<string, string> = {
  'zai-coding': 'Z.ai Coding Plan',
  anthropic: 'Anthropic',
  bedrock: 'AWS Bedrock',
  openrouter: 'OpenRouter',
  openai: 'OpenAI API key',
  'private-a1b2c3d4e5': 'Acme',
};

function getProviderName(providerId: string) {
  return NAMES[providerId] ?? providerId;
}

const unavailableMetadataSteps: ByokRoutePreviewStep[] = [
  {
    route: 'direct-byok',
    outcome: 'skipped',
    providerId: 'zai-coding',
    reason: 'metadata-unavailable',
    supportedApiKinds: [],
  },
  {
    route: 'vercel-byok',
    outcome: 'skipped',
    providerIds: ['bedrock'],
    reason: 'metadata-unavailable',
  },
  {
    route: 'gateway-byok',
    outcome: 'skipped',
    providerId: 'openrouter',
    reason: 'metadata-unavailable',
  },
];

describe('describeRouteStep', () => {
  it('explains a catalog-mode key whose upstream lacks the API kind', () => {
    expect(
      describeRouteStep(
        {
          route: 'direct-byok',
          outcome: 'skipped',
          providerId: 'zai-coding',
          reason: 'unsupported-api-kind',
          supportedApiKinds: ['chat_completions'],
        },
        getProviderName,
        false
      )
    ).toEqual({
      title: 'Z.ai Coding Plan key',
      detail: 'Skipped: the provider serves this model over Chat Completions only.',
    });
  });

  it.each(unavailableMetadataSteps)(
    'explains unavailable model metadata for a skipped $route route',
    step => {
      const description = describeRouteStep(step, getProviderName, false);

      expect(description.detail).toContain('model availability could not be checked');
      expect(description.detail).not.toContain('metadata-unavailable');
    }
  );

  it.each([
    [
      'unsupported-api-kind',
      'Skipped: the private provider serves this model over Chat Completions only.',
    ],
    ['disabled', 'Skipped: the private provider is disabled.'],
    [
      'not-catalog-mode',
      'Skipped: the private provider serves this model under its own model ID. Turn on Kilo catalog model IDs for the private provider or this model to use it.',
    ],
  ] as const)('names an organization private provider skipped as %s', (reason, detail) => {
    expect(
      describeRouteStep(
        {
          route: 'direct-byok',
          outcome: 'skipped',
          providerId: 'private-a1b2c3d4e5',
          reason,
          supportedApiKinds: ['chat_completions'],
        },
        getProviderName,
        true
      )
    ).toEqual({ title: 'Acme private provider', detail });
  });

  it('names the key Vercel AI Gateway receives', () => {
    expect(
      describeRouteStep(
        {
          route: 'vercel-byok',
          outcome: 'used',
          providerIds: ['bedrock'],
          reason: 'serves',
        },
        getProviderName,
        false
      )
    ).toEqual({
      title: 'AWS Bedrock key via Vercel AI Gateway',
      detail: 'Serves this model with the key.',
    });
  });

  it('marks a serving route below the used one as not tried', () => {
    expect(
      describeRouteStep(
        { route: 'gateway-byok', outcome: 'unreached', providerId: 'openrouter', reason: 'serves' },
        getProviderName,
        false
      )
    ).toEqual({
      title: 'OpenRouter key',
      detail: 'Not tried: a route above serves this model.',
    });
  });

  it('describes the ChatGPT connection for the owner', () => {
    const step = { route: 'chatgpt', outcome: 'conditional' } as const;
    expect(describeRouteStep(step, getProviderName, false).detail).toBe(
      'Used when your ChatGPT connection is active.'
    );
    expect(describeRouteStep(step, getProviderName, true).detail).toBe(
      'Used when the member sending the request has connected ChatGPT for this organization.'
    );
  });

  it('explains why ChatGPT is skipped on an unsupported API', () => {
    expect(
      describeRouteStep({ route: 'chatgpt', outcome: 'skipped' }, getProviderName, false)
    ).toEqual({
      title: 'Sign in with ChatGPT',
      detail: 'Skipped: ChatGPT connections require the Responses API.',
    });
  });

  it('explains a Kilo route that cannot serve the API', () => {
    expect(
      describeRouteStep(
        {
          route: 'kilo',
          outcome: 'skipped',
          gateway: 'openrouter',
          byokFallback: 'none',
          servesApiKind: false,
        },
        getProviderName,
        true
      )
    ).toEqual({
      title: 'Kilo credits not used',
      detail:
        'OpenRouter does not serve this API, so the request fails if the routes above cannot serve it.',
    });
  });

  it('names the gateway of the Kilo route', () => {
    expect(
      describeRouteStep(
        {
          route: 'kilo',
          outcome: 'used',
          gateway: 'vercel',
          byokFallback: 'none',
          servesApiKind: true,
        },
        getProviderName,
        true
      )
    ).toEqual({ title: 'Kilo via Vercel AI Gateway', detail: 'Paid with Kilo credits.' });
  });

  it('says an allowed fallback serves only when the BYOK routes above cannot', () => {
    const detail =
      'Used only when the BYOK routes above cannot serve the request, including when they fail or are rate limited. Paid with Kilo credits.';
    for (const outcome of ['used', 'unreached'] as const) {
      expect(
        describeRouteStep(
          {
            route: 'kilo',
            outcome,
            gateway: 'openrouter',
            byokFallback: 'allowed',
            servesApiKind: true,
          },
          getProviderName,
          false
        )
      ).toEqual({ title: 'Kilo via OpenRouter', detail });
    }
  });

  it('says a refused fallback fails the request instead of using Kilo credits', () => {
    expect(
      describeRouteStep(
        {
          route: 'kilo',
          outcome: 'skipped',
          gateway: 'openrouter',
          byokFallback: 'refused',
          servesApiKind: true,
        },
        getProviderName,
        false
      )
    ).toEqual({
      title: 'Kilo credits not used',
      detail:
        'Falling back to Kilo credits is off, so the request fails if the routes above cannot serve it.',
    });
  });

  it('says Kilo serves a refused-fallback request only when there is no ChatGPT connection', () => {
    expect(
      describeRouteStep(
        {
          route: 'kilo',
          outcome: 'used',
          gateway: 'vercel',
          byokFallback: 'refused',
          servesApiKind: true,
        },
        getProviderName,
        false
      )
    ).toEqual({
      title: 'Kilo via Vercel AI Gateway',
      detail:
        'Used when there is no ChatGPT connection, or it is turned off. A connection that is on but cannot serve the request fails it instead, because falling back to Kilo credits is off. Paid with Kilo credits.',
    });
  });

  it('reflects the setting in the unsupported-API-kind step', () => {
    const base = {
      route: 'unsupported-api-kind',
      providerId: 'zai-coding',
      supportedApiKinds: ['chat_completions'],
      kiloServesApiKind: true,
    } satisfies Omit<Extract<ByokRoutePreviewStep, { route: 'unsupported-api-kind' }>, 'outcome'>;
    expect(describeRouteStep({ ...base, outcome: 'used' }, getProviderName, false)).toEqual({
      title: 'Request fails',
      detail:
        'The Z.ai Coding Plan key serves this model over Chat Completions only. Falling back to Kilo credits is off, so the request fails instead of using Kilo credits.',
    });
    expect(describeRouteStep({ ...base, outcome: 'skipped' }, getProviderName, false)).toEqual({
      title: 'API not supported by the key',
      detail:
        "The Z.ai Coding Plan key serves this model over Chat Completions only. Falling back to Kilo credits is on, so the request continues on Kilo's route instead of failing.",
    });
  });

  it('blames the API, not the setting, when Kilo cannot serve it either', () => {
    expect(
      describeRouteStep(
        {
          route: 'unsupported-api-kind',
          outcome: 'used',
          providerId: 'zai-coding',
          supportedApiKinds: ['chat_completions'],
          kiloServesApiKind: false,
        },
        getProviderName,
        false
      ).detail
    ).toBe(
      "The Z.ai Coding Plan key serves this model over Chat Completions only. Kilo's gateways do not serve this API either, so the request fails."
    );
  });

  it('keeps one "key" for display names that already name the credential', () => {
    expect(
      describeRouteStep(
        { route: 'vercel-byok', outcome: 'used', providerIds: ['openai'], reason: 'serves' },
        getProviderName,
        false
      ).title
    ).toBe('OpenAI API key via Vercel AI Gateway');
    expect(
      describeRouteStep(
        {
          route: 'vercel-byok',
          outcome: 'used',
          providerIds: ['anthropic', 'openai'],
          reason: 'serves',
        },
        getProviderName,
        false
      ).title
    ).toBe('Anthropic, OpenAI API keys via Vercel AI Gateway');
  });
});

describe('failsAtStep', () => {
  const refusedKilo: ByokRoutePreviewStep = {
    route: 'kilo',
    outcome: 'skipped',
    gateway: 'vercel',
    byokFallback: 'refused',
    servesApiKind: true,
  };
  const key = (outcome: 'used' | 'skipped'): ByokRoutePreviewStep => ({
    route: 'gateway-byok',
    outcome,
    providerId: 'openrouter',
    reason: outcome === 'used' ? 'serves' : 'disabled',
  });

  it('fails at a refused Kilo route when no earlier route serves', () => {
    expect(failsAtStep([key('skipped'), refusedKilo], 1)).toBe(true);
    expect(failsAtStep([{ route: 'chatgpt', outcome: 'conditional' }, refusedKilo], 1)).toBe(true);
  });

  it('fails at a Kilo route that cannot serve the API when no earlier route serves', () => {
    const unservedKilo: ByokRoutePreviewStep = {
      ...refusedKilo,
      byokFallback: 'none',
      servesApiKind: false,
    };
    expect(failsAtStep([unservedKilo], 0)).toBe(true);
    expect(failsAtStep([key('used'), unservedKilo], 1)).toBe(false);
  });

  it('does not fail at a refused Kilo route below a route that serves', () => {
    expect(failsAtStep([key('used'), refusedKilo], 1)).toBe(false);
  });

  it('does not fail where Kilo is allowed, ordinary, or the refused route is the one used', () => {
    for (const byokFallback of ['none', 'allowed'] as const) {
      expect(failsAtStep([{ ...refusedKilo, outcome: 'used', byokFallback }], 0)).toBe(false);
    }
    expect(failsAtStep([{ ...refusedKilo, outcome: 'used' }], 0)).toBe(false);
    expect(failsAtStep([key('skipped')], 0)).toBe(false);
  });
});

describe('isRoutingPreviewModelId', () => {
  it.each(['anthropic/claude-sonnet-4.5', 'openai/gpt-5', 'kilo-auto/frontier'])(
    'offers the catalog model %s',
    modelId => {
      expect(isRoutingPreviewModelId(modelId)).toBe(true);
    }
  );

  it.each(['private-a1b2c3d4e5/my-model', 'private-a1b2c3d4e5/org/model', 'synthetic/hf:model'])(
    'does not offer the model %s, which the preview cannot route',
    modelId => {
      expect(isRoutingPreviewModelId(modelId)).toBe(false);
    }
  );

  it('offers an id that only resembles a private provider id', () => {
    expect(isRoutingPreviewModelId('private-short/model')).toBe(true);
    expect(isRoutingPreviewModelId('private-a1b2c3d4e5')).toBe(true);
  });
});
