type SettingsModalProps = {
  isOpen: boolean;
  onClose: () => void;
  fallbackFocusRef?: React.RefObject<HTMLDivElement | null>;
};

let mockSettingsModalProps: SettingsModalProps | null = null;

function getSettingsModalProps() {
  return mockSettingsModalProps;
}

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));
jest.mock('./KiloPassSubscriptionSettingsModal', () => ({
  KiloPassSubscriptionSettingsModal: (props: SettingsModalProps) => {
    mockSettingsModalProps = props;
    return null;
  },
}));

jest.mock('@/lib/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  formatDollars: (value: number) => `$${value}`,
  formatIsoDateString_UsaDateOnlyFormat: (value: string) => `DATE(${value})`,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getScheduledChange: {
        queryOptions: () => ({ queryKey: ['kiloPass', 'getScheduledChange'] }),
      },
    },
  }),
  useRawTRPCClient: () => ({}),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => {
    throw new Error('KiloPassActiveSubscriptionCard must not query getScheduledChange');
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock('./useKiloPassSubscriptionInfo', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  const { deriveKiloPassSubscriptionInfoView } = jest.requireActual(
    './kiloPassSubscriptionInfoView'
  ) as typeof KiloPassSubscriptionInfoViewModule;
  const Context = ActualReact.createContext<KiloPassSubscription | null>(null);

  return {
    KiloPassSubscriptionInfoProvider: (props: {
      subscription: KiloPassSubscription;
      children: React.ReactNode;
    }) =>
      ActualReact.createElement(Context.Provider, { value: props.subscription }, props.children),
    useKiloPassSubscriptionInfo: () => {
      const subscription = ActualReact.useContext(Context);
      if (!subscription) {
        throw new Error('Missing subscription in test provider');
      }
      return {
        subscription,
        view: deriveKiloPassSubscriptionInfoView(subscription),
        actions: {},
      };
    },
  };
});

import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { describe, expect, jest, test } from '@jest/globals';

import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassActiveSubscriptionCard as KiloPassActiveSubscriptionCardComponent } from './KiloPassActiveSubscriptionCard';
import type { KiloPassSubscription } from './kiloPassSubscription';
import type * as KiloPassSubscriptionInfoViewModule from './kiloPassSubscriptionInfoView';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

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
    'self',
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
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    window,
    document,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

function buildSubscription(): KiloPassSubscription {
  return {
    subscriptionId: 'kps_scheduled',
    stripeSubscriptionId: 'sub_scheduled',
    paymentProvider: KiloPassPaymentProvider.Stripe,
    providerSubscriptionId: 'sub_scheduled',
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Yearly,
    status: 'active',
    cancelAtPeriodEnd: false,
    currentStreakMonths: 1,
    nextYearlyIssueAt: '2026-12-31T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    resumesAt: null,
    nextBonusCreditsUsd: null,
    nextBillingAt: '2026-12-31T00:00:00.000Z',
    isFirstTimeSubscriberEver: false,
    currentPeriodBaseCreditsUsd: 19,
    currentPeriodUsageUsd: 0,
    currentPeriodHostingCostUsd: 0,
    currentPeriodBonusCreditsUsd: null,
    currentPeriodBonus: {
      status: 'available',
      kind: null,
      actualAmountUsd: null,
      projectedAmountUsd: null,
    },
    isBonusUnlocked: false,
    isBonusAvailableToUnlock: false,
    refillAt: '2026-12-31T00:00:00.000Z',
    scheduledChange: {
      id: 'sc_scheduled',
      fromTier: KiloPassTier.Tier19,
      fromCadence: KiloPassCadence.Yearly,
      toTier: KiloPassTier.Tier49,
      toCadence: KiloPassCadence.Yearly,
      effectiveAt: '2026-02-01T00:00:00.000Z',
      status: KiloPassScheduledChangeStatus.Active,
    },
  };
}

describe('KiloPassActiveSubscriptionCard', () => {
  test('reads the scheduled change from subscription state without a follow-up query', async () => {
    const { KiloPassActiveSubscriptionCard } =
      (await import('./KiloPassActiveSubscriptionCard')) as {
        KiloPassActiveSubscriptionCard: typeof KiloPassActiveSubscriptionCardComponent;
      };
    const html = renderToStaticMarkup(
      createElement(KiloPassActiveSubscriptionCard, { subscription: buildSubscription() })
    );

    expect(html).toContain('(change to Pro Yearly)');
    expect(html).toContain('DATE(2026-02-01T00:00:00.000Z)');
  });

  test('wires the header fallback focus container through the settings modal', async () => {
    mockSettingsModalProps = null;
    const dom = installDom();
    let root: Root | undefined;
    try {
      const { KiloPassActiveSubscriptionCard } = await import('./KiloPassActiveSubscriptionCard');
      const { createRoot } = await import('react-dom/client');
      root = createRoot(dom.container);
      await act(async () => {
        root?.render(
          createElement(KiloPassActiveSubscriptionCard, { subscription: buildSubscription() })
        );
      });

      const initialProps = getSettingsModalProps();
      if (!initialProps) throw new Error('Missing settings modal props');
      expect(initialProps.isOpen).toBe(false);
      const fallback = initialProps.fallbackFocusRef?.current;
      if (!fallback) throw new Error('Missing fallback focus container');
      expect(fallback.tagName).toBe('DIV');
      expect(fallback.getAttribute('tabindex')).toBe('-1');
      expect(fallback.isConnected).toBe(true);
      expect(dom.container.contains(fallback)).toBe(true);
      expect(fallback.textContent).toContain('Kilo Pass');
      expect(
        fallback.querySelector('button[aria-label="Manage Kilo Pass subscription"]')
      ).not.toBeNull();

      const settingsButton = dom.container.querySelector(
        'button[aria-label="Manage Kilo Pass subscription"]'
      );
      if (!settingsButton) throw new Error('Missing settings button');

      await act(async () => {
        settingsButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      });

      expect(getSettingsModalProps()?.isOpen).toBe(true);
      expect(getSettingsModalProps()?.fallbackFocusRef?.current).toBe(fallback);

      await act(async () => {
        getSettingsModalProps()?.onClose();
      });

      expect(getSettingsModalProps()?.isOpen).toBe(false);
      expect(getSettingsModalProps()?.fallbackFocusRef?.current).toBe(fallback);
      expect(fallback.isConnected).toBe(true);
      expect(dom.container.contains(fallback)).toBe(true);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
