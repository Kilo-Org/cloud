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
  return {
    StepUpDialog: (props: { open?: boolean }) =>
      ReactActual.createElement('div', { 'data-open': String(props.open) }, 'dialog'),
  };
});
const mockDynamicOptions: Array<Record<string, unknown>> = [];
const mockDialogLoads = jest.fn();
let mockDialogLoadFailure: Error | null = null;
jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (
    loader: () => Promise<{ StepUpDialog?: unknown; default?: unknown }>,
    options: Record<string, unknown>
  ) => {
    mockDynamicOptions.push(options);
    const ReactActual = jest.requireActual('react') as typeof React;
    return function MockDynamicStepUpDialog(props: Record<string, unknown>) {
      const [loaded, setLoaded] = ReactActual.useState<{ Component: any } | null>(null);
      const [error, setError] = ReactActual.useState<Error | null>(null);
      ReactActual.useEffect(() => {
        let cancelled = false;
        mockDialogLoads();
        Promise.resolve()
          .then(() => loader())
          .then(mod => {
            if (!cancelled) setLoaded({ Component: mod.StepUpDialog ?? mod.default });
          })
          .catch((err: Error) => {
            if (!cancelled) setError(err);
          });
        return () => {
          cancelled = true;
        };
      }, []);
      if (mockDialogLoadFailure) throw mockDialogLoadFailure;
      if (error) throw error;
      if (!loaded) return null;
      return ReactActual.createElement(loaded.Component, props);
    };
  },
}));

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

function currentHandler() {
  return mockRegister.mock.calls.at(-1)?.[0] as
    | ((requirement: { code: 'MFA_REQUIRED' }) => Promise<boolean>)
    | undefined;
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
    mockDialogLoads.mockClear();
    mockDialogLoadFailure = null;
  }
});

describe('StepUpProvider', () => {
  it('code-splits the dialog with ssr disabled', () => {
    expect(mockDynamicOptions.length).toBeGreaterThan(0);
    expect(mockDynamicOptions.every(options => options.ssr === false)).toBe(true);
  });

  it('registers no handler and loads no dialog when inactive', () => {
    render(false);
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockDialogLoads).not.toHaveBeenCalled();
    expect(mounted!.container.textContent).not.toContain('dialog');
  });

  it('registers a handler but does not load the dialog while active with no request', () => {
    render(true);
    expect(mockRegister).toHaveBeenCalledWith(expect.any(Function));
    expect(mockDialogLoads).not.toHaveBeenCalled();
    expect(mounted!.container.textContent).not.toContain('dialog');
  });

  it('loads and opens the dialog only when a step-up is requested', async () => {
    render(true);
    const handler = currentHandler();
    let pending: Promise<boolean> | undefined;
    await act(async () => {
      pending = handler?.({ code: 'MFA_REQUIRED' });
    });
    await act(async () => {});
    expect(mockDialogLoads).toHaveBeenCalledTimes(1);
    expect(mounted!.container.textContent).toContain('dialog');
    expect(mounted!.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');
    expect(pending).toBeDefined();
  });

  it('shares one pending promise across concurrent requests', async () => {
    render(true);
    const handler = currentHandler();
    let first: Promise<boolean> | undefined;
    let second: Promise<boolean> | undefined;
    await act(async () => {
      first = handler?.({ code: 'MFA_REQUIRED' });
      second = handler?.({ code: 'MFA_REQUIRED' });
    });
    expect(first).toBe(second);
    await act(async () => {});
    expect(mockDialogLoads).toHaveBeenCalledTimes(1);
  });

  it('settles pending work and unmounts the dialog when active turns false', async () => {
    render(true);
    let pending: Promise<boolean> | undefined;
    await act(async () => {
      pending = currentHandler()?.({ code: 'MFA_REQUIRED' });
    });
    await act(async () => {});
    expect(mounted!.container.textContent).toContain('dialog');

    await act(async () => {
      render(false);
    });

    await expect(pending).resolves.toBe(false);
    expect(mounted!.container.textContent).not.toContain('dialog');
  });

  it('contains a dialog load failure and settles pending work to false', async () => {
    mockDialogLoadFailure = new Error('chunk load failed');
    render(true);
    let pending: Promise<boolean> | undefined;
    await act(async () => {
      pending = currentHandler()?.({ code: 'MFA_REQUIRED' });
    });
    await act(async () => {});

    await expect(pending).resolves.toBe(false);
    expect(mounted!.container.textContent).toContain('child');
    expect(mounted!.container.textContent).not.toContain('dialog');

    mockDialogLoadFailure = null;
    await act(async () => {
      pending = currentHandler()?.({ code: 'MFA_REQUIRED' });
    });
    await act(async () => {});
    expect(mounted!.container.textContent).toContain('dialog');
  });

  it('registers a handler only when active and unregisters on teardown', async () => {
    render(true);
    expect(mockRegister).toHaveBeenCalledWith(expect.any(Function));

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
