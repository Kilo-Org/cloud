import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';

// The real component with a linkedom window: the point is the user-visible
// message for each delivery outcome, including a mutation that rejects after
// the request may already have been posted.

const mockMutateAsync = jest.fn<(input: unknown) => Promise<unknown>>();
const mockPush = jest.fn();
const mockToastError = jest.fn();
// Jest factories cannot close over module imports, so share createElement here.
const mockReact = { createElement: React.createElement };

jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ mutateAsync: mockMutateAsync, isPending: false }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloclaw: { installFromSource: { mutationOptions: () => ({}) } },
  }),
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));
jest.mock('sonner', () => ({ toast: { error: mockToastError } }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/icons/KiloClawbsterIcon', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/ui/button', () => ({
  Button: (props: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    type?: 'button' | 'submit';
  }) =>
    mockReact.createElement(
      'button',
      { type: props.type ?? 'button', onClick: props.onClick, disabled: props.disabled },
      props.children
    ),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/card', () => {
  const Box = ({ children }: { children?: React.ReactNode }) => children;
  return {
    Card: Box,
    CardHeader: Box,
    CardTitle: Box,
    CardDescription: Box,
    CardContent: Box,
    CardFooter: Box,
  };
});

const UNCONFIRMED =
  'We couldn’t confirm whether this install was delivered. Check your KiloClaw chat before trying again.';

const PROPS = {
  source: 'byte' as const,
  sourceLabel: 'byte',
  payload: {
    slug: 'deep-research',
    title: 'Source Hunter',
    description: 'Deep research that finds primary sources.',
    prompt: 'Research [topic] for me.',
    signature: 'sig-base64',
    signatureKeyId: 'kid-abc',
    signedAt: '2026-05-28T00:00:00.000Z',
    signatureVersion: 1,
  },
};

async function withInstallClient(run: (clickConfirm: () => Promise<void>) => Promise<void>) {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');

  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  try {
    // React DOM probes the DOM when it loads, so install the test window first.
    const { createRoot } = await import('react-dom/client');
    const { InstallClient } = await import('./InstallClient');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing install root');

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(InstallClient, PROPS));
      });
      const button = Array.from(container.querySelectorAll('button')).find(candidate =>
        candidate.textContent?.includes('Confirm Install')
      );
      if (!button) throw new Error('Confirm Install button missing');

      await run(async () => {
        await act(async () => {
          (button as HTMLButtonElement).click();
          await Promise.resolve();
          await Promise.resolve();
        });
      });
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('InstallClient delivery outcomes', () => {
  test('a lost RPC response says delivery is unconfirmed, not "try again"', async () => {
    mockMutateAsync.mockRejectedValue(new TypeError('fetch failed'));

    await withInstallClient(async clickConfirm => {
      await clickConfirm();
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(UNCONFIRMED);
    expect(mockToastError).not.toHaveBeenCalledWith(expect.stringContaining('Please try again'));
    expect(mockPush).not.toHaveBeenCalled();
  });

  test('a typed unconfirmed result says delivery is unconfirmed', async () => {
    mockMutateAsync.mockResolvedValue({ ok: false, code: 'unconfirmed' });

    await withInstallClient(async clickConfirm => {
      await clickConfirm();
    });

    expect(mockToastError).toHaveBeenCalledWith(UNCONFIRMED);
    expect(mockPush).not.toHaveBeenCalled();
  });

  test('a typed retryable pre-send failure offers a retry', async () => {
    mockMutateAsync.mockResolvedValue({ ok: false, code: 'retryable' });

    await withInstallClient(async clickConfirm => {
      await clickConfirm();
    });

    expect(mockToastError).toHaveBeenCalledWith('Could not start the install. Please try again.');
    expect(mockToastError).not.toHaveBeenCalledWith(UNCONFIRMED);
  });
});
