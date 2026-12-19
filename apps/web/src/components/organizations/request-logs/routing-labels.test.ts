import { describe, expect, test } from '@jest/globals';
import type { RequestLogRoutingResult } from '@/lib/request-logs/routing-details';
import {
  byokSkipReasonLabel,
  describeResult,
  describeStep,
  describeUnsentResult,
  failedRoutesBeforeFallback,
  firstRouteFailureOf,
  gatewayName,
  kiloCreditsFallbackBecause,
  rejectedResultLabel,
  resultOfFinalAttempt,
  upstreamErrorLabel,
} from './routing-labels';

describe('upstreamErrorLabel', () => {
  test.each([
    'subscription_sharing_usage_limit_exceeded',
    'subscription_sharing_workplace_individual_usage_limit_exceeded',
  ])('recognizes %s only on the ChatGPT connection', code => {
    expect(upstreamErrorLabel('openai-chatgpt', code)).toBe('ChatGPT usage limit reached');
    expect(upstreamErrorLabel('vercel', code)).toBe('Provider error');
    expect(upstreamErrorLabel(undefined, code)).toBe('Provider error');
  });

  test.each(['rate_limit_exceeded', 'invalid_api_key', 'unknown_error'])(
    'does not label ChatGPT %s as an exhausted subscription',
    code => {
      expect(upstreamErrorLabel('openai-chatgpt', code)).toBe('Provider error');
    }
  );
});

