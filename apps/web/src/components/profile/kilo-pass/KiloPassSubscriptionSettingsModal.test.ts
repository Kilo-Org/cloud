import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockDialogCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;
let mockChurnkeyParams: { onBeforeOpen?: () => void } | undefined;
const mockScheduleChangeMutateAsync = jest.fn<() => Promise<{ effectiveAt: string }>>(async () => ({
  effectiveAt: '2026-02-01',
}));

const mockSubscriptionInfo = {
  subscription: {
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    status: 'active',
    cancelAtPeriodEnd: false,
    nextBillingAt: null,
    nextYearlyIssueAt: null,
    scheduledChange: null,
  },
  view: {
    header: { tierLabel: 'Pro', cadenceLabel: 'Monthly' },
    actions: { cancel: null, resume: null, resumePaused: null },
  },
  actions: {
    cancelSubscription: jest.fn(),
    openCustomerPortal: jest.fn(),
    isOpeningCustomerPortal: false,
    resumeCancelledSubscription: jest.fn(),
    resumePausedSubscription: jest.fn(),
    isResumingSubscription: false,
    isCancelingSubscription: false,
  },
};

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('sonner', () => ({ toast: jest.fn() }));
jest.mock('@/lib/utils', () => ({
  formatIsoDateString_UsaDateOnlyFormat: (value: string) => value,
}));
jest.mock('@/components/subscriptions/helpers', () => ({
  formatKiloPassCadenceLabel: (cadence: string) => cadence,
  formatKiloPassPrice: () => '$19',
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      scheduleChange: { mutationOptions: () => ({}) },
      cancelScheduledChange: { mutationOptions: () => ({}) },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ isPending: false, mutateAsync: mockScheduleChangeMutateAsync }),
  useQueryClient: () => ({}),
}));
jest.mock('./kiloPassSubscriptionCache', () => ({
  invalidateKiloPassSubscriptionCache: jest.fn(async () => {}),
}));
jest.mock('./useKiloPassSubscriptionInfo', () => ({
  useKiloPassSubscriptionInfo: () => mockSubscriptionInfo,
}));
jest.mock('./useKiloPassChurnkeyCancelFlow', () => ({
  useKiloPassChurnkeyCancelFlow: (params: { onBeforeOpen?: () => void }) => {
    mockChurnkeyParams = params;
    return {
      openCancelFlow: jest.fn(),
      isOpeningCancelFlow: false,
    };
  },
}));
jest.mock('@/components/profile/kilo-pass/KiloPassSubscriptionSettingsUpdatePanel', () => ({
  UpdateFooter: (props: { onScheduleChange?: () => void }) =>
    React.createElement(
      'button',
      { type: 'button', onClick: props.onScheduleChange },
      'Schedule change'
    ),
  UpdatePanel: (props: { onSelectTier?: (tier: KiloPassTier) => void }) =>
    React.createElement(
      'button',
      { type: 'button', onClick: () => props.onSelectTier?.(KiloPassTier.Tier49) },
      'Select Tier 49'
    ),
}));
jest.mock('@/components/profile/kilo-pass/KiloPassSubscriptionSettingsMainPanel', () => ({
  MainPanel: () => null,
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...props }, children),
}));
jest.mock('@/components/ui/dialog', () => {
  const Context = React.createContext(false);
  return {
    Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
      React.createElement(Context.Provider, { value: open }, children),
    DialogContent: ({
      children,
      onCloseAutoFocus,
    }: {
      children?: React.ReactNode;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockDialogCloseAutoFocus = onCloseAutoFocus;
      return React.useContext(Context)
        ? React.createElement('div', { role: 'dialog' }, children)
        : null;
    },
    DialogDescription: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('p', {}, children),
    DialogFooter: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', {}, children),
    DialogHeader: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', {}, children),
    DialogTitle: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('h2', {}, children),
  };
});

import type { KiloPassSubscriptionSettingsModal as KiloPassSubscriptionSettingsModalComponent } from './KiloPassSubscriptionSettingsModal';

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
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    Event: (parsed.window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    document: parsed.document,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

let KiloPassSubscriptionSettingsModal!: typeof KiloPassSubscriptionSettingsModalComponent;

beforeAll(async () => {
  ({ KiloPassSubscriptionSettingsModal } = await import('./KiloPassSubscriptionSettingsModal'));
});

afterEach(() => {
  mockDialogCloseAutoFocus = undefined;
  mockChurnkeyParams = undefined;
  mockScheduleChangeMutateAsync.mockClear();
});

describe('KiloPassSubscriptionSettingsModal', () => {
  it('restores focus to the invoking control when the dialog closes', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Manage Kilo Pass';
      dom.document.body.appendChild(opener);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassSubscriptionSettingsModal, {
            isOpen: true,
            onClose: jest.fn(),
          })
        );
      });

      const focusSpy = jest.spyOn(opener, 'focus');
      const preventDefault = jest.fn();
      expect(mockDialogCloseAutoFocus).toBeDefined();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(focusSpy).toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('moves focus to the fallback when the invoking control becomes disabled while open', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Manage Kilo Pass';
      dom.document.body.appendChild(opener);
      const fallback = dom.document.createElement('div');
      fallback.tabIndex = -1;
      dom.document.body.appendChild(fallback);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassSubscriptionSettingsModal, {
            isOpen: true,
            onClose: jest.fn(),
            fallbackFocusRef: { current: fallback },
          })
        );
      });

      opener.disabled = true;
      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const fallbackFocusSpy = jest.spyOn(fallback, 'focus');
      const preventDefault = jest.fn();
      expect(mockDialogCloseAutoFocus).toBeDefined();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(openerFocusSpy).not.toHaveBeenCalled();
      expect(fallbackFocusSpy).toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('moves focus to the fallback when the invoking control is detached while open', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Manage Kilo Pass';
      dom.document.body.appendChild(opener);
      const fallback = dom.document.createElement('div');
      fallback.tabIndex = -1;
      dom.document.body.appendChild(fallback);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassSubscriptionSettingsModal, {
            isOpen: true,
            onClose: jest.fn(),
            fallbackFocusRef: { current: fallback },
          })
        );
      });

      opener.remove();
      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const fallbackFocusSpy = jest.spyOn(fallback, 'focus');
      const preventDefault = jest.fn();
      expect(mockDialogCloseAutoFocus).toBeDefined();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(openerFocusSpy).not.toHaveBeenCalled();
      expect(fallbackFocusSpy).toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('moves focus to the stable fallback after a scheduled change closes the dialog', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Change Plan';
      dom.document.body.appendChild(opener);
      const fallback = dom.document.createElement('div');
      fallback.tabIndex = -1;
      dom.document.body.appendChild(fallback);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });
      const onClose = jest.fn();

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassSubscriptionSettingsModal, {
            isOpen: true,
            onClose,
            fallbackFocusRef: { current: fallback },
          })
        );
      });

      const selectButton = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Select Tier 49'
      );
      expect(selectButton).toBeDefined();
      await act(async () => {
        selectButton?.click();
      });
      const scheduleButton = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Schedule change'
      );
      expect(scheduleButton).toBeDefined();
      await act(async () => {
        scheduleButton?.click();
        await Promise.resolve();
      });
      expect(onClose).toHaveBeenCalled();

      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const fallbackFocusSpy = jest.spyOn(fallback, 'focus');
      const preventDefault = jest.fn();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(openerFocusSpy).not.toHaveBeenCalled();
      expect(fallbackFocusSpy).toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  async function verifyScheduledChangeFocusRestore(
    createFallback: (document: Document) => HTMLElement | undefined
  ) {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Change Plan';
      dom.document.body.appendChild(opener);
      const fallback = createFallback(dom.document);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });
      const onClose = jest.fn();

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassSubscriptionSettingsModal, {
            isOpen: true,
            onClose,
            ...(fallback ? { fallbackFocusRef: { current: fallback } } : {}),
          })
        );
      });

      const selectButton = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Select Tier 49'
      );
      expect(selectButton).toBeDefined();
      await act(async () => {
        selectButton?.click();
      });
      const scheduleButton = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Schedule change'
      );
      expect(scheduleButton).toBeDefined();
      await act(async () => {
        scheduleButton?.click();
        await Promise.resolve();
      });
      expect(onClose).toHaveBeenCalled();

      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const fallbackFocusSpy = fallback ? jest.spyOn(fallback, 'focus') : undefined;
      const preventDefault = jest.fn();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      if (fallbackFocusSpy) {
        expect(fallbackFocusSpy).not.toHaveBeenCalled();
      }
      expect(openerFocusSpy).toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  }

  it('restores opener focus after a scheduled change without a fallback element', async () => {
    await verifyScheduledChangeFocusRestore(() => undefined);
  });

  it('restores opener focus after a scheduled change with a disconnected fallback', async () => {
    await verifyScheduledChangeFocusRestore(document => {
      const fallback = document.createElement('div');
      fallback.tabIndex = -1;
      return fallback;
    });
  });

  async function verifyScheduledChangeDoesNotFocusUnusableOpener(
    configureOpener: (opener: HTMLButtonElement) => void
  ) {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Change Plan';
      dom.document.body.appendChild(opener);
      configureOpener(opener);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });
      const onClose = jest.fn();

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassSubscriptionSettingsModal, {
            isOpen: true,
            onClose,
          })
        );
      });

      const selectButton = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Select Tier 49'
      );
      expect(selectButton).toBeDefined();
      await act(async () => {
        selectButton?.click();
      });
      const scheduleButton = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Schedule change'
      );
      expect(scheduleButton).toBeDefined();
      await act(async () => {
        scheduleButton?.click();
        await Promise.resolve();
      });
      expect(onClose).toHaveBeenCalled();

      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const preventDefault = jest.fn();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(openerFocusSpy).not.toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  }

  it('does not focus a disabled opener after a scheduled change without a fallback', async () => {
    await verifyScheduledChangeDoesNotFocusUnusableOpener(opener => {
      opener.disabled = true;
    });
  });

  it('does not focus a detached opener after a scheduled change without a fallback', async () => {
    await verifyScheduledChangeDoesNotFocusUnusableOpener(opener => {
      opener.remove();
    });
  });

  it('does not restore focus when handing off to the Churnkey cancel flow', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const opener = dom.document.createElement('button');
      opener.textContent = 'Change Plan';
      dom.document.body.appendChild(opener);
      const fallback = dom.document.createElement('div');
      fallback.tabIndex = -1;
      dom.document.body.appendChild(fallback);
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });
      const onClose = jest.fn();

      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassSubscriptionSettingsModal, {
            isOpen: true,
            onClose,
            fallbackFocusRef: { current: fallback },
          })
        );
      });

      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const fallbackFocusSpy = jest.spyOn(fallback, 'focus');
      act(() => {
        mockChurnkeyParams?.onBeforeOpen?.();
      });
      expect(onClose).toHaveBeenCalled();

      const preventDefault = jest.fn();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(openerFocusSpy).not.toHaveBeenCalled();
      expect(fallbackFocusSpy).not.toHaveBeenCalled();
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
