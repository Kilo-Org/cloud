jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: { children?: React.ReactNode }) => props.children ?? null,
}));

jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));
type MockSettingsModalProps = {
  fallbackFocusRef?: React.RefObject<HTMLDivElement | null>;
};

let mockSettingsModalProps: MockSettingsModalProps | undefined;

jest.mock('./KiloPassSubscriptionSettingsModal', () => ({
  KiloPassSubscriptionSettingsModal: (props: MockSettingsModalProps) => {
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
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';

import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassActiveSubscriptionCard as KiloPassActiveSubscriptionCardComponent } from './KiloPassActiveSubscriptionCard';
import type { KiloPassSubscription } from './kiloPassSubscription';
import type * as KiloPassSubscriptionInfoViewModule from './kiloPassSubscriptionInfoView';

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

(globalThis as typeof globalThis & { React: typeof React }).React = React;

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
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

afterEach(() => {
  mockSettingsModalProps = undefined;
});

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

  test('passes the mounted focusable header as the settings modal fallback focus target', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const { KiloPassActiveSubscriptionCard } =
        (await import('./KiloPassActiveSubscriptionCard')) as {
          KiloPassActiveSubscriptionCard: typeof KiloPassActiveSubscriptionCardComponent;
        };
      root = createRoot(dom.container);
      act(() => {
        root?.render(
          createElement(KiloPassActiveSubscriptionCard, { subscription: buildSubscription() })
        );
      });

      const fallbackFocusRef = mockSettingsModalProps?.fallbackFocusRef;
      expect(fallbackFocusRef).toBeDefined();
      const header = fallbackFocusRef?.current;
      if (!header) {
        throw new Error('Expected fallbackFocusRef.current to reference the header element');
      }
      expect(header.isConnected).toBe(true);
      expect(dom.container.contains(header)).toBe(true);
      expect(header.getAttribute('tabindex')).toBe('-1');
      const heading = Array.from(header.querySelectorAll('span')).find(
        element => element.textContent?.trim() === 'Kilo Pass'
      );
      expect(heading).not.toBeUndefined();
      expect(header.contains(heading ?? null)).toBe(true);
      const manageButton = header.querySelector(
        'button[aria-label="Manage Kilo Pass subscription"]'
      );
      expect(manageButton).not.toBeNull();
      expect(header.contains(manageButton)).toBe(true);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