describe('describeStep', () => {
  test('shows the key that served over another API as selected', () => {
    expect(
      describeStep({
        step: 'unsupported-api-kind',
        outcome: 'selected',
        provider_id: 'anthropic',
        supported_api_kinds: ['messages'],
      })
    ).toEqual({
      title: 'BYOK key over another API',
      detail:
        'No key serves this API, so the request went to the Anthropic key, which supports Anthropic Messages.',
      tone: 'selected',
    });
  });

  test('names the gateway Kilo routed through', () => {
    expect(describeStep({ step: 'kilo', outcome: 'selected', gateway: 'openrouter' })).toEqual({
      title: 'Kilo credits',
      detail: 'Paid with Kilo credits and routed through OpenRouter.',
      tone: 'selected',
    });
  });

  test('names the partner Kilo tries before its gateway', () => {
    expect(
      describeStep({
        step: 'kilo',
        outcome: 'selected',
        gateway: 'vercel',
        partner_inference_provider: 'acme-ai',
      })
    ).toEqual({
      title: 'Kilo credits',
      detail:
        'Paid with Kilo credits, with Acme Ai as the direct provider and Vercel AI Gateway as the fallback.',
      tone: 'selected',
    });
  });

  test.each([
    ['unsupported-api-kind', 'this API is not supported.'],
    ['server-features', 'the request uses plugins or server tools, which only the gateway runs.'],
    ['bounded-spending', 'the request carries a spend ceiling.'],
    ['openrouter-disabled', 'excluded by the organization gateway settings.'],
    ['provider-settings', 'excluded by provider settings.'],
    ['unsupported-reasoning-effort', 'the requested reasoning effort is not supported.'],
    ['invalid-credentials', "the direct provider's stored credentials could not be used."],
    [
      'recent-upstream-error',
      'kept session affinity with the fallback after an earlier error in this session.',
    ],
  ])('explains a partner skipped for %s', (reason, detail) => {
    expect(
      describeStep({
        step: 'partner',
        outcome: 'skipped',
        partner_inference_provider: 'acme-ai',
        reason,
      })
    ).toEqual({
      title: 'Direct provider',
      detail: `Acme Ai was skipped: ${detail}`,
      tone: 'skipped',
    });
  });

  test('explains a partner skip without naming a partner that was not recorded', () => {
    expect(
      describeStep({ step: 'partner', outcome: 'skipped', reason: 'provider-settings' }).detail
    ).toBe('Excluded by provider settings.');
  });

  test('shows an unknown partner skip reason as recorded', () => {
    expect(describeStep({ step: 'partner', outcome: 'skipped', reason: 'new-reason' }).detail).toBe(
      'new-reason'
    );
  });

  test('calls custom LLMs promotional models', () => {
    expect(describeStep({ step: 'custom-llm', outcome: 'skipped', reason: 'no-match' })).toEqual({
      title: 'Promotional model',
      detail: 'The requested model is not a promotional model.',
      tone: 'skipped',
    });
  });

  test('explains why a benchmark call skipped the routes the owner pays for', () => {
    expect(describeStep({ step: 'managed-routes-only' })).toEqual({
      title: 'Auto-routing benchmark',
      detail: 'BYOK and partner providers are not allowed for auto-routing benchmarks.',
      tone: 'info',
    });
  });

  test('says the selected BYOK key was only tried first when the request failed over', () => {
    expect(
      describeStep(
        { step: 'byok-key', outcome: 'selected', route: 'vercel-byok', provider_id: 'openai' },
        { failedOver: true }
      ).detail
    ).toBe(
      'Tried the OpenAI API key through Vercel AI Gateway first. It failed, so the request failed over to the next BYOK key.'
    );
  });

  test('names BYOK providers instead of showing their IDs and routes', () => {
    expect(
      describeStep({
        step: 'byok-key',
        outcome: 'selected',
        route: 'direct-byok',
        provider_id: 'zai-coding',
      }).detail
    ).toBe('Served with the Z.ai Coding Plan key.');
    expect(
      describeStep({
        step: 'byok-key',
        outcome: 'selected',
        route: 'vercel-byok',
        provider_id: 'openai',
      }).detail
    ).toBe('Served with the OpenAI API key through Vercel AI Gateway.');
    expect(
      describeStep({ step: 'organization-policy', excluded_provider_ids: ['opencode-go'] }).detail
    ).toBe('Excluded BYOK providers: OpenCode Go.');
  });

  test('describes the provider model ID check apart from the provider that served', () => {
    expect(
      describeStep({ step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' })
    ).toEqual({
      title: 'Provider model ID',
      detail: "The requested model is not a BYOK provider's own model ID.",
      tone: 'skipped',
    });
  });
});

describe('private provider steps', () => {
  const privateProvider = 'private-a1b2c3d4e5';

  test('names the private provider that served the private provider model ID', () => {
    expect(
      describeStep({ step: 'direct-byok-model', outcome: 'selected', provider_id: privateProvider })
    ).toEqual({
      title: 'Private provider model ID',
      detail: 'Served with the Private provider a1b2c3d4e5.',
      tone: 'selected',
    });
  });

  test.each([
    ['no-organization', 'Private providers are only available to organizations.'],
    ['no-key', 'This organization has no Private provider a1b2c3d4e5.'],
    ['disabled', 'The Private provider a1b2c3d4e5 is disabled.'],
    ['unknown-model', 'The Private provider a1b2c3d4e5 does not offer the requested model.'],
    ['invalid-credentials', "The Private provider a1b2c3d4e5's credentials could not be used."],
  ])('explains the %s rejection', (reason, detail) => {
    expect(
      describeStep({
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: privateProvider,
        reason,
      })
    ).toEqual({ title: 'Private provider model ID', detail, tone: 'rejected' });
  });

  test('tells which catalog model ID a private provider that only serves catalog IDs needs', () => {
    expect(
      describeStep({
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: privateProvider,
        reason: 'catalog-only',
        catalog_model_id: 'openai/gpt-5',
      }).detail
    ).toBe(
      'The Private provider a1b2c3d4e5 only serves Kilo catalog model IDs; request openai/gpt-5 instead.'
    );
    expect(
      describeStep({
        step: 'direct-byok-model',
        outcome: 'rejected',
        provider_id: privateProvider,
        reason: 'catalog-only',
        catalog_model_id: null,
      }).detail
    ).toBe('The Private provider a1b2c3d4e5 only serves Kilo catalog model IDs.');
  });

  test('does not call a private provider a key in the BYOK key step', () => {
    expect(
      describeStep({
        step: 'byok-key',
        outcome: 'selected',
        route: 'direct-byok',
        provider_id: privateProvider,
      }).detail
    ).toBe('Served with the Private provider a1b2c3d4e5.');
  });

  test('says a private provider candidate is disabled rather than its key', () => {
    expect(byokSkipReasonLabel('disabled', privateProvider)).toBe('Private provider disabled');
    expect(byokSkipReasonLabel('not-catalog-mode', privateProvider)).toBe(
      'Private provider serves this model under its own model ID'
    );
    expect(byokSkipReasonLabel('disabled', 'synthetic')).toBe('Key disabled');
    expect(byokSkipReasonLabel('unsupported-api-kind', privateProvider)).toBe(
      'Does not support this API'
    );
  });

  test('labels an unusable credential for a key and a private provider alike', () => {
    expect(byokSkipReasonLabel('unusable-credential', 'synthetic')).toBe('Credential unusable');
    expect(byokSkipReasonLabel('unusable-credential', privateProvider)).toBe('Credential unusable');
  });

  test.each([
    ['byok-private-provider-unavailable', 'Rejected: the private provider is unavailable'],
    [
      'direct-byok-catalog-only',
      'Rejected: the key or private provider only serves Kilo catalog model IDs',
    ],
  ])('labels the %s result', (kind, label) => {
    expect(rejectedResultLabel({ kind })).toBe(label);
  });
});

describe('describeStep for the ChatGPT connection', () => {
  test.each([
    ['disabled', 'The ChatGPT connection is turned off or must be reconnected.'],
    ['unavailable', 'No ChatGPT connection is available.'],
  ])('describes a skipped step with reason %s', (reason, detail) => {
    expect(describeStep({ step: 'chatgpt', outcome: 'skipped', reason })).toEqual({
      title: 'ChatGPT connection',
      detail,
      tone: 'skipped',
    });
  });
});

describe('describeStep for the ChatGPT connection skipped for the fallback reasons', () => {
  test.each([
    ['reconnect', 'The ChatGPT connection must be reconnected.'],
    ['not-connected', 'The ChatGPT connection is not connected.'],
    ['refresh-failed', 'The ChatGPT connection could not be refreshed.'],
    ['connector-gone', 'The account that connected the ChatGPT connection is gone.'],
    ['model-list-unavailable', 'Kilo could not check whether ChatGPT supports this model.'],
    ['unsupported-api-kind', 'ChatGPT connections require the Responses API.'],
  ])('describes a skipped step with reason %s', (reason, detail) => {
    expect(describeStep({ step: 'chatgpt', outcome: 'skipped', reason }).detail).toBe(detail);
  });
});

describe('describeStep for a skipped provider model ID key', () => {
  test.each([
    ['no-key', 'No Synthetic key is configured.'],
    ['disabled', 'The Synthetic key is disabled.'],
    ['unreadable-credential', "The Synthetic key's credentials could not be decrypted."],
  ])('describes reason %s', (reason, detail) => {
    expect(
      describeStep({
        step: 'direct-byok-model',
        outcome: 'skipped',
        provider_id: 'synthetic',
        reason,
      }).detail
    ).toBe(detail);
  });
});

describe('describeStep for the Kilo credits fallback', () => {
  const reasons = [
    { route: 'byok-key', provider_id: 'openai', reason: 'unreadable-credential' },
    { route: 'chatgpt', reason: 'refresh-failed' },
  ];
  const cause =
    'BYOK could not serve this request: The OpenAI API key could not be decrypted; The ChatGPT connection could not be refreshed.';

  test('says the request continued on Kilo credits when falling back is on', () => {
    expect(
      describeStep(
        { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
        { ownerType: 'organization' }
      )
    ).toEqual({
      title: 'Kilo credits fallback',
      detail: `${cause} The organization allows falling back to Kilo credits, so it continued on Kilo's route.`,
      tone: 'info',
    });
  });

  test.each([
    ['user', 'Your account allows', 'is off for your account'],
    ['organization', 'The organization allows', 'is off for this organization'],
    [null, "The owner's setting allows", "is off in the owner's settings"],
    [undefined, "The owner's setting allows", "is off in the owner's settings"],
    ['anonymous', "The owner's setting allows", "is off in the owner's settings"],
  ])('names the setting of owner type %s', (ownerType, allows, off) => {
    const step = { step: 'kilo-credits-fallback', reasons };
    expect(describeStep({ ...step, outcome: 'fell-back' }, { ownerType }).detail).toContain(
      `${allows} falling back to Kilo credits, so it continued`
    );
    expect(describeStep({ ...step, outcome: 'refused' }, { ownerType }).detail).toContain(
      `Falling back to Kilo credits ${off}, so the request failed`
    );
  });

  test('says an auto model always falls back to Kilo credits', () => {
    expect(
      describeStep(
        { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
        { fallbackSource: 'auto-model' }
      )
    ).toEqual({
      title: 'Kilo credits fallback',
      detail: `${cause} The request names an auto model, which always falls back to Kilo credits, so it continued on Kilo's route.`,
      tone: 'info',
    });
  });

  test('keeps the setting wording for the setting source', () => {
    expect(
      describeStep(
        { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
        { fallbackSource: 'setting', ownerType: 'organization' }
      ).detail
    ).toContain('The organization allows falling back to Kilo credits');
  });

  test('says the request failed without Kilo credits when falling back is off', () => {
    expect(
      describeStep(
        { step: 'kilo-credits-fallback', outcome: 'refused', reasons },
        { ownerType: 'organization' }
      )
    ).toEqual({
      title: 'Kilo credits fallback',
      detail: `${cause} Falling back to Kilo credits is off for this organization, so the request failed and Kilo credits were not used.`,
      tone: 'rejected',
    });
  });

  test.each([
    [
      { route: 'byok-key', provider_id: 'anthropic', reason: 'provider-settings' },
      'The Anthropic key is excluded by provider settings',
    ],
    [
      { route: 'byok-key', provider_id: 'anthropic', reason: 'unsupported-api-kind' },
      'The Anthropic key does not support this API',
    ],
    [
      { route: 'byok-key', provider_id: 'anthropic', reason: 'unreadable-credential' },
      'The Anthropic key could not be decrypted',
    ],
    [
      { route: 'byok-key', provider_id: 'anthropic', reason: 'unusable-credential' },
      "The Anthropic key's credentials could not be used",
    ],
    [
      { route: 'direct-byok-model', provider_id: 'synthetic', reason: 'unreadable-credential' },
      'The Synthetic key could not be decrypted',
    ],
    [{ route: 'chatgpt', reason: 'not-connected' }, 'The ChatGPT connection is not connected'],
    [{ route: 'chatgpt', reason: 'reconnect' }, 'The ChatGPT connection must be reconnected'],
    [
      { route: 'chatgpt', reason: 'unreadable-credential' },
      'The ChatGPT connection could not be decrypted',
    ],
    [
      { route: 'chatgpt', reason: 'refresh-failed' },
      'The ChatGPT connection could not be refreshed',
    ],
    [
      { route: 'chatgpt', reason: 'connector-gone' },
      'The account that connected the ChatGPT connection is gone',
    ],
    [
      { route: 'chatgpt', reason: 'model-list-unavailable' },
      'Kilo could not check whether ChatGPT supports this model',
    ],
    [
      { route: 'chatgpt', reason: 'unsupported-api-kind' },
      'ChatGPT connections require the Responses API',
    ],
    [
      { route: 'claude-billing', reason: 'unavailable' },
      'The Claude organization link cannot bill',
    ],
    [
      { route: 'claude-billing', reason: 'reconnect' },
      'The Claude organization must be linked again',
    ],
    [{ route: 'new-route', reason: 'new-reason' }, 'new-route: new-reason'],
  ])('renders the reason %j in plain English', (reason, text) => {
    expect(
      describeStep({ step: 'kilo-credits-fallback', outcome: 'refused', reasons: [reason] }).detail
    ).toContain(`BYOK could not serve this request: ${text}. Falling back`);
  });

  test('omits the reasons when the record has none', () => {
    expect(
      describeStep({ step: 'kilo-credits-fallback', outcome: 'fell-back' }, { ownerType: 'user' })
        .detail
    ).toMatch(/^BYOK could not serve this request\. Your account allows/);
  });

  test('says the only BYOK key failed and the request fell back to Kilo credits', () => {
    expect(
      describeStep(
        { step: 'byok-key', outcome: 'selected', route: 'direct-byok', provider_id: 'anthropic' },
        { failedOver: 'kilo-credits' }
      ).detail
    ).toBe('Tried the Anthropic key first. It failed, so the request fell back to Kilo credits.');
  });
});

describe('rejectedResultLabel for the Kilo credits fallback', () => {
  test('labels the refused request', () => {
    expect(rejectedResultLabel({ kind: 'byok-kilo-credits-fallback-refused' })).toBe(
      'Rejected: BYOK could not serve the request and falling back to Kilo credits is off'
    );
  });
});

describe('kiloCreditsFallbackBecause', () => {
  test.each([
    ['auto-model', 'organization', 'auto models always fall back to Kilo credits'],
    ['auto-model', 'user', 'auto models always fall back to Kilo credits'],
    ['setting', 'organization', 'falling back is on for this organization'],
    ['setting', 'user', 'falling back is on for your account'],
    [undefined, 'organization', 'falling back is on for this organization'],
    [undefined, null, "falling back is on in the owner's settings"],
    ['setting', undefined, "falling back is on in the owner's settings"],
  ])('explains source %s for owner type %s', (source, ownerType, because) => {
    expect(kiloCreditsFallbackBecause(source, ownerType)).toBe(because);
  });
});

describe('failedRoutesBeforeFallback', () => {
  const failed = { byok_provider_ids: [], outcome: 'failed-over' };

  test.each([
    [[{ ...failed, provider_type: 'vercel' }], 'The BYOK key failed'],
    [[{ ...failed, provider_type: 'openai-chatgpt' }], 'The ChatGPT connection failed'],
    [[{ ...failed, provider_type: 'claude-billing' }], 'The Claude organization link failed'],
    [
      [
        { ...failed, provider_type: 'vercel' },
        { ...failed, provider_type: 'openrouter' },
      ],
      '2 BYOK keys failed',
    ],
    [
      [
        { ...failed, provider_type: 'openai-chatgpt' },
        { ...failed, provider_type: 'vercel' },
      ],
      '2 routes failed',
    ],
  ])('names the routes that failed before the Kilo credits fallback', (before, label) => {
    expect(
      failedRoutesBeforeFallback([
        ...before,
        {
          provider_type: 'openrouter',
          byok_provider_ids: [],
          outcome: 'served',
          kilo_credits_fallback: true,
        },
      ])
    ).toBe(label);
  });
});

describe('describeStep for a first route that failed upstream', () => {
  test.each([
    [
      'chatgpt',
      'openai-chatgpt',
      'kilo-credits',
      'Tried the ChatGPT connection first. It failed, so the request moved on to Kilo credits.',
    ],
    [
      'chatgpt',
      'openai-chatgpt',
      'byok-key',
      'Tried the ChatGPT connection first. It failed, so the request moved on to the next BYOK key.',
    ],
    [
      'claude-billing',
      'claude-billing',
      'kilo-credits',
      'Tried the linked Claude organization first. It failed, so the request moved on to Kilo credits.',
    ],
    [
      'claude-billing',
      'claude-billing',
      'none',
      'Tried the linked Claude organization first. It failed, and no other route took the request.',
    ],
  ] as const)('describes the selected %s step', (step, providerType, next, detail) => {
    expect(
      describeStep({ step, outcome: 'selected' }, { firstRouteFailure: { providerType, next } })
        .detail
    ).toBe(detail);
  });

  test('ignores a failure of the other subscription route', () => {
    expect(
      describeStep(
        { step: 'chatgpt', outcome: 'selected' },
        { firstRouteFailure: { providerType: 'claude-billing', next: 'kilo-credits' } }
      ).detail
    ).toBe('Served by the ChatGPT connection.');
  });
});

describe('firstRouteFailureOf', () => {
  const attempt = (providerType: string, outcome: string, extra = {}) => ({
    provider_type: providerType,
    byok_provider_ids: [],
    outcome,
    ...extra,
  });

  test.each([
    [
      [
        attempt('openai-chatgpt', 'failed-over'),
        attempt('openrouter', 'served', { kilo_credits_fallback: true }),
      ],
      { providerType: 'openai-chatgpt', next: 'kilo-credits' },
    ],
    [
      [
        attempt('claude-billing', 'failed-over'),
        attempt('openrouter', 'served', { byok_provider_ids: ['openrouter'] }),
      ],
      { providerType: 'claude-billing', next: 'byok-key' },
    ],
    [[attempt('openai-chatgpt', 'failed')], { providerType: 'openai-chatgpt', next: 'none' }],
    [[attempt('openai-chatgpt', 'served')], null],
    [[attempt('vercel', 'failed-over', { byok_provider_ids: ['openai'] })], null],
    [[], null],
  ])('reads %j', (attempts, expected) => {
    expect(firstRouteFailureOf(attempts)).toEqual(expected);
  });
});

describe('resultOfFinalAttempt after a failed subscription route', () => {
  test('bills the owner key that took over from a failed ChatGPT connection', () => {
    expect(
      describeResult(
        resultOfFinalAttempt(
          {
            kind: 'provider',
            route: 'chatgpt',
            provider_type: 'openai-chatgpt',
            byok_provider_ids: [],
            payer: 'chatgpt-subscription',
            is_free: false,
          },
          {
            provider_type: 'openrouter',
            byok_provider_ids: ['openrouter'],
            outcome: 'served',
          }
        )
      )
    ).toEqual({ title: 'Sent to OpenRouter', paidBy: 'OpenRouter key' });
  });
});

describe('resultOfFinalAttempt', () => {
  const byokResult: RequestLogRoutingResult = {
    kind: 'provider',
    route: 'direct-byok',
    provider_type: 'direct-byok',
    byok_provider_ids: ['anthropic'],
    payer: 'owner-byok-key',
    is_free: false,
  };

  test('bills Kilo credits for an attempt that ran on Kilo as the fallback', () => {
    expect(
      describeResult(
        resultOfFinalAttempt(byokResult, {
          provider_type: 'openrouter',
          byok_provider_ids: [],
          outcome: 'served',
          kilo_credits_fallback: true,
        })
      )
    ).toEqual({ title: 'Sent to OpenRouter', paidBy: 'Kilo credits' });
  });

  test('keeps the BYOK payer for a failover to another key', () => {
    expect(
      describeResult(
        resultOfFinalAttempt(byokResult, {
          provider_type: 'openrouter',
          byok_provider_ids: ['openrouter'],
          outcome: 'served',
        })
      )
    ).toEqual({ title: 'Sent to OpenRouter', paidBy: 'OpenRouter key' });
  });
});

describe('describeResult', () => {
  test('names the private provider and its payer', () => {
    expect(
      describeResult({
        kind: 'provider',
        route: 'direct-byok-model',
        provider_type: 'direct-byok',
        byok_provider_ids: ['private-a1b2c3d4e5'],
        payer: 'owner-byok-key',
        is_free: false,
      })
    ).toEqual({
      title: 'Sent to Private provider a1b2c3d4e5',
      paidBy: 'Private provider a1b2c3d4e5',
    });
  });

  test('names the direct BYOK provider and its key as payer', () => {
    expect(
      describeResult({
        kind: 'provider',
        route: 'direct-byok',
        provider_type: 'direct-byok',
        byok_provider_ids: ['zai-coding'],
        payer: 'owner-byok-key',
        is_free: false,
      })
    ).toEqual({
      title: 'Sent to Z.ai Coding Plan',
      paidBy: 'Z.ai Coding Plan key',
    });
  });

  test.each([
    [false, 'Kilo credits'],
    [true, 'Free'],
  ])('bills a promotional model with is_free %s to %s', (isFree, paidBy) => {
    expect(
      describeResult({
        kind: 'provider',
        route: 'custom-llm',
        provider_type: 'custom-public',
        byok_provider_ids: [],
        payer: 'custom-llm-credential',
        is_free: isFree,
      })
    ).toEqual({ title: "Sent to the promotional model's provider", paidBy });
  });
});

describe('describeResult for a partner', () => {
  const partnerResult: RequestLogRoutingResult = {
    kind: 'provider',
    route: 'kilo',
    provider_type: 'partner',
    byok_provider_ids: [],
    payer: 'kilo',
    is_free: false,
  };

  test('names the partner from its inference provider and bills Kilo credits', () => {
    expect(describeResult(partnerResult, 'mistral')).toEqual({
      title: 'Sent to Mistral',
      paidBy: 'Kilo credits',
    });
  });

  test('falls back to a generic label when the partner is not recorded', () => {
    expect(describeResult(partnerResult)).toEqual({
      title: 'Sent to the direct provider',
      paidBy: 'Kilo credits',
    });
  });
});

describe('describeUnsentResult', () => {
  const kiloResult = {
    kind: 'provider',
    route: 'kilo',
    provider_type: 'openrouter',
    byok_provider_ids: [],
    payer: 'kilo',
    is_free: false,
  };

  test.each([
    ['enkrypt-block', 'Not sent: blocked by the Enkrypt input guardrail'],
    ['enkrypt-unavailable', 'Not sent: the Enkrypt input guardrail was unavailable'],
    ['rejected-before-guardrail', 'Not sent: rejected before the Enkrypt input guardrail verdict'],
  ] as const)('names %s as the reason and the provider Kilo selected', (reason, title) => {
    expect(describeUnsentResult(kiloResult, reason)).toEqual({
      title,
      detail: 'Would have been sent to OpenRouter.',
    });
  });

  test('names the direct BYOK provider that would have served', () => {
    expect(
      describeUnsentResult(
        {
          kind: 'provider',
          route: 'direct-byok',
          provider_type: 'direct-byok',
          byok_provider_ids: ['zai-coding'],
          payer: 'owner-byok-key',
          is_free: false,
        },
        'enkrypt-block'
      ).detail
    ).toBe('Would have been sent to Z.ai Coding Plan.');
  });

  test('names the private provider that would have served', () => {
    expect(
      describeUnsentResult(
        {
          kind: 'provider',
          route: 'direct-byok',
          provider_type: 'direct-byok',
          byok_provider_ids: ['private-a1b2c3d4e5'],
          payer: 'owner-byok-key',
          is_free: false,
        },
        'enkrypt-block'
      ).detail
    ).toBe('Would have been sent to Private provider a1b2c3d4e5.');
  });

  test('omits the detail when the provider was not recorded', () => {
    expect(describeUnsentResult({ kind: 'provider' }, 'enkrypt-block')).toEqual({
      title: 'Not sent: blocked by the Enkrypt input guardrail',
      detail: null,
    });
  });
});

describe('gatewayName', () => {
  test('names only OpenRouter and Vercel AI Gateway', () => {
    expect(gatewayName('openrouter')).toBe('OpenRouter');
    expect(gatewayName('vercel')).toBe('Vercel AI Gateway');
    expect(gatewayName('zai-coding')).toBeNull();
    expect(gatewayName('claude-billing')).toBeNull();
  });
});
