import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as BYOKRoutingPreviewModule from './BYOKRoutingPreview';
import type { ByokRoutePreviewStep } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';

let BYOKRoutingPreview: typeof BYOKRoutingPreviewModule.BYOKRoutingPreview;
let describeRouteStep: typeof BYOKRoutingPreviewModule.describeRouteStep;
let failsAtStep: typeof BYOKRoutingPreviewModule.failsAtStep;
let isRoutingPreviewModelId: typeof BYOKRoutingPreviewModule.isRoutingPreviewModelId;

type SelectorListResult = {
  data?: { data: Array<Record<string, unknown>> };
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
};

const mockSelectorCalls: Array<{
  organizationId: string | undefined;
  enabled: unknown;
  audience: unknown;
  cacheOptions: unknown;
}> = [];
let mockSelectorResult: SelectorListResult = { isLoading: false, isFetching: false, error: null };
let mockPreviewError: Error | null = null;

const mockTrpc = {
  byok: {
    previewRouting: {
      queryOptions: (input: unknown) => ({ kind: 'preview', input }),
    },
  },
  models: {
    preferred: {
      queryOptions: () => ({ kind: 'preferred' }),
    },
  },
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { kind?: string }) => {
    if (options?.kind === 'preview') {
      return { data: undefined, isFetching: false, error: mockPreviewError };
    }
    return { data: undefined, isLoading: false, error: null };
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (
    organizationId: string | undefined,
    enabled?: boolean,
    audience?: unknown,
    cacheOptions?: unknown
  ) => {
    mockSelectorCalls.push({ organizationId, enabled, audience, cacheOptions });
    return mockSelectorResult;
  },
}));

jest.mock('@/components/shared/usePreferredModels', () => ({
  usePreferredModels: () => [],
}));

jest.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelFavorites: () => ({
    favorites: [],
    favoritesError: null,
    refetchFavorites: jest.fn(),
    addFavorite: jest.fn(),
    removeFavorite: jest.fn(),
  }),
}));

jest.mock('./ByokConnections', () => ({
  byokCardContentClass: '',
}));

jest.mock('@/components/ui/popover', () => {
  const R = jest.requireActual<typeof React>('react');
  const OpenContext = R.createContext<{ open: boolean; onOpenChange?: (value: boolean) => void }>({
    open: false,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (value: boolean) => void;
      children?: React.ReactNode;
    }) =>
      R.createElement(
        OpenContext.Provider,
        { value: { open: open === true, onOpenChange } },
        children
      ),
    PopoverTrigger: ({ asChild, children }: { asChild?: boolean; children?: React.ReactNode }) => {
      const context = R.useContext(OpenContext);
      if (!asChild) return children;
      const child = R.Children.only(children) as React.ReactElement<{
        onClick?: (event: unknown) => void;
      }>;
      return R.cloneElement(child, {
        onClick: (event: unknown) => {
          child.props.onClick?.(event);
          context.onOpenChange?.(!context.open);
        },
      });
    },
    PopoverContent: ({ children }: { children?: React.ReactNode }) => {
      const context = R.useContext(OpenContext);
      return context.open ? R.createElement('div', { 'data-popover-content': '' }, children) : null;
    },
  };
});

jest.mock('@/components/ui/button', () => {
  const R = jest.requireActual<typeof React>('react');
  const Button = R.forwardRef<
    HTMLButtonElement,
    React.ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: string;
      size?: string;
      asChild?: boolean;
    }
  >(({ variant: _variant, size: _size, asChild: _asChild, ...props }, ref) =>
    R.createElement('button', { ...props, ref })
  );
  Button.displayName = 'Button';
  return { Button };
});

jest.mock('@/components/ui/command', () => {
  const R = jest.requireActual<typeof React>('react');
  return {
    Command: ({ children }: { children?: React.ReactNode }) =>
      R.createElement('div', null, children),
    CommandInput: ({
      onValueChange: _onValueChange,
      placeholder,
    }: {
      onValueChange?: (value: string) => void;
      placeholder?: string;
    }) => R.createElement('input', { placeholder }),
    CommandList: R.forwardRef<HTMLDivElement, { children?: React.ReactNode }>(({ children }, ref) =>
      R.createElement('div', { ref }, children)
    ),
    CommandGroup: ({ children }: { children?: React.ReactNode }) =>
      R.createElement('div', null, children),
    CommandItem: ({
      onSelect: _onSelect,
      children,
    }: {
      onSelect?: () => void;
      children?: React.ReactNode;
    }) => R.createElement('div', null, children),
  };
});

jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children?: React.ReactNode }) => children,
  TooltipContent: ({ children }: { children?: React.ReactNode }) => children,
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.ComponentProps<'label'>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: (props: React.ComponentProps<'div'>) => createElement('div', props),
}));

jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => children,
  CardContent: ({ children }: { children?: React.ReactNode }) => children,
  CardDescription: ({ children }: { children?: React.ReactNode }) => children,
  CardHeader: ({ children }: { children?: React.ReactNode }) => children,
  CardTitle: ({ children }: { children?: React.ReactNode }) => children,
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => children,
}));

jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => children,
  SelectTrigger: ({ children }: { children?: React.ReactNode }) => children,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: React.ReactNode }) => children,
  SelectItem: ({ children }: { children?: React.ReactNode }) => children,
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

beforeAll(async () => {
  ({ BYOKRoutingPreview, describeRouteStep, failsAtStep, isRoutingPreviewModelId } =
    await import('./BYOKRoutingPreview'));
});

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

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

describe('BYOKRoutingPreview deferred model catalog', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    mockSelectorCalls.length = 0;
    mockSelectorResult = { isLoading: false, isFetching: false, error: null };
    mockPreviewError = null;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderPreview() {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(
        createElement(BYOKRoutingPreview, {
          organizationId: 'org-1',
          getProviderName,
        })
      );
      await Promise.resolve();
    });
    return container;
  }

  async function rerenderPreview() {
    await act(async () => {
      root?.render(
        createElement(BYOKRoutingPreview, {
          organizationId: 'org-1',
          getProviderName,
        })
      );
      await Promise.resolve();
    });
  }

  function modelTrigger() {
    const trigger = container.querySelector<HTMLButtonElement>('button[role="combobox"]');
    if (!trigger) throw new Error('model combobox trigger missing');
    return trigger;
  }

  it('defers the catalog fetch until picker intent and reuses bounded metadata cache', async () => {
    await renderPreview();

    expect(mockSelectorCalls.at(-1)).toEqual({
      organizationId: 'org-1',
      enabled: false,
      audience: 'member',
      cacheOptions: {
        staleTime: 15 * 60 * 1000,
        gcTime: 15 * 60 * 1000,
      },
    });
    const trigger = modelTrigger();
    expect(trigger.disabled).toBe(false);

    mockSelectorResult = { isLoading: true, isFetching: true, error: null };
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });

    expect(mockSelectorCalls.at(-1)?.enabled).toBe(true);
    expect(mockSelectorCalls.at(-1)?.cacheOptions).toEqual({
      staleTime: 15 * 60 * 1000,
      gcTime: 15 * 60 * 1000,
    });
    expect(container.querySelector('[data-popover-content]')?.textContent).toContain(
      'Loading models...'
    );
  });

  it('shows the empty catalog state in the open picker after the fetch completes', async () => {
    await renderPreview();
    const trigger = modelTrigger();

    mockSelectorResult = { data: { data: [] }, isLoading: false, isFetching: false, error: null };
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });

    expect(mockSelectorCalls.at(-1)?.enabled).toBe(true);
    expect(container.querySelector('[data-popover-content]')?.textContent).toContain(
      'No models available'
    );
    expect(modelTrigger()).toBe(trigger);
  });

  it('ignores a cached catalog error until an intent-triggered attempt fails', async () => {
    const cachedError = new Error('cached catalog failure');
    mockSelectorResult = { isLoading: false, isFetching: false, error: cachedError };
    await renderPreview();

    expect(mockSelectorCalls.at(-1)?.enabled).toBe(false);
    expect(container.textContent).not.toContain(
      'Models could not be loaded. Reload the page to try again.'
    );
    const trigger = modelTrigger();
    expect(trigger.disabled).toBe(false);

    // The commit that flips `enabled` still sees the cached error, because the
    // query observer only starts refetching after that render.
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });

    expect(mockSelectorCalls.at(-1)?.enabled).toBe(true);
    expect(container.textContent).not.toContain(
      'Models could not be loaded. Reload the page to try again.'
    );
    expect(modelTrigger()).toBe(trigger);
    expect(container.querySelector('[data-popover-content]')?.textContent).toContain(
      'Loading models...'
    );

    mockSelectorResult = {
      isLoading: false,
      isFetching: false,
      error: new Error('catalog failed after intent'),
    };
    await rerenderPreview();

    expect(container.textContent).toContain(
      'Models could not be loaded. Reload the page to try again.'
    );
  });

  it('shows the model catalog error after picker intent', async () => {
    await renderPreview();
    const trigger = modelTrigger();

    mockSelectorResult = {
      isLoading: false,
      isFetching: false,
      error: new Error('catalog failed'),
    };
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain(
      'Models could not be loaded. Reload the page to try again.'
    );
  });
});
