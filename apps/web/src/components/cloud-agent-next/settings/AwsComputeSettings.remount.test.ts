import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { AwsComputeSettings as AwsComputeSettingsComponent } from './AwsComputeSettings';
import { getAwsDraftStepHint } from './aws-draft-step-hint';

const mockData = jest.fn();
jest.mock('@/hooks/useAwsComputeData', () => ({ useAwsComputeData: () => mockData() }));

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body></body></html>'
);

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string): string | null => storage.get(key) ?? null,
  setItem: (key: string, value: string): void => {
    storage.set(key, String(value));
  },
  removeItem: (key: string): void => {
    storage.delete(key);
  },
  clear: (): void => {
    storage.clear();
  },
};

Object.assign(domWindow, { localStorage: localStorageStub });
Object.assign(globalThis, {
  React,
  window: domWindow,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  localStorage: localStorageStub,
  getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  IS_REACT_ACT_ENVIRONMENT: true,
});

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { AwsComputeSettings } = require('./AwsComputeSettings') as {
  AwsComputeSettings: typeof AwsComputeSettingsComponent;
};

const generation = '00000000-0000-4000-8000-000000000001';
const nextGeneration = '00000000-0000-4000-8000-000000000002';
const accountId = '123456789012';
const stackName = `kilo-${'a'.repeat(32)}`;
const launch = { launchUrl: 'https://example.com/cloudformation', accountId, stackName, templateVersion: 1 };
const enrolled = {
  isPending: false,
  isError: false,
  isSuccess: true,
  data: { enrolled: true, available: true },
  refetch: jest.fn(),
};

function mutation(overrides: Record<string, unknown> = {}) {
  return {
    submittedAt: 0,
    isPending: false,
    isIdle: true,
    isError: false,
    isSuccess: false,
    error: null,
    data: undefined,
    reset: jest.fn(),
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
    ...overrides,
  };
}

function status(generationValue: string) {
  return {
    isPending: false,
    isError: false,
    isSuccess: true,
    data: {
      state: 'pending',
      generation: generationValue,
      accountId,
      stackName,
      templateVersion: 1,
    },
    refetch: jest.fn(),
  };
}

function waiting() {
  return mutation({
    submittedAt: 1,
    isIdle: false,
    isSuccess: true,
    data: { state: 'waiting', reason: 'stack_in_progress' },
  });
}

function data(overrides: Record<string, unknown> = {}) {
  return {
    enrollment: enrolled,
    status: status(generation),
    prepare: mutation(),
    instructions: mutation({ isSuccess: true, data: launch }),
    validate: mutation(),
    discard: mutation(),
    ...overrides,
  };
}

let queryClient: QueryClient;
let root: Root | null = null;
let container: HTMLElement | null = null;

function renderPanel(): void {
  container = domDocument.createElement('div');
  domDocument.body.appendChild(container);
  act(() => {
    root = createRoot(container as Element);
  });
  act(() => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(AwsComputeSettings)
      )
    );
  });
}

function unmountPanel(): void {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
}

function activeStep(): string {
  return domDocument.querySelector('[aria-current="step"]')?.textContent?.replace(/\s+/g, ' ') ?? '';
}

beforeEach(() => {
  storage.clear();
  mockData.mockReset();
  queryClient = new QueryClient();
});

afterEach(() => {
  unmountPanel();
});

describe('AWS compute settings remount', () => {
  it('keeps a reopened draft on Connect while the next poll is pending', () => {
    mockData.mockReturnValue(data({ validate: waiting() }));
    renderPanel();
    expect(activeStep()).toContain('4. Connect');

    unmountPanel();
    mockData.mockReturnValue(data({ validate: mutation({ submittedAt: 2, isPending: true }) }));
    renderPanel();

    expect(activeStep()).toContain('4. Connect');
    expect(domDocument.body.textContent).toContain('Checking the stack in Kilo…');
  });

  it('opens a replacement draft at Sign-in', () => {
    mockData.mockReturnValue(data({ validate: waiting() }));
    renderPanel();
    expect(activeStep()).toContain('4. Connect');
    expect(getAwsDraftStepHint(queryClient, undefined, generation)?.reason).toBe(
      'stack_in_progress'
    );

    unmountPanel();
    mockData.mockReturnValue(data({ status: status(nextGeneration), validate: waiting() }));
    renderPanel();

    expect(activeStep()).toContain('2. Sign-in');
  });

  it('opens a fresh draft at Sign-in', () => {
    mockData.mockReturnValue(data());
    renderPanel();

    expect(activeStep()).toContain('2. Sign-in');
  });
});
