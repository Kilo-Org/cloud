import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { AutoModelPreviewResult } from '@kilocode/auto-routing-contracts';
import type {
  AutoModelPreviewSurface,
  AutoModelPreviewTelemetryPayload,
} from '@/lib/auto-model-preview/telemetry';
import { AutoModelPreviewTelemetryEvent } from '@/lib/auto-model-preview/telemetry';
import type {
  useAutoModelPreview as UseAutoModelPreviewFn,
  AutoModelPreviewController,
  UseAutoModelPreviewOptions,
} from './useAutoModelPreview';
import type {
  AutoModelPreviewButton as AutoModelPreviewButtonComp,
  AutoModelPreviewDock as AutoModelPreviewDockComp,
} from './AutoModelPreview';

let mockPreviewHandler: (input: Record<string, unknown>) => Promise<AutoModelPreviewResult>;
const mockPostHogCapture = jest.fn<(event: string, properties: Record<string, unknown>) => void>();

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    models: {
      autoModelPreview: {
        queryOptions: (input: Record<string, unknown>) => ({
          queryKey: ['models.autoModelPreview', input],
          queryFn: () => mockPreviewHandler(input),
        }),
      },
    },
  }),
}));

jest.mock('posthog-js/react', () => ({
  usePostHog: () => ({ capture: mockPostHogCapture }),
}));

jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
}));

let useAutoModelPreview: typeof UseAutoModelPreviewFn;
let AutoModelPreviewButton: typeof AutoModelPreviewButtonComp;
let AutoModelPreviewDock: typeof AutoModelPreviewDockComp;

const SAMPLE: AutoModelPreviewResult = {
  profile: 'efficient',
  task: {
    category: 'Code refactoring & tests',
    summary: 'Updating existing code and adding test coverage',
  },
  attributes: {
    contextComplexity: 'Medium',
    reasoningComplexity: 'Medium',
    risk: { level: 'high', detail: 'authentication' },
    executionMode: 'Code change',
    toolsRequired: true,
  },
  selection: {
    modelID: 'anthropic/claude-sonnet-4.6',
    modelName: 'Claude Sonnet',
    rationale:
      'A good fit for a focused code change: strong coding performance at a lower estimated cost.',
  },
  candidates: [
    {
      modelID: 'anthropic/claude-sonnet-4.6',
      modelName: 'Claude Sonnet',
      estimatedCostUsd: 0.04,
      taskFit: 'high',
      predicted: true,
    },
    {
      modelID: 'anthropic/claude-opus-4.6',
      modelName: 'Claude Opus',
      estimatedCostUsd: 0.16,
      taskFit: 'very_high',
      predicted: false,
      current: true,
    },
  ],
  recommendation: {
    suggestedProfile: 'frontier',
    reason:
      'for this security-sensitive change if you value the extra task fit over the higher estimated cost.',
  },
  illustrative: true,
};

const flush = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });

