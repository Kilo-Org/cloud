import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import type {
  RequestLogByokFailoverAttempt,
  RequestLogRoutingDetails,
} from '@/lib/request-logs/routing-details';
import type { RoutingSections as RoutingSectionsComponent } from './RequestLogDetailsSheet';

let RoutingSections: typeof RoutingSectionsComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ RoutingSections } = await import('./RequestLogDetailsSheet'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

function routing(attempts: RequestLogByokFailoverAttempt[]): RequestLogRoutingDetails {
  return {
    requested_model: 'openai/gpt-5',
    api_kind: 'chat_completions',
    owner_type: 'user',
    steps: [{ step: 'byok-key', outcome: 'selected', route: 'vercel-byok', provider_id: 'openai' }],
    byok_candidates: [
      { route: 'vercel-byok', provider_id: 'openai', route_order: 0, outcome: 'selected' },
      { route: 'gateway-byok', provider_id: 'openrouter', route_order: 1, outcome: 'unreached' },
    ],
    result: {
      kind: 'provider',
      route: 'vercel-byok',
      provider_type: 'vercel',
      byok_provider_ids: ['openai'],
      payer: 'owner-byok-key',
      is_free: false,
    },
    enkrypt: null,
    enkrypt_output: null,
    byok_failover_attempts: attempts,
  };
}

function render(details: RequestLogRoutingDetails) {
  const html = renderToStaticMarkup(
    createElement(RoutingSections, { metadata: { status: 'available', routing: details } })
  );
  return parseHTML(`<html><body>${html}</body></html>`).document;
}

function candidateRows(document: Document) {
  return [...document.querySelectorAll('[aria-label="BYOK keys in route order"] li')].map(
    row => row.textContent
  );
}

const openAiFailed: RequestLogByokFailoverAttempt = {
  provider_type: 'vercel',
  byok_provider_ids: ['openai'],
  status: 429,
  error_code: 'insufficient_quota',
  duration_ms: 412,
  outcome: 'failed-over',
};

describe('RoutingSections BYOK failover', () => {
  it('shows no failover section when the first key served the request', () => {
    const document = render(routing([]));

    expect(document.querySelector('[aria-label="BYOK failover attempts"]')).toBeNull();
    expect(document.body.textContent).toContain('Served with the OpenAI API key');
  });

  it('reports the key that served the request after failover', () => {
    const document = render(
      routing([
        openAiFailed,
        {
          provider_type: 'openrouter',
          byok_provider_ids: ['openrouter'],
          status: 200,
          duration_ms: 1_200,
          outcome: 'served',
        },
      ])
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain('Tried the OpenAI API key through Vercel AI Gateway first');
    expect(text).toContain('Sent to OpenRouter');
    expect(text).toContain('The BYOK key failed before this attempt');
    expect(candidateRows(document)).toEqual([
      expect.stringContaining('Failed'),
      expect.stringContaining('Selected'),
    ]);
    const attempts = [...document.querySelectorAll('[aria-label="BYOK failover attempts"] li')].map(
      row => row.textContent
    );
    expect(attempts).toEqual([
      expect.stringMatching(/HTTP 429.*insufficient_quota/),
      expect.stringContaining('HTTP 200'),
    ]);
  });

  it('says every key failed when the last attempt failed too', () => {
    const document = render(
      routing([
        openAiFailed,
        {
          provider_type: 'openrouter',
          byok_provider_ids: ['openrouter'],
          status: 503,
          error_code: 'upstream_disconnect',
          duration_ms: 30_000,
          outcome: 'failed',
          stop_reason: 'no-keys-left',
        },
      ])
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain('Every BYOK key that could serve the request failed');
    expect(text).toContain('Kilo credits were not used');
    expect(text).not.toContain('Sent to');
    expect(candidateRows(document)).toEqual([
      expect.stringContaining('Failed'),
      expect.stringContaining('Failed'),
    ]);
  });

  it.each([
    ['budget-exhausted', 'BYOK failover ran out of time'],
    ['client-disconnected', 'The client disconnected during BYOK failover'],
    ['model-unavailable', 'BYOK failover reached a gateway that does not list this model'],
  ])('does not claim every key failed when failover stopped because of %s', (stopReason, title) => {
    const text =
      render(
        routing([openAiFailed, { ...openAiFailed, outcome: 'failed', stop_reason: stopReason }])
      ).body.textContent ?? '';

    expect(text).toContain(title);
    expect(text).not.toContain('Every BYOK key');
  });

  it('does not say the Vercel AI Gateway key went through Vercel AI Gateway', () => {
    const document = render(
      routing([
        openAiFailed,
        {
          provider_type: 'vercel',
          byok_provider_ids: ['vercel-ai-gateway'],
          status: 200,
          duration_ms: 700,
          outcome: 'served',
        },
      ])
    );

    const attempts = [...document.querySelectorAll('[aria-label="BYOK failover attempts"] li')].map(
      row => row.textContent ?? ''
    );
    expect(attempts[0]).toContain('via Vercel AI Gateway');
    expect(attempts[1]).not.toContain('via Vercel AI Gateway');
  });
});

describe('RoutingSections private providers', () => {
  const privateProviderId = 'private-a1b2c3d4e5';

  function privateProviderRouting(
    overrides: Partial<RequestLogRoutingDetails>,
    attempts: RequestLogByokFailoverAttempt[] = []
  ): RequestLogRoutingDetails {
    return {
      ...routing(attempts),
      requested_model: `${privateProviderId}/my-model`,
      steps: [{ step: 'direct-byok-model', outcome: 'selected', provider_id: privateProviderId }],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route: 'direct-byok-model',
        provider_type: 'direct-byok',
        byok_provider_ids: [privateProviderId],
        payer: 'owner-byok-key',
        is_free: false,
      },
      ...overrides,
    };
  }

  it('shows the private provider that served a private provider model ID', () => {
    const text = render(privateProviderRouting({})).body.textContent ?? '';

    expect(text).toContain('Private provider model ID');
    expect(text).toContain('Served with the Private provider a1b2c3d4e5.');
    expect(text).toContain('Sent to Private provider a1b2c3d4e5');
    expect(text).toContain('Paid by: Private provider a1b2c3d4e5');
    expect(text).not.toMatch(/custom/i);
  });

  it('shows why a private provider model ID was rejected', () => {
    const text =
      render(
        privateProviderRouting({
          steps: [
            {
              step: 'direct-byok-model',
              outcome: 'rejected',
              provider_id: privateProviderId,
              reason: 'disabled',
            },
          ],
          result: { kind: 'byok-private-provider-unavailable' },
        })
      ).body.textContent ?? '';

    expect(text).toContain('The Private provider a1b2c3d4e5 is disabled.');
    expect(text).toContain('Rejected: the private provider is unavailable');
  });

  it('names private provider candidates and their skip reason', () => {
    const document = render(
      privateProviderRouting({
        steps: [
          { step: 'byok-key', outcome: 'selected', route: 'vercel-byok', provider_id: 'openai' },
        ],
        byok_candidates: [
          {
            route: 'direct-byok',
            provider_id: privateProviderId,
            route_order: 0,
            outcome: 'skipped',
            reason: 'disabled',
          },
          { route: 'vercel-byok', provider_id: 'openai', route_order: 1, outcome: 'selected' },
        ],
        result: {
          kind: 'provider',
          route: 'vercel-byok',
          provider_type: 'vercel',
          byok_provider_ids: ['openai'],
          payer: 'owner-byok-key',
          is_free: false,
        },
      })
    );

    expect(candidateRows(document)).toEqual([
      expect.stringContaining('Private provider a1b2c3d4e5Skipped'),
      expect.stringContaining('OpenAI API keyvia Vercel AI GatewaySelected'),
    ]);
    expect(candidateRows(document)[0]).toContain('Private provider disabled');
  });

  it('labels a candidate skipped for an unusable credential', () => {
    const document = render(
      privateProviderRouting({
        byok_candidates: [
          {
            route: 'direct-byok',
            provider_id: privateProviderId,
            route_order: 0,
            outcome: 'skipped',
            reason: 'unusable-credential',
          },
        ],
      })
    );

    expect(candidateRows(document)[0]).toContain('Credential unusable');
  });

  it('names a private provider that failed over to the next key', () => {
    const document = render(
      privateProviderRouting({}, [
        {
          provider_type: 'direct-byok',
          byok_provider_ids: [privateProviderId],
          status: 502,
          duration_ms: 300,
          outcome: 'failed-over',
        },
        {
          provider_type: 'openrouter',
          byok_provider_ids: ['openrouter'],
          status: 200,
          duration_ms: 900,
          outcome: 'served',
        },
      ])
    );

    const attempts = [...document.querySelectorAll('[aria-label="BYOK failover attempts"] li')].map(
      row => row.textContent ?? ''
    );
    expect(attempts[0]).toContain('Private provider a1b2c3d4e5');
    expect(attempts[0]).not.toContain('via Vercel AI Gateway');
    expect(document.body.textContent).toContain('Sent to OpenRouter');
  });
});

function partnerRouting(attempts: RequestLogByokFailoverAttempt[]): RequestLogRoutingDetails {
  return {
    ...routing(attempts),
    requested_model: 'deepseek/deepseek-v4.1-flash-1017',
    steps: [
      {
        step: 'kilo',
        outcome: 'selected',
        gateway: 'vercel',
        bounded_spending: false,
        kilo_ignored_providers: [],
        partner_inference_provider: 'mistral',
      },
    ],
    byok_candidates: [],
    result: {
      kind: 'provider',
      route: 'kilo',
      provider_type: 'partner',
      byok_provider_ids: [],
      payer: 'kilo',
      is_free: false,
    },
  };
}

const partnerFailed: RequestLogByokFailoverAttempt = {
  provider_type: 'partner',
  byok_provider_ids: [],
  status: 400,
  error_code: '3051',
  duration_ms: 205,
  outcome: 'failed-over',
};

describe('RoutingSections partner fallback', () => {
  it('reports the gateway that served the request after the partner failed', () => {
    const document = render(
      partnerRouting([
        partnerFailed,
        {
          provider_type: 'vercel',
          byok_provider_ids: [],
          status: 200,
          duration_ms: 926,
          outcome: 'served',
        },
      ])
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain(
      'with Mistral as the direct provider and Vercel AI Gateway as the fallback'
    );
    expect(text).toContain('Sent to Vercel AI Gateway');
    expect(text).toContain('Paid by: Kilo credits');
    expect(text).toContain('Mistral failed before this attempt');
    expect(text).toContain('Provider fallback');
    expect(text).toContain('Mistral returned an error, so Kilo sent the request');
    expect(text).not.toMatch(/partner/i);
    expect(text).not.toContain('BYOK failover');
    expect(text).not.toContain('Failover never uses Kilo credits');
    const attempts = [
      ...document.querySelectorAll('[aria-label="Provider fallback attempts"] li'),
    ].map(row => row.textContent);
    expect(attempts).toEqual([
      expect.stringMatching(/Mistral.*Failed, fell back.*HTTP 400/),
      expect.stringMatching(/Vercel AI Gateway.*Served.*HTTP 200/),
    ]);
  });

  it('says both the partner and the gateway failed when the gateway failed too', () => {
    const document = render(
      partnerRouting([
        partnerFailed,
        {
          provider_type: 'vercel',
          byok_provider_ids: [],
          status: 503,
          duration_ms: 30_000,
          outcome: 'failed',
          stop_reason: 'no-keys-left',
        },
      ])
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain('Mistral and the Kilo gateway both failed');
    expect(text).toContain('the gateway failed too, so nothing was served.');
    expect(text).not.toContain('only the attempt that served is charged');
    expect(text).not.toContain('Kilo credits were not used');
    expect(text).not.toContain('Every BYOK key');
  });

  it.each([
    ['invalid-credentials', false],
    ['provider-settings', true],
  ])('renders a partner step skipped for %s: %s', (reason, rendered) => {
    const base = partnerRouting([]);
    const document = render({
      ...base,
      steps: [
        { step: 'partner', outcome: 'skipped', partner_inference_provider: 'mistral', reason },
        ...base.steps,
      ],
    });

    const steps = [...document.querySelectorAll('[aria-label="Provider selection steps"] > li')];
    const text = document.body.textContent ?? '';
    expect(text.includes('Mistral was skipped')).toBe(rendered);
    expect(steps.some(step => step.textContent?.includes('Direct provider'))).toBe(rendered);
    expect(text).toContain('Kilo credits');
  });

  it('reports the partner that served the request without a fallback', () => {
    const text = render(partnerRouting([])).body.textContent ?? '';

    expect(text).toContain('Sent to Mistral');
    expect(text).not.toContain('Provider fallback');
  });
});

describe('RoutingSections Kilo credits fallback', () => {
  const kiloResult: RequestLogRoutingDetails['result'] = {
    kind: 'provider',
    route: 'kilo',
    provider_type: 'vercel',
    byok_provider_ids: [],
    payer: 'kilo',
    is_free: false,
  };
  const kiloStep = {
    step: 'kilo',
    outcome: 'selected',
    gateway: 'vercel',
    bounded_spending: false,
    kilo_ignored_providers: [],
  };
  const unreadableAnthropic = {
    route: 'byok-key',
    provider_id: 'anthropic',
    reason: 'unreadable-credential',
  };
  const unsupportedChatGptApiKind = { route: 'chatgpt', reason: 'unsupported-api-kind' };
  const chatGptUnsupportedApiKindStep = {
    step: 'chatgpt',
    outcome: 'skipped',
    reason: 'unsupported-api-kind',
  };

  function fallbackRouting(overrides: Partial<RequestLogRoutingDetails>): RequestLogRoutingDetails {
    return { ...routing([]), owner_type: 'organization', byok_candidates: [], ...overrides };
  }

  function organizationRouting(attempts: RequestLogByokFailoverAttempt[]) {
    return { ...routing(attempts), owner_type: 'organization' };
  }

  it('shows an older record without the setting as before', () => {
    const text = render(routing([])).body.textContent ?? '';

    expect(text).not.toContain('Kilo credits fallback');
    expect(text).not.toContain('Falling back to Kilo credits');
  });

  it('shows the routing-stage fallback and the Kilo route that served', () => {
    const document = render(
      fallbackRouting({
        byok_kilo_credits_fallback: true,
        steps: [
          { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons: [unreadableAnthropic] },
          kiloStep,
        ],
        result: kiloResult,
      })
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain('Kilo credits fallback');
    expect(text).toContain(
      "BYOK could not serve this request: The Anthropic key could not be decrypted. The organization allows falling back to Kilo credits, so it continued on Kilo's route."
    );
    expect(text).toContain('Sent to Vercel AI Gateway');
    expect(text).toContain('Paid by: Kilo credits');
    expect(document.querySelector('[aria-label="BYOK failover attempts"]')).toBeNull();
  });

  it.each([
    ['fell-back', true],
    ['refused', false],
  ] as const)('explains unavailable model metadata when fallback is %s', (outcome, enabled) => {
    const document = render(
      fallbackRouting({
        byok_kilo_credits_fallback: enabled,
        byok_candidates: [
          {
            route: 'vercel-byok',
            provider_id: 'openai',
            outcome: 'skipped',
            reason: 'metadata-unavailable',
          },
        ],
        steps: [
          { step: 'byok-key', outcome: 'skipped', reason: 'none-served' },
          {
            step: 'kilo-credits-fallback',
            outcome,
            reasons: [{ route: 'byok-key', provider_id: 'openai', reason: 'metadata-unavailable' }],
          },
          ...(enabled ? [kiloStep] : []),
        ],
        result: enabled ? kiloResult : { kind: 'byok-kilo-credits-fallback-refused' },
      })
    );
    expect(candidateRows(document)[0]).toContain(
      'Model availability could not be checked right now'
    );
    const text = document.body.textContent ?? '';

    expect(text).toContain(
      'Model availability could not be checked for the OpenAI API key right now'
    );
    expect(text).toContain(
      enabled
        ? 'The organization allows falling back to Kilo credits'
        : 'Falling back to Kilo credits is off for this organization'
    );
    expect(text).not.toContain('metadata-unavailable');
  });

  it('shows the routing-stage refusal as a rejected request', () => {
    const text =
      render(
        fallbackRouting({
          byok_kilo_credits_fallback: false,
          steps: [
            {
              step: 'kilo-credits-fallback',
              outcome: 'refused',
              reasons: [{ route: 'chatgpt', reason: 'not-connected' }],
            },
          ],
          result: { kind: 'byok-kilo-credits-fallback-refused' },
        })
      ).body.textContent ?? '';

    expect(text).toContain(
      'The ChatGPT connection is not connected. Falling back to Kilo credits is off for this organization, so the request failed and Kilo credits were not used.'
    );
    expect(text).toContain(
      'Rejected: BYOK could not serve the request and falling back to Kilo credits is off'
    );
    expect(text).not.toContain('Sent to');
  });

  it.each([
    ['fell-back', true],
    ['refused', false],
  ] as const)(
    'explains the ChatGPT API mismatch in the step and %s fallback',
    (outcome, enabled) => {
      const document = render(
        fallbackRouting({
          api_kind: 'chat_completions',
          byok_kilo_credits_fallback: enabled,
          steps: [
            chatGptUnsupportedApiKindStep,
            { step: 'kilo-credits-fallback', outcome, reasons: [unsupportedChatGptApiKind] },
            ...(outcome === 'fell-back' ? [kiloStep] : []),
          ],
          result:
            outcome === 'fell-back' ? kiloResult : { kind: 'byok-kilo-credits-fallback-refused' },
        })
      );
      const [chatGptStep, fallbackStep] = document.querySelectorAll(
        '[aria-label="Provider selection steps"] li'
      );
      const mismatch = 'ChatGPT connections require the Responses API.';
      expect(chatGptStep.textContent).toContain(mismatch);
      expect(fallbackStep.textContent).toContain(`BYOK could not serve this request: ${mismatch}`);
      expect(fallbackStep?.textContent).toContain(
        outcome === 'fell-back'
          ? "The organization allows falling back to Kilo credits, so it continued on Kilo's route."
          : 'Falling back to Kilo credits is off for this organization, so the request failed and Kilo credits were not used.'
      );
    }
  );

  it('shows a refusal that ends in an existing hard-failure result', () => {
    const text =
      render(
        fallbackRouting({
          byok_kilo_credits_fallback: false,
          steps: [
            {
              step: 'kilo-credits-fallback',
              outcome: 'refused',
              reasons: [{ route: 'chatgpt', reason: 'reconnect' }],
            },
          ],
          result: { kind: 'chatgpt-reconnect' },
        })
      ).body.textContent ?? '';

    expect(text).toContain('The ChatGPT connection must be reconnected. Falling back');
    expect(text).toContain('Rejected: the ChatGPT connection must be reconnected');
  });

  const byokFailed: RequestLogByokFailoverAttempt = {
    provider_type: 'vercel',
    byok_provider_ids: ['openai'],
    status: 429,
    error_code: 'insufficient_quota',
    duration_ms: 412,
    outcome: 'failed-over',
  };
  const kiloServed: RequestLogByokFailoverAttempt = {
    provider_type: 'openrouter',
    byok_provider_ids: [],
    status: 200,
    duration_ms: 1_100,
    outcome: 'served',
    kilo_credits_fallback: true,
  };

  it('reports the upstream-stage fallback as paid with Kilo credits', () => {
    const document = render({
      ...organizationRouting([byokFailed, kiloServed]),
      byok_kilo_credits_fallback: true,
    });

    const text = document.body.textContent ?? '';
    expect(text).toContain('Sent to OpenRouter');
    expect(text).toContain('Paid by: Kilo credits');
    expect(text).not.toContain('Paid by: OpenRouter');
    expect(text).toContain(
      'The BYOK key failed before this attempt, so the request fell back to Kilo credits because falling back is on for this organization.'
    );
    expect(text).toContain(
      'Tried the OpenAI API key through Vercel AI Gateway first. It failed, so the request fell back to Kilo credits.'
    );
    expect(text).toContain('Every configured route failed, so Kilo then fell back to Kilo credits');
    expect(text).toContain('Only the attempt that served is charged.');
    expect(text).not.toContain('Failover never uses Kilo credits');
    const attempts = [...document.querySelectorAll('[aria-label="BYOK failover attempts"] li')].map(
      row => row.textContent ?? ''
    );
    expect(attempts[0]).toContain('Failed, fell back to Kilo credits');
    expect(attempts[1]).toMatch(/Kilo credits fallback.*via OpenRouter.*Served.*HTTP 200/);
    expect(attempts[1]).not.toContain('BYOK key');
  });

  it('says the Kilo credits fallback failed too when its attempt failed', () => {
    const text =
      render({
        ...organizationRouting([byokFailed, { ...kiloServed, outcome: 'failed', status: 503 }]),
        byok_kilo_credits_fallback: true,
      }).body.textContent ?? '';

    expect(text).toContain('Every configured route and the Kilo credits fallback failed');
    expect(text).toContain('The Kilo credits fallback failed too, so nothing was served.');
    expect(text).not.toContain('Only the attempt that served is charged');
    expect(text).not.toContain('Kilo credits were not used');
  });

  it('says falling back is off when every BYOK key failed', () => {
    const text =
      render({
        ...organizationRouting([
          byokFailed,
          { ...byokFailed, byok_provider_ids: ['openrouter'], outcome: 'failed' },
        ]),
        byok_kilo_credits_fallback: false,
      }).body.textContent ?? '';

    expect(text).toContain(
      'Kilo credits were not used. Falling back to Kilo credits is off for this organization.'
    );
    expect(text).toContain('Failover never uses Kilo credits, because falling back');
  });

  it('does not mention the setting in the result of an older record that failed', () => {
    const text =
      render(routing([byokFailed, { ...byokFailed, outcome: 'failed' }])).body.textContent ?? '';

    expect(text).toContain('Kilo credits were not used. See BYOK failover.');
    expect(text).toContain('Failover never uses Kilo credits.');
  });

  it('says an auto model always falls back at the routing stage', () => {
    const text =
      render(
        fallbackRouting({
          byok_kilo_credits_fallback: true,
          byok_kilo_credits_fallback_source: 'auto-model',
          steps: [
            {
              step: 'kilo-credits-fallback',
              outcome: 'fell-back',
              reasons: [{ route: 'chatgpt', reason: 'refresh-failed' }],
            },
            kiloStep,
          ],
          result: kiloResult,
        })
      ).body.textContent ?? '';

    expect(text).toContain(
      "The request names an auto model, which always falls back to Kilo credits, so it continued on Kilo's route."
    );
    expect(text).not.toContain('The organization allows falling back');
    expect(text).toContain('Paid by: Kilo credits');
  });

  it('says an auto model always falls back after the BYOK route failed upstream', () => {
    const document = render({
      ...organizationRouting([byokFailed, kiloServed]),
      byok_kilo_credits_fallback: true,
      byok_kilo_credits_fallback_source: 'auto-model',
    });

    const text = document.body.textContent ?? '';
    expect(text).toContain(
      'so the request fell back to Kilo credits because auto models always fall back to Kilo credits.'
    );
    expect(text).toContain(
      'Every configured route failed, so Kilo then fell back to Kilo credits because auto models always fall back to Kilo credits.'
    );
    expect(text).not.toContain('falling back is on for this organization');
  });

  it('says an auto model always falls back when the Kilo attempt failed too', () => {
    const text =
      render({
        ...organizationRouting([byokFailed, { ...kiloServed, outcome: 'failed', status: 503 }]),
        byok_kilo_credits_fallback: true,
        byok_kilo_credits_fallback_source: 'auto-model',
      }).body.textContent ?? '';

    expect(text).toContain('because auto models always fall back to Kilo credits.');
    expect(text).not.toContain('falling back is on for this organization');
  });

  it('keeps the setting wording for the setting source', () => {
    const text =
      render({
        ...organizationRouting([byokFailed, kiloServed]),
        byok_kilo_credits_fallback: true,
        byok_kilo_credits_fallback_source: 'setting',
      }).body.textContent ?? '';

    expect(text).toContain('because falling back is on for this organization');
    expect(text).not.toContain('auto models');
  });

  it('says an auto model falls back even when this request did not use it', () => {
    const text =
      render({
        ...organizationRouting([
          byokFailed,
          { ...byokFailed, outcome: 'failed', stop_reason: 'budget-exhausted' },
        ]),
        byok_kilo_credits_fallback: true,
        byok_kilo_credits_fallback_source: 'auto-model',
      }).body.textContent ?? '';

    expect(text).toContain(
      'Auto models always fall back to Kilo credits, but this request did not use it.'
    );
  });

  it('names the account instead of the organization on a personal record', () => {
    const text =
      render({
        ...routing([byokFailed, kiloServed]),
        owner_type: 'user',
        byok_kilo_credits_fallback: true,
        byok_kilo_credits_fallback_source: 'setting',
        steps: [
          {
            step: 'kilo-credits-fallback',
            outcome: 'fell-back',
            reasons: [{ route: 'chatgpt', reason: 'refresh-failed' }],
          },
        ],
      }).body.textContent ?? '';

    expect(text).toContain('Your account allows falling back to Kilo credits');
    expect(text).toContain('because falling back is on for your account');
    expect(text).not.toContain('organization');
  });

  it('names the account for a personal request that was refused or failed with falling back off', () => {
    const refused =
      render(
        fallbackRouting({
          owner_type: 'user',
          byok_kilo_credits_fallback: false,
          steps: [
            {
              step: 'kilo-credits-fallback',
              outcome: 'refused',
              reasons: [{ route: 'chatgpt', reason: 'not-connected' }],
            },
          ],
          result: { kind: 'byok-kilo-credits-fallback-refused' },
        })
      ).body.textContent ?? '';
    const failed =
      render({
        ...routing([byokFailed, { ...byokFailed, outcome: 'failed' }]),
        byok_kilo_credits_fallback: false,
      }).body.textContent ?? '';

    expect(refused).toContain('Falling back to Kilo credits is off for your account');
    expect(failed).toContain('Falling back to Kilo credits is off for your account.');
    expect(failed).toContain('because falling back to Kilo credits is off for your account.');
    expect(`${refused} ${failed}`).not.toContain('this organization');
  });

  it('uses neutral wording when the record has no owner type', () => {
    const text =
      render({
        ...routing([byokFailed, kiloServed]),
        owner_type: null,
        byok_kilo_credits_fallback: true,
      }).body.textContent ?? '';

    expect(text).toContain("because falling back is on in the owner's settings");
    expect(text).not.toContain('this organization');
    expect(text).not.toContain('your account');
  });

  const chatGptFailed: RequestLogByokFailoverAttempt = {
    provider_type: 'openai-chatgpt',
    byok_provider_ids: [],
    status: 401,
    error_code: 'token_expired',
    duration_ms: 230,
    outcome: 'failed-over',
  };

  const claudeFailed: RequestLogByokFailoverAttempt = {
    ...chatGptFailed,
    provider_type: 'claude-billing',
    status: 402,
    error_code: 'billing_error',
  };

  function subscriptionRouting(
    route: 'chatgpt' | 'claude-billing',
    attempts: RequestLogByokFailoverAttempt[]
  ): RequestLogRoutingDetails {
    const chatGpt = route === 'chatgpt';
    return {
      ...organizationRouting(attempts),
      steps: [{ step: route, outcome: 'selected' }],
      byok_candidates: [],
      result: {
        kind: 'provider',
        route,
        provider_type: chatGpt ? 'openai-chatgpt' : 'claude-billing',
        byok_provider_ids: [],
        payer: chatGpt ? 'chatgpt-subscription' : 'customer-claude-organization',
        is_free: false,
      },
    };
  }

  function stepTexts(document: Document) {
    return [...document.querySelectorAll('[aria-label="Provider selection steps"] > li')].map(
      step => step.textContent ?? ''
    );
  }

  it('does not call a failed ChatGPT connection a BYOK route before the Kilo fallback', () => {
    const document = render({
      ...subscriptionRouting('chatgpt', [chatGptFailed, kiloServed]),
      byok_kilo_credits_fallback: true,
    });

    const text = document.body.textContent ?? '';
    expect(stepTexts(document)[0]).toContain(
      'Tried the ChatGPT connection first. It failed, so the request moved on to Kilo credits.'
    );
    expect(text).not.toContain('Served by the ChatGPT connection');
    expect(text).toContain('Paid by: Kilo credits');
    expect(text).toContain(
      'The ChatGPT connection failed before this attempt, so the request fell back to Kilo credits'
    );
    expect(text).toContain('Every configured route failed, so Kilo then fell back');
    expect(text).not.toContain('BYOK route');
    expect(text).not.toContain('next BYOK key');
    const attempts = [...document.querySelectorAll('[aria-label="BYOK failover attempts"] li')].map(
      row => row.textContent ?? ''
    );
    expect(attempts[0]).toContain('ChatGPT connection');
    expect(attempts[0]).not.toContain('BYOK key');
    expect(attempts[1]).toContain('Kilo credits fallback');
  });

  it('names a failed Claude organization link in the failover list', () => {
    const attempts = [
      ...render({
        ...subscriptionRouting('claude-billing', [claudeFailed, kiloServed]),
        byok_kilo_credits_fallback: true,
      }).querySelectorAll('[aria-label="BYOK failover attempts"] li'),
    ].map(row => row.textContent ?? '');

    expect(attempts[0]).toContain('Claude organization');
    expect(attempts[0]).not.toContain('BYOK key');
  });

  it('does not say the Claude organization paid when the request moved on to Kilo credits', () => {
    const document = render({
      ...subscriptionRouting('claude-billing', [claudeFailed, kiloServed]),
      byok_kilo_credits_fallback: true,
    });

    expect(stepTexts(document)[0]).toContain(
      'Tried the linked Claude organization first. It failed, so the request moved on to Kilo credits.'
    );
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('Paid by the linked Claude organization');
    expect(text).toContain('Paid by: Kilo credits');
  });

  it('says the request moved on to the next BYOK key after a failed ChatGPT connection', () => {
    const document = render(
      subscriptionRouting('chatgpt', [
        chatGptFailed,
        {
          provider_type: 'openrouter',
          byok_provider_ids: ['openrouter'],
          status: 200,
          duration_ms: 900,
          outcome: 'served',
        },
      ])
    );

    const text = document.body.textContent ?? '';
    expect(stepTexts(document)[0]).toContain(
      'Tried the ChatGPT connection first. It failed, so the request moved on to the next BYOK key.'
    );
    expect(text).toContain('Sent to OpenRouter');
    expect(text).toContain('Paid by: OpenRouter key');
    expect(text).not.toContain('Paid by: ChatGPT account');
    expect(text).toContain('The ChatGPT connection failed before this attempt. See BYOK failover.');
    expect(text).not.toContain('BYOK key failed');
  });

  it('keeps the served wording when the ChatGPT connection served the request', () => {
    const text =
      render(
        subscriptionRouting('chatgpt', [
          { ...chatGptFailed, status: 200, error_code: undefined, outcome: 'served' },
        ])
      ).body.textContent ?? '';

    expect(text).toContain('Served by the ChatGPT connection.');
    expect(text).toContain('Paid by: ChatGPT account');
  });

  it('says nothing was served when the Kilo credits fallback attempt failed after ChatGPT', () => {
    const text =
      render({
        ...subscriptionRouting('chatgpt', [
          chatGptFailed,
          { ...kiloServed, outcome: 'failed', status: 503 },
        ]),
        byok_kilo_credits_fallback: true,
      }).body.textContent ?? '';

    expect(text).toContain('Every configured route and the Kilo credits fallback failed');
    expect(text).toContain('The Kilo credits fallback failed too, so nothing was served.');
    expect(text).not.toContain('Only the attempt that served is charged');
    expect(text).not.toContain('BYOK route');
  });
});
