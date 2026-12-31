import { describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { KiloPassSubscription } from './kiloPassSubscription';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined;
  let rejectPromise: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  if (!resolvePromise || !rejectPromise) {
    throw new Error('Deferred promise callbacks were not initialized');
  }
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

type MockActions = {
  isCancelingSubscription: boolean;
  isResumingSubscription: boolean;
  cancelSubscription: (params?: { onSuccess?: () => void }) => void;
  resumeCancelledSubscription: () => Promise<boolean>;
  resumePausedSubscription: () => Promise<boolean>;
};

let mockActions: MockActions | null = null;
let mockCancelMutation: () => Promise<void> = async () => undefined;
let mockResumeCancelledMutation: () => Promise<void> = async () => undefined;
let mockResumePausedMutation: () => Promise<void> = async () => undefined;
let mockInvalidateImpl: (params: {
  history?: 'none' | 'billing' | 'all';
}) => Promise<void> = async () => undefined;

const mockInvalidate = jest.fn((params: { history?: 'none' | 'billing' | 'all' }) =>
  mockInvalidateImpl(params)
);

jest.mock('sonner', () => {
  const toast = Object.assign(jest.fn(), {
    success: jest.fn(),
    error: jest.fn(),
  });
  return { toast };
});

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({}),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getState: { queryKey: () => ['getState'] },
      getScheduledChange: { queryKey: () => ['getScheduledChange'] },
      getReferralRewardSummary: { queryKey: () => ['getReferralRewardSummary'] },
      getBillingHistory: { queryKey: () => ['getBillingHistory'] },
      getCreditHistory: { queryKey: () => ['getCreditHistory'] },
    },
  }),
  useRawTRPCClient: () => ({
    kiloPass: {
      cancelSubscription: { mutate: () => mockCancelMutation() },
      resumeCancelledSubscription: { mutate: () => mockResumeCancelledMutation() },
      resumePausedSubscription: { mutate: () => mockResumePausedMutation() },
    },
  }),
}));

jest.mock('./useKiloPassChurnkeyCancelFlow', () => ({
  KiloPassChurnkeyCancelFlowProvider: (props: { children?: React.ReactNode }) => props.children,
}));

jest.mock('./kiloPassSubscriptionCache', () => ({
  invalidateKiloPassSubscriptionCache: (params: { history?: 'none' | 'billing' | 'all' }) =>
    mockInvalidate(params),
}));

