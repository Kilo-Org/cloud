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

type PanelProps = { organizationId?: string; currentUserId?: string };

function renderPanel(props: PanelProps = {}): void {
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
        createElement(AwsComputeSettings, props)
      )
    );
  });
}

function rerenderPanel(props: PanelProps = {}): void {
  act(() => {
    root?.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(AwsComputeSettings, props)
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

describe('AWS compute settings scope key', () => {
  it.each<[PanelProps, PanelProps]>([
    [
      { currentUserId: 'a:b', organizationId: 'c' },
      { currentUserId: 'a', organizationId: 'b:c' },
    ],
    [
      { currentUserId: 'user-a', organizationId: undefined },
      { currentUserId: 'user-a', organizationId: 'personal' },
    ],
  ])('remounts the form between scopes that a concatenated key would collide', (first, second) => {
    mockData.mockReturnValue(
      data({
        status: {
          isPending: false,
          isError: false,
          isSuccess: true,
          data: undefined,
          refetch: jest.fn(),
        },
      })
    );
    renderPanel(first);
    const input = domDocument.querySelector<HTMLInputElement>('form input');
    if (!input) throw new Error('Missing AWS account input');
    const setter = Object.getOwnPropertyDescriptor(
      domWindow.HTMLInputElement.prototype,
      'value'
    )?.set;
    if (!setter) throw new Error('Missing input value setter');
    act(() => {
      setter.call(input, '123456789012');
      input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('123456789012');

    rerenderPanel(second);
    const nextInput = domDocument.querySelector<HTMLInputElement>('form input');
    expect(nextInput?.value).toBe('');
  });
});

describe('AWS compute settings discard refresh', () => {
  it('pauses an open check window during the refresh and starts the replacement', async () => {
    jest.useFakeTimers();
    const oldValidate = mutation({ isIdle: true });
    const oldInstructions = mutation();
    const settled = {
      ...oldValidate,
      submittedAt: 2,
      isIdle: false,
      isSuccess: true,
      data: { state: 'waiting', reason: 'stack_in_progress' },
    };
    let current = data({
      status: status(generation),
      validate: oldValidate,
      instructions: oldInstructions,
    });
    mockData.mockImplementation(() => current);

    renderPanel();
    await advance(0);
    expect(oldValidate.mutate).not.toHaveBeenCalled();
    expect(oldInstructions.mutate).toHaveBeenCalledTimes(1);

    // Open Connect so the check window exists, and let the first check settle to schedule the next.
    await openStep('4. Connect');
    await advance(1);
    expect(oldValidate.mutate).toHaveBeenCalledTimes(1);
    current = data({
      status: status(generation),
      validate: settled,
      instructions: oldInstructions,
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();

    // Back at Sign-in the window keeps its 15-second timer until the discard starts.
    await openStep('2. Sign-in');
    current = data({
      status: status(generation),
      validate: settled,
      instructions: oldInstructions,
      discard: mutation({ submittedAt: 1, isPending: true }),
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    await advance(60 * 1000);

    // A pending discard pauses the open window; no check runs during the refresh.
    expect(oldValidate.mutate).toHaveBeenCalledTimes(1);
    expect(oldInstructions.mutate).toHaveBeenCalledTimes(1);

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
    await advance(0);

    // A fresh draft opens with a closed check window: only its launch link is prepared.
    expect(activeStep()).toContain('2. Sign-in');
    expect(replacementInstructions.mutate).toHaveBeenCalledTimes(1);
    expect(replacementValidate.mutate).not.toHaveBeenCalled();
    expect(oldValidate.mutate).toHaveBeenCalledTimes(1);
    expect(oldInstructions.mutate).toHaveBeenCalledTimes(1);

    // Opening Connect checks the replacement draft, never the discarded one.
    await openStep('4. Connect');
    await advance(0);
    expect(replacementValidate.mutate).toHaveBeenCalledTimes(1);
    expect(oldValidate.mutate).toHaveBeenCalledTimes(1);
    expect(oldInstructions.mutate).toHaveBeenCalledTimes(1);
    expect(domDocument.body.textContent).not.toContain('Connection check did not pass');
    expect(domDocument.body.textContent).not.toContain('AWS setup changed.');
  });

  it('pauses an open check window and resumes it after a failed discard', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    const instructions = mutation();
    const settled = {
      ...validate,
      submittedAt: 2,
      isIdle: false,
      isSuccess: true,
      data: { state: 'waiting', reason: 'stack_in_progress' },
    };
    let current = data({ status: status(generation), validate, instructions });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);
    expect(instructions.mutate).toHaveBeenCalledTimes(1);

    // The first check settles, so the window holds a 15-second timer.
    current = data({ status: status(generation), validate: settled, instructions });
    mockData.mockImplementation(() => current);
    rerenderPanel();

    // A pending discard pauses the open window and clears its timer.
    current = data({
      status: status(generation),
      validate: settled,
      instructions,
      discard: mutation({ submittedAt: 1, isPending: true }),
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    await advance(60 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    // The discard fails; the draft stays valid and its window resumes.
    current = data({
      status: status(generation),
      validate: settled,
      instructions,
      discard: mutation({
        submittedAt: 2,
        isError: true,
        error: { message: 'Could not discard the setup.' },
      }),
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    await advance(15 * 1000);

    expect(validate.mutate).toHaveBeenCalledTimes(2);
    expect(activeStep()).toContain('4. Connect');
    expect(domDocument.body.textContent).toContain('Could not discard the setup.');
  });
});

describe('AWS compute settings check window', () => {
  const outage = {
    message: 'AWS setup is unavailable. Try again later.',
    data: { code: 'SERVICE_UNAVAILABLE', upstreamCode: 'byoc_aws_setup_unavailable' },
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

    // The first check is still pending, then settles as a retryable outage.
    current = data({ validate: { ...validate, isIdle: false, isPending: true } });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    current = data({ validate: { ...validate, isIdle: false, isError: true, error: outage } });
    mockData.mockImplementation(() => current);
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

    // The first check settles as a Kilo outage and the next check is dispatched.
    current = data({ validate: { ...validate, isIdle: false, isPending: true } });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    current = data({ validate: { ...validate, isIdle: false, isError: true, error: outage } });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    expect(domDocument.body.textContent).not.toContain('Connection check did not pass');
    await advance(15 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(2);
    expect(domDocument.body.textContent).toContain('Waiting for the AWS stack');

    // The second check is pending, then settles as an actionable failure.
    current = data({ validate: { ...validate, isIdle: false, isPending: true } });
    mockData.mockImplementation(() => current);
    rerenderPanel();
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
    mockData.mockImplementation(() => current);
    rerenderPanel();
    expect(domDocument.body.textContent).toContain('Connection check did not pass');
    expect(domDocument.body.textContent).toContain('The AWS stack failed or was deleted.');

    await advance(60 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(2);
  });

  it('shows an unmarked service failure on Connect at once and stops polling', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    current = data({ validate: { ...validate, isIdle: false, isPending: true } });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    // A missing configuration or transport failure shares SERVICE_UNAVAILABLE but carries no
    // Worker outage code, so it is not retried.
    current = data({
      validate: {
        ...validate,
        isIdle: false,
        isError: true,
        error: {
          message: 'AWS setup is unavailable. Try again later.',
          data: { code: 'SERVICE_UNAVAILABLE' },
        },
      },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();

    expect(domDocument.body.textContent).toContain('Connection check did not pass');
    expect(domDocument.body.textContent).toContain('AWS setup is unavailable. Try again later.');
    await advance(60 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(1);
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

    // A check is still pending when the deadline passes, so the effect schedules no timer.
    current = data({ validate: { ...validate, isIdle: false, isPending: true } });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    jest.setSystemTime(Date.now() + 20 * 60 * 1000);

    // The pending check settles at the deadline; the settle re-runs the effect and schedules expiry.
    current = data({ validate: waitingAt(2) });
    mockData.mockImplementation(() => current);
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

  it('resumes Connect after a remount that follows the launch before the first result', async () => {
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

    // Launch opens Connect and the window; no check result has arrived yet.
    await openStep('Launch stack in AWS');
    expect(activeStep()).toContain('4. Connect');
    expect(validate.mutate).not.toHaveBeenCalled();
    expect(getAwsDraftStepHint(queryClient, undefined, generation)?.checksStarted).toBe(true);

    unmountPanel();
    const resumed = mutation({ isIdle: true });
    mockData.mockReturnValue(data({ validate: resumed }));
    renderPanel();
    await advance(1);

    expect(activeStep()).toContain('4. Connect');
    expect(resumed.mutate).toHaveBeenCalledTimes(1);
  });

  it('stops on a terminal failure off Connect and shows it when Connect opens', async () => {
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

    // The check fails with a terminal stack code while the user is on Sign-in.
    current = data({ validate: { ...validate, isIdle: false, isPending: true } });
    mockData.mockImplementation(() => current);
    rerenderPanel();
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
    mockData.mockImplementation(() => current);
    rerenderPanel();

    // The failure is not shown off Connect and polling has stopped.
    expect(domDocument.body.textContent).not.toContain('Connection check did not pass');
    expect(domDocument.body.textContent).not.toContain('The AWS stack failed or was deleted.');
    await advance(60 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    // Opening Connect shows the saved failure and keeps polling stopped.
    await openStep('4. Connect');
    expect(domDocument.body.textContent).toContain('Connection check did not pass');
    expect(domDocument.body.textContent).toContain('The AWS stack failed or was deleted.');
    await advance(60 * 1000);
    expect(validate.mutate).toHaveBeenCalledTimes(1);
  });

  it('starts the window from the explicit created-stack action', async () => {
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

    await openStep('I created the stack');
    await advance(1);

    expect(activeStep()).toContain('4. Connect');
    expect(validate.mutate).toHaveBeenCalledTimes(1);
  });
});

it('reopens manual update steps when copying the template URL fails', async () => {
  const stackId = `arn:aws:cloudformation:eu-west-1:${accountId}:stack/${stackName}/example`;
  const templateUrl = 'https://example.com/template.ec2.json';
  mockData.mockReturnValue(
    data({
      status: {
        ...status(generation),
        data: {
          state: 'ready',
          stackId,
          accountId,
          region: 'eu-west-1',
          roleArn: `arn:aws:iam::${accountId}:role/kilo-example`,
          egressIp: '203.0.113.10',
          lastVerifiedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      updateInstructions: mutation({
        data: {
          stackId,
          accountId,
          region: 'eu-west-1',
          updateAvailable: true,
          changeSetCommand: 'aws cloudformation create-change-set',
          templateUrl,
          proxy: { connected: true },
        },
      }),
    })
  );
  renderPanel();
  const input = domDocument.querySelector<HTMLInputElement>(
    '[aria-label="CloudFormation template URL"]'
  );
  const details = input?.closest('details');
  if (!input || !details) throw new Error('Missing template URL disclosure');

  const copy = Promise.withResolvers<void>();
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: () => copy.promise },
  });
  const focus = jest.fn(() => details.open);
  const select = jest.fn();
  Object.assign(input, { focus, select });

  try {
    details.open = true;
    await openStep('Copy template URL');
    details.open = false;
    await act(async () => copy.reject(new Error('Clipboard access denied')));
    expect(focus).toHaveReturnedWith(true);
    expect(select).toHaveBeenCalledTimes(1);
    expect(input.value).toBe(templateUrl);
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

describe('AWS compute settings launch instructions cache', () => {
  it('reuses the cached launch link for the same pending draft on remount', async () => {
    const firstInstructions = mutation();
    let current = data({ instructions: firstInstructions });
    mockData.mockImplementation(() => current);

    renderPanel();
    expect(firstInstructions.mutate).toHaveBeenCalledTimes(1);

    current = data({ instructions: mutation({ isSuccess: true, data: launch }) });
    mockData.mockImplementation(() => current);
    rerenderPanel();

    const openLaunch = async () => {
      const signInChoices = Array.from(
        domDocument.querySelectorAll<HTMLInputElement>('input[type="radio"]')
      );
      await act(async () => signInChoices[1]?.click());
      await openStep('Continue to launch');
    };

    await openLaunch();
    expect(domDocument.body.textContent).toContain('Launch stack in AWS');

    unmountPanel();
    const secondInstructions = mutation();
    current = data({ instructions: secondInstructions });
    mockData.mockImplementation(() => current);
    renderPanel();

    expect(secondInstructions.mutate).not.toHaveBeenCalled();
    await openLaunch();
    const launchLink = Array.from(domDocument.querySelectorAll('a')).find(link =>
      link.textContent?.includes('Launch stack in AWS')
    );
    expect(launchLink?.getAttribute('href')).toBe(launch.launchUrl);
  });

  it('does not reuse launch instructions for a different draft generation', async () => {
    mockData.mockReturnValue(data({ instructions: mutation({ isSuccess: true, data: launch }) }));
    renderPanel();
    unmountPanel();

    mockData.mockReturnValue(data({ status: status(nextGeneration), instructions: mutation() }));
    renderPanel();
    const signInChoices = Array.from(
      domDocument.querySelectorAll<HTMLInputElement>('input[type="radio"]')
    );
    await act(async () => signInChoices[1]?.click());
    await openStep('Continue to launch');
    const launchLink = Array.from(domDocument.querySelectorAll('a')).find(link =>
      link.textContent?.includes('Launch stack in AWS')
    );
    expect(launchLink).toBeUndefined();
    expect(domDocument.body.textContent).toContain('Prepare launch link');
  });
});

describe('AWS compute settings visibility gating', () => {
  const setHidden = (hidden: boolean) => {
    Object.defineProperty(domDocument, 'hidden', { configurable: true, value: hidden });
    Object.defineProperty(domDocument, 'visibilityState', {
      configurable: true,
      value: hidden ? 'hidden' : 'visible',
    });
  };
  const dispatchVisibilityChange = async () => {
    await act(async () => {
      domDocument.dispatchEvent(new domWindow.Event('visibilitychange'));
    });
  };

  afterEach(() => {
    setHidden(false);
  });

  it('does not dispatch a check while hidden and resumes when visible', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    mockData.mockReturnValue(data({ validate }));
    setHidden(true);

    renderPanel();
    await openStep('4. Connect');
    await advance(60_000);
    expect(validate.mutate).not.toHaveBeenCalled();

    setHidden(false);
    await dispatchVisibilityChange();
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);
  });

  it('cancels a scheduled check while hidden and resumes it when visible', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    current = data({
      validate: {
        ...validate,
        submittedAt: 2,
        isIdle: false,
        isSuccess: true,
        data: { state: 'waiting', reason: 'stack_in_progress' },
      },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();

    setHidden(true);
    await dispatchVisibilityChange();
    await advance(30_000);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    setHidden(false);
    await dispatchVisibilityChange();
    await advance(15_000);
    expect(validate.mutate).toHaveBeenCalledTimes(2);
  });

  it('expires the check window without dispatching after returning visible past the deadline', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    current = data({
      validate: {
        ...validate,
        submittedAt: 2,
        isIdle: false,
        isSuccess: true,
        data: { state: 'waiting', reason: 'stack_in_progress' },
      },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();

    setHidden(true);
    await dispatchVisibilityChange();
    await advance(25 * 60_000);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    setHidden(false);
    await dispatchVisibilityChange();
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);
    expect(domDocument.body.textContent).toContain('Kilo stopped checking');
  });
});

describe('AWS compute settings retry backoff', () => {
  const outage = {
    message: 'AWS setup is unavailable. Try again later.',
    data: { code: 'SERVICE_UNAVAILABLE', upstreamCode: 'byoc_aws_setup_unavailable' },
  };

  it('backs off consecutive retryable Kilo failures at 15s, 30s, 60s and 120s cap', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    let calls = 1;
    expect(validate.mutate).toHaveBeenCalledTimes(calls);

    let submittedAt = 10;
    const failWithDelay = async (delayMs: number) => {
      submittedAt += 1;
      current = data({
        validate: { ...validate, submittedAt, isIdle: false, isPending: true },
      });
      mockData.mockImplementation(() => current);
      rerenderPanel();
      submittedAt += 1;
      current = data({
        validate: {
          ...validate,
          submittedAt,
          isIdle: false,
          isError: true,
          error: outage,
        },
      });
      mockData.mockImplementation(() => current);
      rerenderPanel();

      await advance(delayMs - 1);
      expect(validate.mutate).toHaveBeenCalledTimes(calls);
      await advance(1);
      calls += 1;
      expect(validate.mutate).toHaveBeenCalledTimes(calls);
    };

    await failWithDelay(15_000);
    await failWithDelay(30_000);
    await failWithDelay(60_000);
    await failWithDelay(120_000);
    await failWithDelay(120_000);
  });

  it('resets the backoff after a successful waiting check', async () => {
    jest.useFakeTimers();
    const validate = mutation({ isIdle: true });
    let current = data({ validate });
    mockData.mockImplementation(() => current);

    renderPanel();
    await openStep('4. Connect');
    await advance(1);
    expect(validate.mutate).toHaveBeenCalledTimes(1);

    current = data({
      validate: { ...validate, submittedAt: 11, isIdle: false, isError: true, error: outage },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    await advance(15_000);
    expect(validate.mutate).toHaveBeenCalledTimes(2);

    current = data({
      validate: { ...validate, submittedAt: 12, isIdle: false, isPending: true },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    current = data({
      validate: {
        ...validate,
        submittedAt: 13,
        isIdle: false,
        isSuccess: true,
        data: { state: 'waiting', reason: 'stack_in_progress' },
      },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    await advance(15_000);
    expect(validate.mutate).toHaveBeenCalledTimes(3);

    current = data({
      validate: { ...validate, submittedAt: 14, isIdle: false, isPending: true },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();
    current = data({
      validate: { ...validate, submittedAt: 15, isIdle: false, isError: true, error: outage },
    });
    mockData.mockImplementation(() => current);
    rerenderPanel();

    await advance(15_000);
    expect(validate.mutate).toHaveBeenCalledTimes(4);
  });
});