describe('useAutoModelPreview & AutoModelPreview UI', () => {
  let root: Root;
  let queryClient: QueryClient;
  let cleanup: () => void;
  let container: HTMLElement;

  beforeAll(async () => {
    [{ useAutoModelPreview }, { AutoModelPreviewButton, AutoModelPreviewDock }] = await Promise.all(
      [import('./useAutoModelPreview'), import('./AutoModelPreview')]
    );
  });

  beforeEach(async () => {
    mockPostHogCapture.mockClear();
    mockPreviewHandler = async () => SAMPLE;
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
      Element: window.Element,
      Event: window.Event,
      KeyboardEvent: window.KeyboardEvent,
      requestAnimationFrame: (callback: FrameRequestCallback) =>
        setTimeout(() => callback(Date.now()), 0),
      cancelAnimationFrame: clearTimeout,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };

    const el = document.getElementById('root');
    if (!el) throw new Error('Test root missing');
    container = el;
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
    queryClient = new QueryClient();
  });

  afterEach(() => {
    act(() => root?.unmount());
    queryClient?.clear();
    cleanup?.();
  });

  function mountHook(initialProps: UseAutoModelPreviewOptions) {
    let controller!: AutoModelPreviewController;
    let currentProps = initialProps;

    function Harness({ props }: { props: UseAutoModelPreviewOptions }) {
      controller = useAutoModelPreview(props);
      return createElement(
        'div',
        null,
        createElement(AutoModelPreviewDock, { controller }),
        createElement(AutoModelPreviewButton, { controller })
      );
    }

    const render = (next?: Partial<UseAutoModelPreviewOptions>) => {
      currentProps = { ...currentProps, ...next };
      act(() => {
        root.render(
          createElement(QueryClientProvider, {
            client: queryClient,
            children: createElement(Harness, { props: currentProps }),
          })
        );
      });
    };

    render();
    return {
      get controller() {
        return controller;
      },
      rerender: render,
    };
  }

  it('fetches preview for explicit and auto models, marks stale on edits, and disables when cleared', async () => {
    const calls: Record<string, unknown>[] = [];
    mockPreviewHandler = async input => {
      calls.push(input);
      return SAMPLE;
    };

    const harness = mountHook({
      prompt: 'Refactor authentication helper',
      model: 'anthropic/claude-opus-4.6',
      models: [{ id: 'anthropic/claude-opus-4.6', name: 'Claude Opus 4.6' }],
      agent: 'code',
      surface: 'cloud_chat',
    });

    expect(harness.controller.enabled).toBe(true);
    expect(harness.controller.open).toBe(false);

    act(() => harness.controller.toggle());
    expect(harness.controller.open).toBe(true);
    expect(harness.controller.loading).toBe(true);
    await flush();

    expect(harness.controller.loading).toBe(false);
    expect(harness.controller.result?.selection?.modelName).toBe('Claude Sonnet');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.currentModel).toEqual({
      providerID: 'kilo',
      id: 'anthropic/claude-opus-4.6',
      name: 'Claude Opus 4.6',
    });
    expect(calls[0]?.profile).toBeUndefined();

    // Editing prompt marks open preview stale; toggle refreshes instead of closing.
    harness.rerender({ prompt: 'Refactor authentication helper and add token rotation' });
    expect(harness.controller.stale).toBe(true);
    act(() => harness.controller.toggle());
    await flush();
    expect(harness.controller.open).toBe(true);
    expect(harness.controller.stale).toBe(false);
    expect(calls).toHaveLength(2);

    // Toggling when fresh closes cleanly.
    act(() => harness.controller.toggle());
    expect(harness.controller.open).toBe(false);

    // Switching to Auto Frontier keeps preview enabled and requests frontier without currentModel.
    harness.rerender({ model: 'kilo-auto/frontier' });
    expect(harness.controller.enabled).toBe(true);
    act(() => harness.controller.toggle());
    await flush();
    expect(calls).toHaveLength(3);
    expect(calls[2]?.profile).toBe('frontier');
    expect(calls[2]?.currentModel).toBeUndefined();

    // Clearing prompt closes preview and disables trigger.
    harness.rerender({ prompt: '' });
    expect(harness.controller.enabled).toBe(false);
    expect(harness.controller.open).toBe(false);
  });

  it('recovers from errors with retry', async () => {
    let attempts = 0;
    mockPreviewHandler = async () => {
      attempts++;
      if (attempts === 1) throw new Error('Gateway unreachable');
      return SAMPLE;
    };

    const harness = mountHook({
      prompt: 'Fix login bug',
      model: 'anthropic/claude-opus-4.6',
      agent: 'code',
      surface: 'cloud_new_session',
    });

    act(() => harness.controller.toggle());
    await flush();
    expect(harness.controller.open).toBe(true);
    expect(harness.controller.error).toBe('Gateway unreachable');

    act(() => harness.controller.refresh());
    await flush();
    expect(harness.controller.error).toBeUndefined();
    expect(harness.controller.result?.task.category).toBe('Code refactoring & tests');
    expect(attempts).toBe(2);
  });

  it('serves repeated clicks from React Query cache with a single RPC while recording every click metric', async () => {
    let calls = 0;
    const events: AutoModelPreviewTelemetryPayload[] = [];
    mockPreviewHandler = async () => {
      calls++;
      return SAMPLE;
    };

    const harness = mountHook({
      prompt: 'Refactor authentication helper',
      model: 'kilo-auto/efficient',
      agent: 'code',
      surface: 'cloud_chat',
      onTelemetry: event => events.push(event),
    });

    act(() => harness.controller.toggle());
    await flush();
    expect(calls).toBe(1);

    for (let i = 0; i < 5; i++) {
      act(() => harness.controller.toggle());
      expect(harness.controller.open).toBe(false);
      act(() => harness.controller.toggle());
      expect(harness.controller.open).toBe(true);
      expect(harness.controller.loading).toBe(false);
    }
    act(() => harness.controller.toggle());
    expect(harness.controller.open).toBe(false);

    expect(calls).toBe(1);

    const clicks = events.filter(item => item.kind === 'clicked');
    expect(clicks).toHaveLength(12);
    expect(clicks[0]).toMatchObject({
      action: 'open',
      source: 'network',
      modelKind: 'auto_efficient',
      clicksForDraft: 1,
      clicksTotal: 1,
      stale: false,
      surface: 'cloud_chat',
    });
    expect(clicks[1]).toMatchObject({
      action: 'close',
      source: 'none',
      clicksForDraft: 2,
      clicksTotal: 2,
    });
    expect(clicks[2]).toMatchObject({
      action: 'open',
      source: 'cache',
      clicksForDraft: 3,
      clicksTotal: 3,
    });

    const resolved = events.filter(item => item.kind === 'resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      outcome: 'success',
      modelKind: 'auto_efficient',
      profile: 'efficient',
      illustrative: true,
    });
  });

  it('coalesces rapid clicks while a request is still in flight', async () => {
    let calls = 0;
    const pending = Promise.withResolvers<AutoModelPreviewResult>();
    const events: AutoModelPreviewTelemetryPayload[] = [];
    mockPreviewHandler = () => {
      calls++;
      return pending.promise;
    };

    const harness = mountHook({
      prompt: 'Fix race condition',
      model: 'kilo-auto/efficient',
      agent: 'code',
      surface: 'cloud_chat',
      onTelemetry: event => events.push(event),
    });

    // Click 1: opens and starts network request.
    act(() => harness.controller.toggle());
    expect(harness.controller.open).toBe(true);
    expect(harness.controller.loading).toBe(true);

    // Click 2: closes while still loading.
    act(() => harness.controller.toggle());
    expect(harness.controller.open).toBe(false);

    // Click 3: reopens while still pending -> joins in-flight instead of starting a 2nd RPC.
    act(() => harness.controller.toggle());
    expect(harness.controller.open).toBe(true);
    expect(harness.controller.loading).toBe(true);
    expect(calls).toBe(1);

    pending.resolve(SAMPLE);
    await flush();
    expect(harness.controller.loading).toBe(false);
    expect(harness.controller.result).toEqual(SAMPLE);

    const clicks = events.filter(item => item.kind === 'clicked');
    expect(clicks.map(item => [item.action, item.source])).toEqual([
      ['open', 'network'],
      ['close', 'none'],
      ['open', 'inflight'],
    ]);
  });

  it('reuses cache on model flip-flop, undo-edit, and respects TTL', async () => {
    let calls = 0;
    let now = Date.now();
    mockPreviewHandler = async payload => {
      calls++;
      return {
        ...SAMPLE,
        profile: payload.profile === 'frontier' ? 'frontier' : 'efficient',
      };
    };

    const harness = mountHook({
      prompt: 'Prompt A',
      model: 'kilo-auto/efficient',
      agent: 'code',
      surface: 'cloud_chat',
      cacheTtlMs: 5_000,
      now: () => now,
    });

    act(() => harness.controller.toggle());
    await flush();
    expect(calls).toBe(1);

    // Switch to Auto Frontier while open -> auto-refreshes.
    harness.rerender({ model: 'kilo-auto/frontier' });
    await flush();
    expect(calls).toBe(2);
    expect(harness.controller.result?.profile).toBe('frontier');

    // Switch back to Auto Efficient -> cache hit (0 new RPCs).
    harness.rerender({ model: 'kilo-auto/efficient' });
    await flush();
    expect(calls).toBe(2);
    expect(harness.controller.result?.profile).toBe('efficient');

    // Edit prompt to Prompt B, refresh, then undo back to Prompt A -> cache hit.
    harness.rerender({ prompt: 'Prompt B' });
    act(() => harness.controller.toggle());
    await flush();
    expect(calls).toBe(3);

    harness.rerender({ prompt: 'Prompt A' });
    act(() => harness.controller.toggle());
    await flush();
    expect(calls).toBe(3);

    // Expire TTL -> next open fetches again.
    act(() => harness.controller.close());
    now = Date.now() + 5_001;
    act(() => harness.controller.toggle());
    await flush();
    expect(calls).toBe(4);
  });

  it('tracks never-clicked and multi-click prompt submissions through PostHog and resets per-draft counts', async () => {
    const surface: AutoModelPreviewSurface = 'cloud_new_session';
    const harness = mountHook({
      prompt: 'Write migration script',
      model: 'anthropic/claude-opus-4.6',
      agent: 'code',
      surface,
    });

    // Submitting without ever clicking Preview reports 0 clicks.
    act(() => harness.controller.recordPromptSubmitted());
    expect(mockPostHogCapture).toHaveBeenLastCalledWith(
      AutoModelPreviewTelemetryEvent.PREVIEW_PROMPT_SUBMITTED,
      {
        previewClicks: 0,
        previewed: false,
        modelKind: 'explicit',
        surface,
      }
    );

    // Click Preview three times (open, close, reopen), then submit.
    act(() => harness.controller.toggle());
    await flush();
    act(() => harness.controller.toggle());
    act(() => harness.controller.toggle());
    act(() => harness.controller.recordPromptSubmitted('kilo-auto/efficient'));
    expect(mockPostHogCapture).toHaveBeenLastCalledWith(
      AutoModelPreviewTelemetryEvent.PREVIEW_PROMPT_SUBMITTED,
      {
        previewClicks: 3,
        previewed: true,
        modelKind: 'auto_efficient',
        surface,
      }
    );

    // Next draft resets clicksForDraft to 1 while clicksTotal keeps incrementing.
    act(() => harness.controller.toggle());
    const clickedCalls = mockPostHogCapture.mock.calls.filter(
      ([event]) => event === AutoModelPreviewTelemetryEvent.PREVIEW_CLICKED
    );
    expect(clickedCalls.at(-1)?.[1]).toMatchObject({ clicksForDraft: 1, clicksTotal: 4 });
  });

  it('renders nullable attributes as "Not available." and highlights predicted/current candidates', async () => {
    mockPreviewHandler = async () => ({
      ...SAMPLE,
      attributes: {
        ...SAMPLE.attributes,
        reasoningComplexity: null,
        toolsRequired: null,
      },
    });

    const harness = mountHook({
      prompt: 'Refactor the authentication helper to handle expired tokens and add tests.',
      model: 'anthropic/claude-opus-4.6',
      surface: 'cloud_chat',
    });

    act(() => harness.controller.toggle());
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('Auto Model preview');
    expect(text).toContain('Code refactoring & tests');
    expect(text).toContain('High · authentication');
    expect(text).toContain('Not available.');
    expect(text).toContain('Predicted selection · Auto Efficient');
    expect(text).toContain('Claude Sonnet');
    expect(text).toContain('Claude Opus');
    expect(text).toContain('Current');
    expect(text).toContain('~$0.04');
    expect(text).toContain('~$0.16');
    expect(text).toContain('Consider Auto Frontier');
  });

  it('renders live unavailable state when selection is null and omits empty candidate table', async () => {
    mockPreviewHandler = async () => ({
      profile: 'frontier',
      task: {
        category: 'Planning & Design · Technical Planning',
        summary: 'Producing an implementation plan before editing code.',
      },
      attributes: {
        contextComplexity: 'Large',
        reasoningComplexity: 'High',
        risk: { level: 'high' },
        executionMode: 'Answer only',
        toolsRequired: false,
      },
      selection: null,
      candidates: [],
      recommendation: null,
      illustrative: false,
    });

    const harness = mountHook({
      prompt: 'Design an air-gapped deployment plan.',
      model: 'kilo-auto/frontier',
      surface: 'cloud_chat',
    });

    act(() => harness.controller.toggle());
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('Planning & Design · Technical Planning');
    expect(text).toContain('Predicted selection · Auto Frontier');
    expect(text).toContain('Unavailable');
    expect(text).toContain(
      'No eligible model is available for your current account or organization routing policy.'
    );
    expect(text).not.toContain('Avg. cost');
    expect(text).not.toContain('Illustrative classification');
    expect(container.querySelector('table')).toBeNull();
  });

  it('renders live benchmark comparisons (meets/below threshold, runs, variant, table build date) and unavailable comparison fallback', async () => {
    mockPreviewHandler = async () => ({
      profile: 'efficient',
      task: {
        category: 'Refactoring · Code Cleanup',
        summary: 'Behavior-preserving code cleanup.',
      },
      attributes: {
        contextComplexity: 'Medium',
        reasoningComplexity: 'Medium',
        risk: { level: 'high' },
        executionMode: 'Code change',
        toolsRequired: true,
      },
      selection: {
        modelID: 'anthropic/claude-sonnet-4.6',
        modelName: 'Claude Sonnet 4.6',
        variant: 'high',
        rationale: null,
      },
      candidates: [
        {
          modelID: 'anthropic/claude-sonnet-4.6',
          modelName: 'Claude Sonnet 4.6',
          variant: 'high',
          estimatedCostUsd: 0.04,
          taskFit: 'meets_threshold',
          benchmarkRuns: 48,
          predicted: true,
        },
        {
          modelID: 'anthropic/claude-opus-4.6',
          modelName: 'Claude Opus 4.6',
          variant: 'xhigh',
          estimatedCostUsd: 0.16,
          taskFit: 'meets_threshold',
          benchmarkRuns: 32,
          predicted: false,
          current: true,
        },
        {
          modelID: 'google/gemini-2.5-flash',
          modelName: 'Gemini 2.5 Flash',
          variant: null,
          estimatedCostUsd: 0,
          taskFit: 'below_threshold',
          benchmarkRuns: null,
          predicted: false,
        },
        {
          modelID: 'openai/gpt-5.4-mini',
          modelName: 'GPT-5.4 Mini',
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

    const harness = mountHook({
      prompt: 'Refactor the authentication helper to handle expired tokens and add tests.',
      model: 'anthropic/claude-opus-4.6',
      variant: 'xhigh',
      surface: 'cloud_new_session',
    });

    act(() => harness.controller.toggle());
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('Claude Sonnet 4.6');
    expect(text).toContain('High');
    expect(text).toContain('Extra High');
    expect(text).toContain('48 runs');
    expect(text).toContain('32 runs');
    expect(text).toContain('~$0.04');
    expect(text).toContain('~$0.16');
    expect(text).toContain('$0.00');
    expect(text).toContain('Meets threshold');
    expect(text).toContain('Below threshold');
    expect(text).toContain('Current');
    expect(text).toContain('Not available.');
    expect(text).toContain('Routing table built Dec 16, 2026 (UTC)');
    expect(text).toContain('mean measured USD per benchmark case');

    // Switching variant on an explicit model refreshes the preview automatically.
    mockPreviewHandler = async () => ({
      profile: 'efficient',
      task: {
        category: 'Refactoring · Code Cleanup',
        summary: 'Behavior-preserving code cleanup.',
      },
      attributes: {
        contextComplexity: 'Medium',
        reasoningComplexity: 'Medium',
        risk: { level: 'high' },
        executionMode: 'Code change',
        toolsRequired: true,
      },
      selection: {
        modelID: 'anthropic/claude-sonnet-4.6',
        modelName: 'Claude Sonnet 4.6',
        variant: null,
        rationale: null,
      },
      candidates: [],
      comparisons: {
        status: 'unavailable',
        reason: 'no_benchmark_numbers',
      },
      recommendation: null,
      illustrative: false,
    });

    harness.rerender({ variant: 'medium' });
    await flush();

    expect(container.textContent ?? '').toContain(
      'Candidate comparisons are unavailable for this preview.'
    );
    expect(container.querySelector('table')).toBeNull();
  });
});