jest.mock('./kiloPassSubscriptionInfoView', () => ({
  deriveKiloPassSubscriptionInfoView: () => ({}),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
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
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    container,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe('KiloPassSubscriptionInfoProvider actions', () => {
  async function renderHook() {
    const dom = installDom();
    const [{ createRoot }, { KiloPassSubscriptionInfoProvider, useKiloPassSubscriptionInfo }] =
      await Promise.all([import('react-dom/client'), import('./useKiloPassSubscriptionInfo')]);

    function Harness() {
      const info = useKiloPassSubscriptionInfo();
      mockActions = {
        isCancelingSubscription: info.actions.isCancelingSubscription,
        isResumingSubscription: info.actions.isResumingSubscription,
        cancelSubscription: info.actions.cancelSubscription,
        resumeCancelledSubscription: info.actions.resumeCancelledSubscription,
        resumePausedSubscription: info.actions.resumePausedSubscription,
      };
      return null;
    }

    const root: Root = createRoot(dom.container);
    await act(async () => {
      root.render(
        createElement(KiloPassSubscriptionInfoProvider, {
          subscription: {} as KiloPassSubscription,
          children: createElement(Harness),
        })
      );
      await flushMicrotasks();
    });

    return {
      getActions: () => {
        if (!mockActions) throw new Error('Hook actions were not captured');
        return mockActions;
      },
      unmount: () => {
        if (root) act(() => root?.unmount());
        dom.cleanup();
      },
    };
  }

  it('finishes cancel without waiting for cache invalidation and refreshes billing', async () => {
    const invalidation = createDeferred<void>();
    mockCancelMutation = async () => undefined;
    mockInvalidateImpl = () => invalidation.promise;
    mockInvalidate.mockClear();
    const onSuccess = jest.fn();

    const hook = await renderHook();
    try {
      await act(async () => {
        hook.getActions().cancelSubscription({ onSuccess });
        await flushMicrotasks();
      });

      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(hook.getActions().isCancelingSubscription).toBe(false);
      expect(mockInvalidate).toHaveBeenCalledTimes(1);
      expect(mockInvalidate).toHaveBeenCalledWith(expect.objectContaining({ history: 'billing' }));
      invalidation.resolve();
      await act(async () => {
        await flushMicrotasks();
      });
    } finally {
      hook.unmount();
    }
  });

  it('finishes both resume flows without waiting for cache invalidation', async () => {
    for (const actionName of ['resumeCancelledSubscription', 'resumePausedSubscription'] as const) {
      const invalidation = createDeferred<void>();
      mockInvalidateImpl = () => invalidation.promise;
      mockInvalidate.mockClear();
      mockResumeCancelledMutation = async () => undefined;
      mockResumePausedMutation = async () => undefined;

      const hook = await renderHook();
      try {
        let result: boolean | undefined;
        await act(async () => {
          const action = hook.getActions()[actionName];
          void action().then(value => {
            result = value;
          });
          await flushMicrotasks();
        });

        expect(result).toBe(true);
        expect(hook.getActions().isResumingSubscription).toBe(false);
        expect(mockInvalidate).toHaveBeenCalledTimes(1);
        expect(mockInvalidate.mock.calls[0]?.[0].history).toBeUndefined();
        invalidation.resolve();
        await act(async () => {
          await flushMicrotasks();
        });
      } finally {
        hook.unmount();
      }
    }
  });

  it('swallows background invalidation rejections without error toasts or false', async () => {
    const { toast } = (await import('sonner')) as unknown as {
      toast: { error: jest.Mock };
    };
    toast.error.mockClear();
    mockInvalidateImpl = () => Promise.reject(new Error('refetch failed'));
    mockResumeCancelledMutation = async () => undefined;

    const hook = await renderHook();
    try {
      let result: boolean | undefined;
      await act(async () => {
        void hook
          .getActions()
          .resumeCancelledSubscription()
          .then(value => {
            result = value;
          });
        await flushMicrotasks();
      });

      expect(result).toBe(true);
      expect(toast.error).not.toHaveBeenCalled();
      expect(hook.getActions().isResumingSubscription).toBe(false);
    } finally {
      hook.unmount();
    }
  });

  it('preserves mutation error handling for cancel and resume', async () => {
    const { toast } = (await import('sonner')) as unknown as {
      toast: { error: jest.Mock };
    };
    toast.error.mockClear();
    mockInvalidate.mockClear();
    mockCancelMutation = async () => {
      throw new Error('cancel failed');
    };
    mockResumePausedMutation = async () => {
      throw new Error('resume failed');
    };

    const hook = await renderHook();
    try {
      const onSuccess = jest.fn();
      await act(async () => {
        hook.getActions().cancelSubscription({ onSuccess });
        await flushMicrotasks();
      });
      expect(onSuccess).not.toHaveBeenCalled();
      expect(mockInvalidate).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith('cancel failed');
      expect(hook.getActions().isCancelingSubscription).toBe(false);

      let result: boolean | undefined;
      await act(async () => {
        void hook
          .getActions()
          .resumePausedSubscription()
          .then(value => {
            result = value;
          });
        await flushMicrotasks();
      });
      expect(result).toBe(false);
      expect(mockInvalidate).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith('resume failed');
      expect(hook.getActions().isResumingSubscription).toBe(false);
    } finally {
      hook.unmount();
    }
  });
});
