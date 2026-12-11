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
domDocument.oninput = null;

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
const launch = {
  launchUrl: 'https://example.com/cloudformation',
  accountId,
  stackName,
  templateVersion: 1,
};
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

function waitingAt(submittedAt: number) {
  return mutation({
    submittedAt,
    isIdle: false,
    isSuccess: true,
    data: { state: 'waiting', reason: 'stack_in_progress' },
  });
}

function waiting() {
  return waitingAt(1);
}

function data(overrides: Record<string, unknown> = {}) {
  return {
    enrollment: enrolled,
    status: status(generation),
    prepare: mutation(),
    instructions: mutation({ isSuccess: true, data: launch }),
    validate: mutation(),
    discard: mutation(),
    updateInstructions: mutation(),
    disconnect: mutation(),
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
      createElement(QueryClientProvider, { client: queryClient }, createElement(AwsComputeSettings))
    );
  });
}

function rerenderPanel(): void {
  act(() => {
    root?.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(AwsComputeSettings))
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
  return (
    domDocument.querySelector('[aria-current="step"]')?.textContent?.replace(/\s+/g, ' ') ?? ''
  );
}

function stepControl(label: string): HTMLElement {
  const control = Array.from(domDocument.querySelectorAll('button, a')).find(element =>
    element.textContent?.includes(label)
  );
  if (!control) throw new Error(`Missing step control ${label}`);
  return control as HTMLElement;
}

async function openStep(label: string): Promise<void> {
  await act(async () => stepControl(label).click());
}

/** Runs due timers, including the zero-delay first check of a freshly opened window. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  storage.clear();
  mockData.mockReset();
  // Mirror the browser cache lifetime so an evicted React Query entry would be visible here.
  queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: 5 * 60 * 1000 } },
  });
});

afterEach(() => {
  unmountPanel();
  jest.useRealTimers();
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

  it('keeps Connect after more than five idle minutes', () => {
    jest.useFakeTimers();
    mockData.mockReturnValue(data({ validate: waiting() }));
    renderPanel();
    expect(activeStep()).toContain('4. Connect');

    unmountPanel();
    jest.advanceTimersByTime(6 * 60 * 1000);
    mockData.mockReturnValue(data({ validate: mutation({ submittedAt: 2, isPending: true }) }));
    renderPanel();

    expect(activeStep()).toContain('4. Connect');
  });

  it('does not let a late result from the discarded draft seed the replacement', () => {
    mockData.mockReturnValue(data({ validate: waiting() }));
    renderPanel();
    expect(activeStep()).toContain('4. Connect');
    expect(getAwsDraftStepHint(queryClient, undefined, generation)?.reason).toBe(
      'stack_in_progress'
    );

    unmountPanel();
    // The replacement renders while the discarded draft's waiting data is still in the mutation
    // cache, so its submittedAt predates the replacement draft.
    mockData.mockReturnValue(data({ status: status(nextGeneration), validate: waiting() }));
    renderPanel();

    expect(activeStep()).toContain('2. Sign-in');
    expect(getAwsDraftStepHint(queryClient, undefined, nextGeneration)?.reason).toBeUndefined();

    mockData.mockReturnValue(
      data({ status: status(nextGeneration), validate: waitingAt(Date.now() + 1000) })
    );
    rerenderPanel();

    expect(activeStep()).toContain('4. Connect');
    expect(getAwsDraftStepHint(queryClient, undefined, nextGeneration)?.reason).toBe(
      'stack_in_progress'
    );
  });

  it('restores only the current draft hint on an idle remount', () => {
    mockData.mockReturnValue(data({ validate: waiting() }));
    renderPanel();
    expect(activeStep()).toContain('4. Connect');
    expect(getAwsDraftStepHint(queryClient, undefined, generation)?.reason).toBe(
      'stack_in_progress'
    );

    unmountPanel();
    mockData.mockReturnValue(data({ status: status(nextGeneration), validate: waiting() }));
    renderPanel();
    mockData.mockReturnValue(
      data({ status: status(nextGeneration), validate: waitingAt(Date.now() + 1000) })
    );
    rerenderPanel();
    expect(activeStep()).toContain('4. Connect');
    expect(getAwsDraftStepHint(queryClient, undefined, nextGeneration)?.reason).toBe(
      'stack_in_progress'
    );
    expect(getAwsDraftStepHint(queryClient, undefined, generation)).toBeNull();

    unmountPanel();
    // An idle remount clears the live validate state; the remembered hint must still select Connect.
    mockData.mockReturnValue(
      data({ status: status(nextGeneration), validate: mutation({ submittedAt: 0 }) })
    );
    renderPanel();

    expect(activeStep()).toContain('4. Connect');
  });

  it('opens a fresh draft at Sign-in', () => {
    mockData.mockReturnValue(data());
    renderPanel();

    expect(activeStep()).toContain('2. Sign-in');
  });
});

describe('AWS compute settings discard refresh', () => {
  it('pauses automatic requests during the refresh and starts them for the replacement', async () => {
    const oldValidate = mutation({ isIdle: true });
    const oldInstructions = mutation();
    let current = data({
      status: status(generation),
      validate: oldValidate,
      instructions: oldInstructions,
      discard: mutation({ submittedAt: 1, isPending: true }),
    });
    mockData.mockImplementation(() => current);

    renderPanel();
    expect(activeStep()).toContain('2. Sign-in');
    expect(domDocument.body.textContent).toContain('How do you sign in to AWS?');
    // A pending discard pauses every automatic request of the old draft.
    await flush();
    expect(oldValidate.mutate).not.toHaveBeenCalled();
    expect(oldInstructions.mutate).not.toHaveBeenCalled();

    // The discard completes; the status refresh shows no draft.
    current = data({
      status: { isPending: false, isError: false, isSuccess: true, data: null, refetch: jest.fn() },
      discard: mutation({ submittedAt: 2, isSuccess: true }),
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    expect(domDocument.body.textContent).toContain('Enter your AWS account ID');

    const replacementValidate = mutation({ isIdle: true });
    const replacementInstructions = mutation();
    // Continue saved a replacement draft; the old draft's mutations stay silent.
    current = data({
      status: status(nextGeneration),
      validate: replacementValidate,
      instructions: replacementInstructions,
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    await flush();

    // A fresh draft opens with a closed check window: only its launch link is prepared.
    expect(activeStep()).toContain('2. Sign-in');
    expect(replacementInstructions.mutate).toHaveBeenCalledTimes(1);
    expect(replacementValidate.mutate).not.toHaveBeenCalled();
    expect(oldValidate.mutate).not.toHaveBeenCalled();
    expect(oldInstructions.mutate).not.toHaveBeenCalled();

    // Opening Connect checks the replacement draft, never the discarded one.
    await openStep('4. Connect');
    await flush();
    expect(replacementValidate.mutate).toHaveBeenCalledTimes(1);
    expect(oldValidate.mutate).not.toHaveBeenCalled();
    expect(oldInstructions.mutate).not.toHaveBeenCalled();
    expect(domDocument.body.textContent).not.toContain('Connection check did not pass');
    expect(domDocument.body.textContent).not.toContain('AWS setup changed.');
  });

  it('resumes both requests for the still-valid draft after a failed discard', async () => {
    const validate = mutation({ isIdle: true });
    const instructions = mutation();
    let current = data({
      status: status(generation),
      validate,
      instructions,
      discard: mutation({ submittedAt: 1, isPending: true }),
    });
    mockData.mockImplementation(() => current);

    renderPanel();
    // A pending discard pauses every automatic request of the draft.
    await flush();
    expect(validate.mutate).not.toHaveBeenCalled();
    expect(instructions.mutate).not.toHaveBeenCalled();

    current = data({
      status: status(generation),
      validate,
      instructions,
      discard: mutation({
        submittedAt: 2,
        isError: true,
        error: { message: 'Could not discard the setup.' },
      }),
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    await flush();

    // The draft stays at sign-in with its launch link, and checks only after Connect opens.
    expect(instructions.mutate).toHaveBeenCalledTimes(1);
    expect(validate.mutate).not.toHaveBeenCalled();
    expect(activeStep()).toContain('2. Sign-in');
    expect(domDocument.body.textContent).toContain('Could not discard the setup.');

    await openStep('4. Connect');
    await flush();
    expect(validate.mutate).toHaveBeenCalledTimes(1);
  });
});

describe('AWS compute settings check window', () => {
  const outage = {
    message: 'AWS setup is unavailable. Try again later.',
    data: { code: 'SERVICE_UNAVAILABLE' },
  };

  it('spends no check window before the user opens Connect', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    mockData.mockReturnValue(data({ validate }));

    renderPanel();
    expect(activeStep()).toContain('2. Sign-in');
    await advance(25 * 60 * 1000);

    expect(validate.mutate).not.toHaveBeenCalled();
    expect(activeStep()).toContain('2. Sign-in');
    expect(domDocument.body.textContent).not.toContain('Kilo stopped checking');

    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);
  });

  it('starts the window at launch and checks at once', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    mockData.mockReturnValue(data({ validate }));

    renderPanel();
    const signInChoices = Array.from(
      domDocument.querySelectorAll<HTMLInputElement>('input[type="radio"]')
    );
    await act(async () => signInChoices[1]?.click());
    await openStep('Continue to launch');
    expect(activeStep()).toContain('3. Launch');

    await openStep('Launch stack in AWS');
    await advance(1);

    expect(activeStep()).toContain('4. Connect');
    expect(validate.mutate).toHaveBeenCalledTimes(1);
  });

  it('resumes checking when a reopened draft opens Connect', async () => {
    jest.useFakeTimers();
    mockData.mockReturnValue(data({ validate: waiting() }));
    renderPanel();
    expect(activeStep()).toContain('4. Connect');

    unmountPanel();
    const resumed = mutation({ isIdle: true });
    mockData.mockReturnValue(data({ validate: resumed }));
    renderPanel();
    await advance(1);

    expect(activeStep()).toContain('4. Connect');
    expect(resumed.mutate).toHaveBeenCalledTimes(1);
  });

  it('retries a failed check without leaving the earlier steps', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    await openStep('2. Sign-in');
    expect(activeStep()).toContain('2. Sign-in');

    current = data({ validate: { ...validate, isIdle: false, isError: true, error: outage } });
    rerenderPanel();
    expect(activeStep()).toContain('2. Sign-in');

    await advance(15 * 1000);
    expect(activeStep()).toContain('2. Sign-in');
    expect(validate.mutate).toHaveBeenCalledTimes(2);
  });

  it('keeps polling through a Kilo outage and stops at an actionable failure', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    current = data({ validate: { ...validate, isIdle: false, isError: true, error: outage } });
    rerenderPanel();
    expect(domDocument.body.textContent).not.toContain('Connection check did not pass');
    await advance(15 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(2);
    expect(domDocument.body.textContent).toContain('Waiting for the AWS stack');

    current = data({
      validate: {
        ...validate,
        isIdle: false,
        isError: true,
        error: {
          message:
            'The AWS stack failed or was deleted. Delete any failed stack, then restart setup.',
        },
      },
    });
    rerenderPanel();
    expect(domDocument.body.textContent).toContain('Connection check did not pass');
    expect(domDocument.body.textContent).toContain('The AWS stack failed or was deleted.');

    await advance(60 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(2);
  });

  it('ends the window when the 20 minutes run out', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    // A result arrives exactly as the window ends: Kilo stops instead of starting another check.
    jest.setSystemTime(Date.now() + 20 * 60 * 1000);
    current = data({
      validate: {
        ...validate,
        submittedAt: 2,
        isIdle: false,
        isSuccess: true,
        data: { state: 'waiting', reason: 'stack_in_progress' },
      },
    });
    rerenderPanel();
    await advance(1);

    expect(domDocument.body.textContent).toContain('Kilo stopped checking');
    expect(domDocument.body.textContent).toContain(
      'Kilo did not find a finished stack in 20 minutes.'
    );
    expect(validate.mutate).toHaveBeenCalledTimes(1);
    await advance(60 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(1);
  });
});
