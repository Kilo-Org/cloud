jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    stepUp: { getStatus: { queryOptions: () => ({ queryKey: ['step-up-status'] }) } },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/trpc/step-up-link', () => ({ registerStepUpHandler: jest.fn() }));
jest.mock('./StepUpDialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return { StepUpDialog: () => ReactActual.createElement('div', null, 'dialog') };
});

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { StepUpProvider as ProviderComponent } from './StepUpProvider';

const mockRegister = (
  jest.requireMock('@/lib/trpc/step-up-link') as { registerStepUpHandler: jest.Mock }
).registerStepUpHandler;
let StepUpProvider!: typeof ProviderComponent;
let mounted: { root: Root; container: HTMLElement; cleanup: () => void } | undefined;

const DOM_GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Element'];

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, any>; document: Document };
  };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of DOM_GLOBALS) {
    previous.set(name, globals[name]);
    globals[name] = name === 'window' ? window : name === 'document' ? document : window[name];
  }
  const hadActEnv = 'IS_REACT_ACT_ENVIRONMENT' in globals;
  const previousActEnv = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    container: document.getElementById('root') as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
      if (hadActEnv) globals.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
      else delete globals.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

function render(active: boolean) {
  const unique = mounted
    ? { container: mounted.container, cleanup: mounted.cleanup }
    : installDom();
  const root = mounted?.root ?? createRoot(unique.container);
  act(() => {
    root.render(
      React.createElement(StepUpProvider, {
        active,
        children: React.createElement('span', null, 'child'),
      })
    );
  });
  mounted = { root, container: unique.container, cleanup: unique.cleanup };
}

beforeAll(async () => {
  ({ StepUpProvider } = await import('./StepUpProvider'));
});

afterEach(async () => {
  try {
    if (mounted) await act(async () => mounted!.root.unmount());
  } finally {
    mounted?.cleanup();
    mounted = undefined;
    mockRegister.mockClear();
  }
});

describe('StepUpProvider', () => {
  it('registers no handler and renders no dialog when inactive', () => {
    render(false);
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mounted!.container.textContent).not.toContain('dialog');
  });

  it('settles pending work when active turns false', async () => {
    render(true);
    const handler = mockRegister.mock.calls.at(-1)?.[0] as
      | ((requirement: { code: 'MFA_REQUIRED' }) => Promise<boolean>)
      | undefined;
    let pending: Promise<boolean> | undefined;
    act(() => {
      pending = handler?.({ code: 'MFA_REQUIRED' });
    });
    expect(pending).toBeDefined();

    render(false);

    await expect(pending).resolves.toBe(false);
  });

  it('registers a handler only when active and unregisters on teardown', async () => {
    render(true);
    expect(mockRegister).toHaveBeenCalledWith(expect.any(Function));
    expect(mounted!.container.textContent).toContain('dialog');

    const { root, cleanup } = mounted!;
    mounted = undefined;
    try {
      await act(async () => root.unmount());
    } finally {
      cleanup();
    }
    expect(mockRegister).toHaveBeenLastCalledWith(null);
  });
});
