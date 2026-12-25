/* eslint-disable max-lines -- The Buy credits screen's state and retry-path tests share the same screen, query client and IAP-owner mocks; splitting them would duplicate that harness. */
import { QueryClientProvider } from '@tanstack/react-query';
import type * as SharedUtils from '@kilocode/app-shared/utils';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ROW_FRAME_CLASS, ROW_FRAME_STACK_CLASS } from '@/components/ui/row-frame';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { LayoutFontScaleContext } from '@/lib/font-scale/system-font-scale-context';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { type BackendStoreCreditProduct } from '@/lib/credits/store-products';
import {
  BALANCE_RETRY_TARGET_CLASS,
  BALANCE_RETRY_TARGET_DP,
  LEGAL_LINK_BOX_CLASS,
  LEGAL_LINK_ROW_CLASS,
  TOUCH_TARGET_DP,
} from '@/lib/a11y/tap-target';
import { act, type TestRenderer } from '@/test/renderer';
import { compiledLengthDp } from '@/test/native-dimensions';
import {
  renderWithProviders as renderWithBaseProviders,
  waitFor,
} from '@/test/render-with-providers';
import { CreditPurchaseScreen } from './credit-purchase-screen';

// ── Mutable state ────────────────────────────────────────────────────

const mockedPlatform = vi.hoisted(() => ({ OS: 'ios' as string }));

const backend = vi.hoisted(() => ({
  response: {
    appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
    products: [] as BackendStoreCreditProduct[],
  },
}));

const owner = vi.hoisted(() => ({
  connected: true,
  fetchStoreProducts: vi.fn(),
  reconnectStore: vi.fn(),
  purchase: vi.fn(),
  completingProductId: null as string | null,
  purchaseWait: null as { productId: string; kind: 'store' | 'pending' } | null,
  errorMessageKey: null as string | null,
  completedPurchaseCount: 0,
  clearError: vi.fn(),
  buyAgainProductId: null as string | null,
  hasUnresolvedPurchase: false,
  purchaseResolution: 'unknown' as
    | 'unknown'
    | 'found'
    | 'not-found'
    | 'terminal-refusal'
    | 'credited',
  reconcilePurchase: vi.fn(),
  buyAgain: vi.fn(),
}));

const balance = vi.hoisted(() => ({
  balance: 1234,
  state: 'ok' as 'ok' | 'pending' | 'error',
  fetchCount: 0,
}));
const creditBlocks = vi.hoisted(() => ({
  entries: [] as { balance_mUsd: number; expiry_date: string | null }[],
  state: 'ok' as 'ok' | 'pending' | 'error',
}));

/**
 * What one of the card's two reads answers in the current state. A function
 * declaration, not a `vi.hoisted` const: the query factories hoist above the
 * module body, and a function declaration is initialized with it.
 */
function answerRead(state: 'ok' | 'pending' | 'error', answer: unknown): Promise<unknown> {
  if (state === 'error') {
    return Promise.reject(new Error('read failed'));
  }
  if (state === 'pending') {
    // A read that never answers is the card's loading state; the test only
    // inspects the painted frame, so the promise stays open.
    return new Promise(() => undefined);
  }
  return Promise.resolve(answer);
}

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));

// The iOS announcement channel behind AccessibleStatus. The screen renders the
// purchase error inline and suppresses the error toast, so this hook (plus
// Android's live region) is the only thing a screen reader can hear.
const statusAnnouncement = vi.hoisted(() => ({ useStatusAnnouncement: vi.fn() }));

// ── Mocks ───────────────────────────────────────────────────────────

// The screen sizes its pack-area reservation from the live font scale, so the
// dimensions read is mutable: the scale test drives it.
const dimensions = vi.hoisted(() => ({ fontScale: 1 }));

function FontScaleWrapper({ children }: { readonly children: ReactNode }) {
  return createElement(LayoutFontScaleContext.Provider, { value: dimensions.fontScale }, children);
}

function renderWithProviders(
  ui: ReactElement,
  options?: Parameters<typeof renderWithBaseProviders>[1]
) {
  return renderWithBaseProviders(ui, { ...options, wrapper: FontScaleWrapper });
}

vi.mock('react-native', () => ({
  Platform: mockedPlatform,
  Pressable: 'Pressable',
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({
    width: 411,
    height: 914,
    scale: 1,
    fontScale: dimensions.fontScale,
  }),
}));

vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));

// The footer pads itself with the bottom inset, so the read is mutable: the
// footer case drives a device with a home indicator. The library loads a native
// module, so the mounted project stubs the read like the other screen tests do.
const safeAreaInsets = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => safeAreaInsets,
}));

vi.mock('sonner-native', () => ({ toast: toastMock }));

vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/detail-screen', () => ({
  DetailScreenScrollView: 'DetailScreenScrollView',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The row's leading icon and the row-check the frame can draw. The real barrel
// loads lucide's NativeWind-processed modules, which this project's transform
// cannot parse; the tests read structure, not icon internals.
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Check: 'Check',
  RotateCcw: 'RotateCcw',
  Wallet: 'Wallet',
}));
// The retry and empty states render through `StateAction`, whose centered
// variant measures the native surface; that module loads the Sentry RN SDK,
// which the Node test project cannot resolve react-native through.
vi.mock('@sentry/react-native', () => ({ captureException: () => undefined }));
vi.mock('@/lib/a11y/status-announcement', () => ({
  useStatusAnnouncement: statusAnnouncement.useStatusAnnouncement,
}));

const legalNavigation = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: legalNavigation.push }) }));
vi.mock('@/lib/credits/use-store-credit-purchase', () => ({
  useInlinePurchaseErrorOwnership: vi.fn(),
}));
// The screen's catalog reads are gated on the identity read, and a failed
// read is one of its states, so the test drives it like the IAP owner.
const identity = vi.hoisted(() => ({
  userId: 'user-1' as string | undefined,
  isError: false,
  isUnreachable: false,
  refetchAsync: vi.fn(),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({
    userId: identity.userId,
    isLoading: false,
    isError: identity.isError,
    isUnreachable: identity.isUnreachable,
    refetchAsync: identity.refetchAsync,
  }),
}));

// The screen obeys the Profile tab's hide-balance preference, the same store
// the credits card reads. Mocked here for the same reason as the card's own
// suite: the real store reaches the secure-store chain this project's
// react-native mock cannot resolve.
const hideBalancePref = vi.hoisted(() => ({ hideBalance: false, hasLoaded: true }));

vi.mock('@/lib/hooks/use-hide-balance-preference', () => ({
  useHideBalancePreference: () => ({
    hideBalance: hideBalancePref.hideBalance,
    hasLoaded: hideBalancePref.hasLoaded,
    setHideBalance: vi.fn(),
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    credits: {
      getMobileStoreProducts: {
        queryOptions: () => ({
          queryKey: ['credits', 'getMobileStoreProducts'],
          queryFn: () => backend.response,
        }),
      },
    },
    user: {
      getContextBalance: {
        queryOptions: () => ({
          queryKey: ['user', 'getContextBalance', {}],
          queryFn: () => {
            balance.fetchCount += 1;
            return answerRead(balance.state, { balance: balance.balance, isDepleted: false });
          },
        }),
      },
      getCreditBlocks: {
        queryOptions: () => ({
          queryKey: ['user', 'getCreditBlocks', {}],
          queryFn: () => answerRead(creditBlocks.state, { creditBlocks: creditBlocks.entries }),
        }),
      },
    },
  }),
}));
vi.mock('./credit-native-iap-owner', () => ({
  useCreditNativeIap: () => owner,
}));
vi.mock('@/lib/utils', async () => {
  const sharedUtils = await vi.importActual<typeof SharedUtils>('@kilocode/app-shared/utils');
  return {
    cn: (...args: unknown[]) => args.filter(arg => typeof arg === 'string').join(' '),
    parseTimestamp: sharedUtils.parseTimestamp,
  };
});
// The pinned footer reads the keyboard and the tab-bar band; this screen sits
// outside the tab bar, so the band is zero and no keyboard is open.
vi.mock('react-native-keyboard-controller', () => ({
  useKeyboardState: (select: (state: { height: number }) => unknown) => select({ height: 0 }),
}));
vi.mock('@/components/tab-screen', () => ({ useTabBarBottomPadding: () => 0 }));

// ── Fixtures and helpers ─────────────────────────────────────────────

const BACKEND_PRODUCTS = [
  { amountUsd: 10, appleProductId: 'credits.usd10.v1', googleProductId: 'credits_usd10' },
  { amountUsd: 50, appleProductId: 'credits.usd50.v1', googleProductId: 'credits_usd50' },
  { amountUsd: 100, appleProductId: 'credits.usd100.v1', googleProductId: 'credits_usd100' },
  { amountUsd: 500, appleProductId: 'credits.usd500.v1', googleProductId: 'credits_usd500' },
];

const STORE_LISTINGS = [
  { id: 'credits.usd10.v1', displayPrice: '$10.99' },
  { id: 'credits.usd50.v1', displayPrice: '$54.99' },
  { id: 'credits.usd100.v1', displayPrice: '$109.99' },
  { id: 'credits.usd500.v1', displayPrice: '$549.99' },
];

function placeholderShells(
  renderer: TestRenderer.ReactTestRenderer
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(
    node => (node.props as { testID?: string }).testID === 'credit-pack-placeholder'
  );
}

function classNameOf(instance: TestRenderer.ReactTestInstance): string {
  const value: unknown = instance.props.className;
  return typeof value === 'string' ? value : '';
}

function labelOf(instance: TestRenderer.ReactTestInstance | undefined): string {
  const value: unknown = instance?.props.accessibilityLabel;
  return typeof value === 'string' ? value : '';
}

function packRows(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(
    node =>
      String(node.type) === 'Pressable' &&
      typeof (node.props as { accessibilityLabel?: unknown }).accessibilityLabel === 'string' &&
      (node.props as { accessibilityLabel: string }).accessibilityLabel.includes('of credits')
  );
}

/**
 * The row primitive's own frame among a tree's nodes. The loaded row
 * (`ConfigureRow`) and its placeholder (`RowSkeleton`) render the same frame
 * class, so a reservation matches the row it stands in for by construction
 * rather than by a copied height.
 */
function frameClasses(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAll(node => {
      const className: unknown = (node.props as { className?: unknown }).className;
      return className === ROW_FRAME_CLASS || className === ROW_FRAME_STACK_CLASS;
    })
    .map(node => String(node.props.className));
}

function legalLinkNodes(scope: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return scope.findAll(
    node =>
      String(node.type) === 'Pressable' &&
      (node.props as { accessibilityRole?: string }).accessibilityRole === 'link'
  );
}

function allText(renderer: TestRenderer.ReactTestRenderer): string {
  const texts: string[] = [];
  const walk = (instance: TestRenderer.ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        texts.push(child);
      } else if (typeof child === 'number') {
        texts.push(String(child));
      } else {
        walk(child);
      }
    }
  };
  walk(renderer.root);
  return texts.join(' ');
}

function tryAgainButton(
  renderer: TestRenderer.ReactTestRenderer
): TestRenderer.ReactTestInstance | undefined {
  return renderer.root.findAll(
    node =>
      String(node.type) === 'Button' &&
      (node.props as { accessibilityLabel?: string }).accessibilityLabel === 'Try again'
  )[0];
}

/** A state action's busy state, as its button announces it; its label never leaves. */
function busy(node: TestRenderer.ReactTestInstance | undefined): boolean {
  const state = node?.props.accessibilityState as unknown;
  return typeof state === 'object' && state !== null && 'busy' in state && state.busy === true;
}

/**
 * Flush effects and microtasks while fake timers are installed: `waitFor` polls
 * with a real `setTimeout`, which never fires under fake timers, so advance the
 * fake clock instead.
 */
async function settleTimers(predicate: () => boolean, attempts = 20): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- polling must flush and re-check sequentially between act cycles
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
  }
  if (!predicate()) {
    throw new Error('settleTimers: condition not met');
  }
}

// ── Tests ────────────────────────────────────────────────────────────

/**
 * A pack row's credit amount keeps its own left-to-right run, so its symbol
 * cannot move behind the number in a right-to-left paragraph.
 */
const packAmount = (amount: string): string => `\u2066${amount}\u2069`;

describe('CreditPurchaseScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A one-shot implementation a test queued and did not consume would
    // otherwise answer the next test's first call. Reset the queue, then set
    // this test's defaults below.
    owner.fetchStoreProducts.mockReset();
    owner.reconnectStore.mockReset();
    owner.purchase.mockReset();
    identity.refetchAsync.mockReset();
    mockedPlatform.OS = 'ios';
    backend.response = {
      appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
      products: BACKEND_PRODUCTS,
    };
    owner.connected = true;
    owner.fetchStoreProducts.mockResolvedValue(STORE_LISTINGS);
    owner.reconnectStore.mockResolvedValue(true);
    owner.purchase.mockResolvedValue(true);
    owner.completingProductId = null;
    owner.errorMessageKey = null;
    owner.completedPurchaseCount = 0;
    balance.balance = 1234;
    balance.state = 'ok';
    balance.fetchCount = 0;
    creditBlocks.entries = [];
    creditBlocks.state = 'ok';
    hideBalancePref.hideBalance = false;
    hideBalancePref.hasLoaded = true;
    identity.userId = 'user-1';
    identity.isError = false;
    identity.isUnreachable = false;
    safeAreaInsets.top = 0;
    safeAreaInsets.bottom = 0;
    safeAreaInsets.left = 0;
    safeAreaInsets.right = 0;
  });

  it('happy: renders one row per pack with its amount and store price, purchase enabled', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const rows = packRows(renderer);
    expect(rows).toHaveLength(4);
    // The row is one accessible element, so the label carries the charge the
    // store sheet will show, not only the credit amount.
    expect(
      rows.map(row => (row.props as { accessibilityLabel: string }).accessibilityLabel)
    ).toEqual([
      `Add ${packAmount('$10.00')} of credits, $10.99, Credits purchased through the App Store do not expire.`,
      `Add ${packAmount('$50.00')} of credits, $54.99, Credits purchased through the App Store do not expire.`,
      `Add ${packAmount('$100.00')} of credits, $109.99, Credits purchased through the App Store do not expire.`,
      `Add ${packAmount('$500.00')} of credits, $549.99, Credits purchased through the App Store do not expire.`,
    ]);
    expect(allText(renderer)).toContain(`Add ${packAmount('$10.00')} of credits`);
    expect(allText(renderer)).toContain(`Add ${packAmount('$500.00')} of credits`);
    expect(allText(renderer)).toContain('$10.99');
    expect(allText(renderer)).toContain('$549.99');
    expect(rows.every(row => (row.props as { disabled?: boolean }).disabled === false)).toBe(true);
    expect(allText(renderer)).toContain('$1,234.00');
    const firstRow = rows[0];
    if (!firstRow) {
      throw new Error('expected four pack rows');
    }
    await act(async () => {
      (firstRow.props as { onPress?: () => void }).onPress?.();
      await Promise.resolve();
    });
    expect(owner.purchase).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('discloses each Play pack policy instead of assuming all Android credits expire', async () => {
    mockedPlatform.OS = 'android';
    backend.response.products = BACKEND_PRODUCTS.map((product, index) => ({
      ...product,
      creditExpiryPolicy: index === 0 ? 'one_year' : 'never',
    }));
    owner.fetchStoreProducts.mockResolvedValue(
      BACKEND_PRODUCTS.map(product => ({ id: product.googleProductId, displayPrice: '$10.99' }))
    );

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);
    const labels = packRows(renderer).map(row => labelOf(row));
    expect(labels[0]).toContain('These credits expire one calendar year after purchase.');
    expect(labels[1]).toContain('These credits do not expire.');
    // One group sentence cannot describe rows that differ, so the group draws
    // neither policy; only the per-row labels state them.
    expect(allText(renderer)).not.toContain(
      'These credits expire one calendar year after purchase.'
    );
    expect(allText(renderer)).not.toContain('These credits do not expire.');
    expect(allText(renderer)).not.toContain(
      'Credits purchased through the App Store do not expire.'
    );
    unmount();
  });

  it('states no group expiry caption on Android when no credits expire', async () => {
    // The balance card states non-expiry in this state, so the group caption
    // would repeat it; each row still announces its own policy.
    mockedPlatform.OS = 'android';
    backend.response.products = BACKEND_PRODUCTS.map(product => ({
      ...product,
      creditExpiryPolicy: 'never',
    }));
    owner.fetchStoreProducts.mockResolvedValue(
      BACKEND_PRODUCTS.map(product => ({ id: product.googleProductId, displayPrice: '$10.99' }))
    );

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    expect(allText(renderer)).toContain('No expiring credits.');
    expect(allText(renderer)).not.toContain('These credits do not expire.');
    const labels = packRows(renderer).map(row => labelOf(row));
    expect(labels).toHaveLength(4);
    expect(labels.every(label => label.endsWith(', These credits do not expire.'))).toBe(true);
    unmount();
  });

  it('states the non-expiring Play policy while the balance card names a future expiry', async () => {
    // The card names the account's next expiring block, not the policy these
    // packs follow, so the group states its own policy below the rows.
    mockedPlatform.OS = 'android';
    backend.response.products = BACKEND_PRODUCTS.map(product => ({
      ...product,
      creditExpiryPolicy: 'never',
    }));
    owner.fetchStoreProducts.mockResolvedValue(
      BACKEND_PRODUCTS.map(product => ({ id: product.googleProductId, displayPrice: '$10.99' }))
    );
    creditBlocks.entries = [{ balance_mUsd: 10_000_000, expiry_date: '2027-10-15T00:00:00Z' }];

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('in credits expires'));

    const captions = renderer.root.findAll(
      node => String(node.type) === 'Text' && node.props.children === 'These credits do not expire.'
    );
    expect(captions).toHaveLength(1);
    expect(allText(renderer)).toContain('in credits expires');
    expect(allText(renderer)).not.toContain('Credit expiry unavailable.');
    const labels = packRows(renderer).map(row => labelOf(row));
    expect(labels.every(label => label.endsWith(', These credits do not expire.'))).toBe(true);
    unmount();
  });

  it('states the non-expiring Play policy while the balance card cannot read the expiry', async () => {
    // A failed credit-blocks read leaves the card saying "expiry unavailable",
    // not the purchase terms, so the group must state them itself.
    mockedPlatform.OS = 'android';
    backend.response.products = BACKEND_PRODUCTS.map(product => ({
      ...product,
      creditExpiryPolicy: 'never',
    }));
    owner.fetchStoreProducts.mockResolvedValue(
      BACKEND_PRODUCTS.map(product => ({ id: product.googleProductId, displayPrice: '$10.99' }))
    );
    creditBlocks.state = 'error';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('Credit expiry unavailable.'));

    const captions = renderer.root.findAll(
      node => String(node.type) === 'Text' && node.props.children === 'These credits do not expire.'
    );
    expect(captions).toHaveLength(1);
    unmount();
  });

  it('states the Play one-year policy once for the pack group below the rows', async () => {
    mockedPlatform.OS = 'android';
    backend.response.products = BACKEND_PRODUCTS.map(product => ({
      ...product,
      creditExpiryPolicy: 'one_year',
    }));
    owner.fetchStoreProducts.mockResolvedValue(
      BACKEND_PRODUCTS.map(product => ({ id: product.googleProductId, displayPrice: '$10.99' }))
    );

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const oneYearCaption = 'These credits expire one calendar year after purchase.';
    // Only the visible caption Text counts; the four row labels repeat the
    // sentence for a screen reader without drawing it again.
    const captions = renderer.root.findAll(
      node => String(node.type) === 'Text' && node.props.children === oneYearCaption
    );
    expect(captions).toHaveLength(1);
    expect(allText(renderer)).toContain(oneYearCaption);
    const labels = packRows(renderer).map(row => labelOf(row));
    expect(labels.every(label => label.endsWith(`, ${oneYearCaption}`))).toBe(true);
    unmount();
  });

  it('shows the actual next expiring balance without calling purchased credits a bonus', async () => {
    creditBlocks.entries = [
      { balance_mUsd: 10_000_000, expiry_date: '2027-10-15T00:00:00Z' },
      { balance_mUsd: 50_000_000, expiry_date: '2028-10-15T00:00:00Z' },
      { balance_mUsd: 500_000_000, expiry_date: null },
    ];
    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    // The amount and the zone marker carry bidi isolates and the date a no-break
    // space; these assertions are about the sentence, not that carriage.
    const readable = () =>
      allText(renderer)
        .replaceAll(/[\u2066\u2068\u2069]/g, '')
        .replaceAll('\u00A0', ' ');
    await waitFor(() => readable().includes('$10.00 in credits expires'));
    expect(readable()).not.toContain('$60.00 in credits');
    expect(readable()).not.toContain('bonus credits');
    expect(readable()).toContain('(UTC). Credits with the earliest expiry are used first.');
    unmount();
  });

  it('masks the balance and the next expiry amount while the hide-balance preference is on', async () => {
    hideBalancePref.hideBalance = true;
    creditBlocks.entries = [{ balance_mUsd: 10_000_000, expiry_date: '2027-10-15T00:00:00Z' }];

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('***** in credits expires'));

    const text = allText(renderer);
    expect(text).toContain('*****');
    expect(text).not.toContain('$1,234.00');
    // The expiry note names the same balance slice, so it is masked too.
    expect(text).not.toContain('$10.00 in credits expires');
    const masked = renderer.root.findAll(
      node => String(node.type) === 'Text' && node.props.accessibilityLabel === 'Balance hidden'
    );
    expect(masked).toHaveLength(1);
    // The pack rows are catalog prices, not this account's amount, so the
    // preference leaves them alone.
    expect(text).toContain(`Add ${packAmount('$10.00')} of credits`);
    unmount();
  });

  it('keeps the amounts masked until the preference read settles', async () => {
    hideBalancePref.hasLoaded = false;

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    // Not yet known is not the same as known visible: the amount stays off
    // screen until the store answers.
    expect(allText(renderer)).toContain('*****');
    expect(allText(renderer)).not.toContain('$1,234.00');
    unmount();
  });

  it('speaks the amount when the balance is visible, not the hidden label', async () => {
    // The label must always be passed: a node React Native stops handing a
    // label keeps its previous native value on Android, so a masked node that
    // reveals itself would otherwise still announce "Balance hidden".
    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const amount = renderer.root.find(
      node => String(node.type) === 'Text' && node.props.accessibilityLabel === '$1,234.00'
    );
    expect(amount.props.children).toBe('\u2066$1,234.00\u2069');
    expect(
      renderer.root.findAll(
        node => String(node.type) === 'Text' && node.props.accessibilityLabel === 'Balance hidden'
      )
    ).toHaveLength(0);
    unmount();
  });

  it('loading: renders skeleton rows sized like a pack row and no pack row', async () => {
    owner.connected = false;

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));

    expect(
      renderer.root.findAll(node => String(node.type) === 'Skeleton').length
    ).toBeGreaterThanOrEqual(4);
    expect(packRows(renderer)).toHaveLength(0);
    const shells = placeholderShells(renderer);
    expect(shells).toHaveLength(4);
    for (const shell of shells) {
      // Each placeholder is the shared skeleton row: a tile frame and both
      // text bars, so the row it stands in for keeps its shape.
      expect(shell.findAll(node => String(node.type) === 'Skeleton').length).toBeGreaterThan(1);
    }
    unmount();
  });

  it('retryable: shows the store banner, hides the pack rows, and Try again recovers them', async () => {
    owner.fetchStoreProducts.mockRejectedValue(new Error('Failed to query product for sku'));

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('App Store products unavailable'));

    expect(packRows(renderer)).toHaveLength(0);
    expect(allText(renderer)).toContain(
      'Could not connect to the App Store. Check your connection and try again.'
    );
    // The iOS card names the App Store for both its title and its body; the
    // Google Play copy must never leak onto it.
    expect(allText(renderer)).not.toContain('Google Play products unavailable');
    expect(allText(renderer)).not.toContain(
      'Could not connect to Google Play. Check your connection and try again.'
    );
    // A store failure is not a catalog claim: the no-match body belongs to a
    // store that answered and priced no pack.
    expect(allText(renderer)).not.toContain('No matching credit packs were returned by App Store.');
    // The card is the one statement of the failure; no unpriced row repeats it.
    expect(allText(renderer)).not.toContain('Price unavailable');
    // The store SDK's own wording never reaches the screen.
    expect(allText(renderer)).not.toContain('Failed to query product');

    const retry = tryAgainButton(renderer);
    if (!retry) {
      throw new Error('expected a Try again button');
    }
    owner.fetchStoreProducts.mockResolvedValue(STORE_LISTINGS);
    await act(async () => {
      (retry.props as { onPress?: () => void }).onPress?.();
      await Promise.resolve();
    });
    await waitFor(() => packRows(renderer).length === 4);

    expect(allText(renderer)).not.toContain('Price unavailable');
    unmount();
  });

  it('per-OS: the Android store banner names Google Play on both lines', async () => {
    mockedPlatform.OS = 'android';
    owner.fetchStoreProducts.mockRejectedValue(new Error('Failed to query product for sku'));

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('Google Play products unavailable'));

    expect(allText(renderer)).toContain(
      'Could not connect to Google Play. Check your connection and try again.'
    );
    // The App Store copy must never leak onto the Android card.
    expect(allText(renderer)).not.toContain('App Store products unavailable');
    expect(allText(renderer)).not.toContain(
      'Could not connect to the App Store. Check your connection and try again.'
    );
    expect(packRows(renderer)).toHaveLength(0);
    unmount();
  });

  it('timeout: a store that never answers shows the timeout copy, not a catalog claim', async () => {
    mockedPlatform.OS = 'android';
    owner.fetchStoreProducts.mockImplementation(
      // eslint-disable-next-line @typescript-eslint/promise-function-async -- the store never answers, which is the scenario under test
      () => new Promise<never>(() => undefined)
    );
    vi.useFakeTimers();
    try {
      const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
      // Let the mount reach the store call and arm the loader's deadline.
      await settleTimers(() => owner.fetchStoreProducts.mock.calls.length === 1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await settleTimers(() => allText(renderer).includes('Google Play products unavailable'));

      expect(allText(renderer)).toContain('Google Play products unavailable');
      expect(allText(renderer)).toContain("Google Play didn't respond in time. Try again.");
      expect(allText(renderer)).not.toContain(
        'No matching credit packs were returned by Google Play.'
      );
      expect(allText(renderer)).not.toContain(
        'Could not connect to Google Play. Check your connection and try again.'
      );
      // The card above is the only statement of why no pack can be bought, so
      // the unpriced rows it would leave stay off the screen.
      expect(packRows(renderer)).toHaveLength(0);
      expect(allText(renderer)).not.toContain('Price unavailable');
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('no match: a store that answers without pricing a pack keeps the catalog claim', async () => {
    mockedPlatform.OS = 'android';
    owner.fetchStoreProducts.mockResolvedValue([{ id: 'credits_usd250', displayPrice: '$249.99' }]);

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('Google Play products unavailable'));

    expect(allText(renderer)).toContain('No matching credit packs were returned by Google Play.');
    expect(allText(renderer)).not.toContain("Google Play didn't respond in time. Try again.");
    // A store that priced none of the catalogue is unavailable like a failed
    // one, so the card owns the area and the packs stay off the screen.
    expect(packRows(renderer)).toHaveLength(0);
    unmount();
  });

  it('cross-platform: the same pack rows, prices and enabled state on iOS and Android, each asking its own store', async () => {
    // The store the platform has is the only difference in the flow. The
    // backend catalog, the four preset amounts, the store prices, the row
    // states and the CTAs are one implementation, so both platforms must
    // render identical rows and differ only in the store they ask and the
    // store's credit-expiry disclosure: App Store credits never expire, while
    // Play rows disclose only the policy the backend reports for each pack.
    // Both stores' ids are priced, so whichever product ids the platform's
    // storefront asks for come back priced.
    const prices = ['$10.99', '$54.99', '$109.99', '$549.99'];
    owner.fetchStoreProducts.mockResolvedValue(
      BACKEND_PRODUCTS.flatMap((product, index) => [
        { id: product.appleProductId, displayPrice: prices[index] },
        { id: product.googleProductId, displayPrice: prices[index] },
      ])
    );
    const rowState = (renderer: TestRenderer.ReactTestRenderer) =>
      packRows(renderer).map(row => ({
        label: (row.props as { accessibilityLabel: string }).accessibilityLabel,
        disabled: (row.props as { disabled?: boolean }).disabled,
      }));

    mockedPlatform.OS = 'ios';
    const ios = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(ios.renderer).length === 4);
    const iosRows = rowState(ios.renderer);
    // The balance card states non-expiry, so the App Store disclosure rides in
    // the row labels only and the screen draws no expiry caption for it.
    expect(allText(ios.renderer)).not.toContain(
      'Credits purchased through the App Store do not expire.'
    );
    const iosSkus = owner.fetchStoreProducts.mock.calls.at(-1)?.[0];
    ios.unmount();

    mockedPlatform.OS = 'android';
    const android = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(android.renderer).length === 4);
    const androidRows = rowState(android.renderer);
    const androidSkus = owner.fetchStoreProducts.mock.calls.at(-1)?.[0];

    const appStoreNote = ', Credits purchased through the App Store do not expire.';
    expect(iosRows.every(row => row.label.endsWith(appStoreNote))).toBe(true);
    expect(androidRows.map(row => row.label)).toEqual(
      iosRows.map(row => row.label.slice(0, -appStoreNote.length))
    );
    expect(androidRows.map(row => row.disabled)).toEqual(iosRows.map(row => row.disabled));
    expect(androidRows.every(row => row.disabled === false)).toBe(true);
    // The one fork: each platform asks the store it actually has, for that
    // store's own product ids.
    expect(iosSkus).toEqual(BACKEND_PRODUCTS.map(product => product.appleProductId));
    expect(androidSkus).toEqual(BACKEND_PRODUCTS.map(product => product.googleProductId));
    android.unmount();
  });

  it('retry stays settled: the banner survives while the retry is still pending', async () => {
    // The first store fetch fails, the second never answers: the retry stays in
    // flight, so the screen must keep the settled banner instead of dropping to
    // the loading placeholders.
    owner.fetchStoreProducts.mockRejectedValueOnce(new Error('Failed to query product for sku'));
    owner.fetchStoreProducts.mockImplementationOnce(
      // eslint-disable-next-line @typescript-eslint/promise-function-async -- the retry never settles, which is the scenario under test
      () => new Promise<void>(() => undefined)
    );

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('App Store products unavailable'));
    expect(packRows(renderer)).toHaveLength(0);

    const retry = tryAgainButton(renderer);
    if (!retry) {
      throw new Error('expected a Try again button');
    }
    await act(async () => {
      (retry.props as { onPress?: () => void }).onPress?.();
      await Promise.resolve();
    });

    expect(owner.fetchStoreProducts.mock.calls.length).toBe(2);
    // The notice keeps the pack area while the retry runs; no rows and no
    // placeholder replace it.
    expect(packRows(renderer)).toHaveLength(0);
    expect(placeholderShells(renderer)).toHaveLength(0);
    expect(allText(renderer)).toContain('App Store products unavailable');
    expect(allText(renderer)).toContain(
      'Could not connect to the App Store. Check your connection and try again.'
    );
    expect(allText(renderer)).not.toContain('Price unavailable');
    expect(renderer.root.findAll(node => String(node.type) === 'Skeleton')).toHaveLength(0);
    // The button that started the retry stays on screen, busy and still
    // labelled (a busy state action swaps only its leading icon for a
    // spinner) — see `StateAction`.
    const pendingRetry = tryAgainButton(renderer);
    if (!pendingRetry) {
      throw new Error('expected the Try again button to stay on screen');
    }
    expect(busy(pendingRetry)).toBe(true);
    unmount();
  });

  it('retry success: the rows gain their store prices and the banner clears', async () => {
    owner.fetchStoreProducts
      .mockRejectedValueOnce(new Error('Failed to query product for sku'))
      .mockResolvedValueOnce(STORE_LISTINGS);

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('App Store products unavailable'));

    const retry = tryAgainButton(renderer);
    if (!retry) {
      throw new Error('expected a Try again button');
    }
    await act(async () => {
      (retry.props as { onPress?: () => void }).onPress?.();
      await Promise.resolve();
    });
    await waitFor(() => allText(renderer).includes('$10.99'));

    expect(allText(renderer)).not.toContain('App Store products unavailable');
    expect(packRows(renderer)).toHaveLength(4);
    unmount();
  });

  it('reconnect: a store that reconnects with cached prices clears the connection banner', async () => {
    vi.useFakeTimers();
    try {
      const { renderer, queryClient, unmount } = await renderWithProviders(
        createElement(CreditPurchaseScreen)
      );
      const update = () => {
        renderer.update(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(FontScaleWrapper, null, createElement(CreditPurchaseScreen))
          )
        );
      };
      await settleTimers(() => allText(renderer).includes('$10.99'));

      // The store drops while the prices are cached, so the bounded wait fires
      // and the card above is the only visible statement: no row repeats it,
      // and each row keeps the reason in its accessibilityLabel.
      owner.connected = false;
      await act(async () => {
        update();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8000);
      });
      expect(allText(renderer)).toContain('App Store products unavailable');
      expect(allText(renderer)).not.toContain('Price unavailable');

      // The store reconnects with the cached prices still fresh, so React Query
      // keeps `status: success` and never refetches: only the connection itself
      // can retire the banner, which used to survive until a remount.
      owner.connected = true;
      await act(async () => {
        update();
        await Promise.resolve();
      });

      expect(allText(renderer)).not.toContain('App Store products unavailable');
      expect(allText(renderer)).toContain('$10.99');
      expect(packRows(renderer)).toHaveLength(4);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders a pack the store did not price as disabled with the price-unavailable note', async () => {
    owner.fetchStoreProducts.mockResolvedValue(STORE_LISTINGS.slice(0, 3));

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const rows = packRows(renderer);
    expect(
      rows.filter(row => (row.props as { disabled?: boolean }).disabled === true)
    ).toHaveLength(1);
    // A user who cannot hear the price also hears why the row is unavailable.
    expect(
      rows.map(row => (row.props as { accessibilityLabel: string }).accessibilityLabel)
    ).toContain(
      `Add ${packAmount('$500.00')} of credits, Price unavailable, Credits purchased through the App Store do not expire.`
    );
    expect(allText(renderer)).toContain('Price unavailable');
    unmount();
  });

  it('store unavailable: the card states the failure once and no pack rows stand under it', async () => {
    owner.fetchStoreProducts.mockRejectedValue(new Error('Failed to query product for sku'));

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('App Store products unavailable'));

    // The card is the one surface: no unpriced, disabled row repeats the
    // failure or offers a charge the store cannot complete.
    expect(packRows(renderer)).toHaveLength(0);
    expect(allText(renderer)).not.toContain('Price unavailable');
    expect(allText(renderer)).not.toContain(`Add ${packAmount('$10.00')} of credits`);
    expect(allText(renderer)).not.toContain(
      'Credits purchased through the App Store do not expire.'
    );
    unmount();
  });

  it('place: a status phrase takes the row subtitle, and only a real price takes the trailing slot', async () => {
    owner.fetchStoreProducts.mockResolvedValue(STORE_LISTINGS.slice(0, 3));

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const rows = packRows(renderer);
    const priced = rows[0]?.findAll(node => String(node.type) === 'Text') ?? [];
    // Title, then the store price in the trailing slot. The balance card above
    // already states non-expiry, so the group draws no caption; the policy
    // still rides in each row's accessibility label.
    expect(priced.map(node => node.props.children)).toEqual([
      `Add ${packAmount('$10.00')} of credits`,
      '$10.99',
    ]);
    const unpriced = rows[3]?.findAll(node => String(node.type) === 'Text') ?? [];
    // The disabled reason takes the row's one subtitle line, and the expiry
    // policy the row no longer prints stays in its accessibility label.
    expect(unpriced.map(node => node.props.children)).toEqual([
      `Add ${packAmount('$500.00')} of credits`,
      'Price unavailable',
    ]);
    expect(labelOf(rows[3])).toContain('Credits purchased through the App Store do not expire.');
    unmount();
  });

  it('place: every row title is bounded to one line', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const titles = renderer.root.findAll(node => {
      if (String(node.type) !== 'Text') {
        return false;
      }
      const { children } = node.props;
      return typeof children === 'string' && children.includes('of credits');
    });
    expect(titles).toHaveLength(4);
    expect(titles.every(title => title.props.numberOfLines === 1)).toBe(true);
    unmount();
  });

  it('non-retryable: an account-mismatch error shows the mismatch copy, no retry, rows enabled', async () => {
    owner.errorMessageKey = 'credits.purchaseOwnedByAnotherAccount';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    expect(allText(renderer)).toContain(
      'The credits on this Apple Account belong to a different Kilo account. Sign in to that Kilo account to use them.'
    );
    expect(tryAgainButton(renderer)).toBeUndefined();
    expect(
      packRows(renderer).every(row => (row.props as { disabled?: boolean }).disabled === false)
    ).toBe(true);
    // The toast is suppressed for this screen, so the inline status is the only
    // remaining channel: on iOS AccessibleStatus announces it imperatively.
    expect(statusAnnouncement.useStatusAnnouncement).toHaveBeenCalledWith(
      'The credits on this Apple Account belong to a different Kilo account. Sign in to that Kilo account to use them.'
    );
    unmount();
  });

  it('announcement: the inline purchase error is a polite live region on Android', async () => {
    // Android has no imperative announcement for this status: the persistent
    // error text itself must be the live region TalkBack reads when it appears
    // after the store sheet dismisses.
    owner.errorMessageKey = 'credits.purchaseOwnedByAnotherAccount';
    mockedPlatform.OS = 'android';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => renderer.root.findAllByType(AccessibleStatus).length > 0);

    const [status] = renderer.root.findAllByType(AccessibleStatus);
    expect(status?.props.message).toBe(
      'The credits on this Apple Account belong to a different Kilo account. Sign in to that Kilo account to use them.'
    );
    expect(status?.findByType('Text').props.accessibilityLiveRegion).toBe('polite');
    unmount();
  });

  it('grows the error clearance with the text it clears', async () => {
    // The card is text, so the room reserved beneath it must grow with the same
    // scale; a fixed clearance would let a raised scale cover the content. The
    // room exists only while the card does, so the state sets its message.
    owner.errorMessageKey = 'credits.purchaseOwnedByAnotherAccount';
    const contentHeights = async (): Promise<number[]> => {
      const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
      await waitFor(() => packRows(renderer).length === 4);
      const scroller = renderer.root.findByType(DetailScreenScrollView);
      const heights = scroller
        .findAll(node => typeof node.props.style === 'object' && node.props.style !== null)
        .map(node => {
          const style: unknown = node.props.style;
          if (typeof style !== 'object' || style === null || !('height' in style)) {
            return 0;
          }
          const value = style.height;
          return typeof value === 'number' ? value : 0;
        })
        .filter(height => height > 0);
      unmount();
      return heights;
    };

    dimensions.fontScale = 1;
    const single = await contentHeights();
    // The room clears the card up to the pinned footer: three `text-sm` lines,
    // the card's chrome, and the 8 dp gap its wrapper keeps above the footer.
    // The home-indicator band belongs to the footer, so the room does not grow
    // with the bottom inset.
    safeAreaInsets.bottom = 34;
    const withHomeIndicator = await contentHeights();
    dimensions.fontScale = 1.5;
    const raised = await contentHeights();
    dimensions.fontScale = 1;
    safeAreaInsets.bottom = 0;

    // Three `text-sm` lines of 17.5 dp each, the size the tile renders.
    const textHeight = 3 * 17.5;
    // The danger tile's own padding (`py-2.5`, 8.75 above and below at the
    // app's 14pt rem), its 1 dp border on each edge, and the 8 dp gap its
    // wrapper keeps above the footer.
    const fixed = 2 * 8.75 + 2 + 8;
    expect(single.some(height => Math.abs(height - (textHeight + fixed)) <= 0.5)).toBe(true);
    expect(withHomeIndicator).toEqual(single);
    expect(raised.some(height => Math.abs(height - (textHeight * 1.5 + fixed)) <= 0.5)).toBe(true);
  });

  it('floats the purchase error above the pinned footer without taking layout height', async () => {
    // The error is not one of the four pack states, so it must not take layout
    // height. It floats at the bottom of the scroll area, directly above the
    // footer that holds the copy, and the content ends with a spacer sized to
    // the card, so the content can scroll clear of it.
    owner.errorMessageKey = 'credits.purchaseOwnedByAnotherAccount';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => renderer.root.findAllByType(AccessibleStatus).length > 0);

    const scroller = renderer.root.findByType(DetailScreenScrollView);
    expect(scroller.findAllByType(AccessibleStatus)).toHaveLength(0);
    // The copy is not part of the scroll content any more: the floating card is
    // the only thing outside the footer that can cover it.
    expect(legalLinkNodes(scroller)).toHaveLength(0);

    // The clearance is a child of the content, never a container style: that
    // style prop makes NativeWind drop the caller's contentContainerClassName,
    // which would take the content gap and gutter with it.
    expect(scroller.props.contentContainerStyle).toBeUndefined();
    const contentStyle: unknown = scroller.props.contentContainerClassName;
    expect(String(contentStyle)).toContain(SCREEN_BODY_CLASS);

    const spacers = renderer.root.findAll(node => {
      const style: unknown = node.props.style;
      return (
        typeof style === 'object' &&
        style !== null &&
        'height' in style &&
        typeof style.height === 'number' &&
        style.height > 0
      );
    });
    // The spacer is the content's last child, sized to the card it clears: its
    // three capped `text-sm` lines, read from the compiled theme.
    const spacerHeight = spacers
      .map(node => (node.props.style as { height: number }).height)
      .at(-1);
    const cardText =
      3 *
      (await compiledLengthDp('text-sm', 'fontSize')) *
      (await compiledLengthDp('text-sm', 'lineHeight'));
    expect(spacerHeight).toBeGreaterThanOrEqual(cardText);

    const [status] = renderer.root.findAllByType(AccessibleStatus);
    // The status is the danger tile's small error text, beside the alert icon,
    // as the organization plan refusal draws it: never a line larger than the
    // pack rows. The gutter wrapper is the first ancestor that owns the page
    // gutter, and the insets sit on the wrapper outside it.
    expect(String(status?.props.className)).toContain('text-sm');
    const tile = status?.parent?.parent;
    expect(String(tile?.props.className)).toContain('bg-danger-tile-bg');
    expect(String(tile?.props.className)).toContain('border-danger-tile-border');
    expect(tile?.findAll(node => String(node.type) === 'AlertCircle')).toHaveLength(1);
    const ancestors: TestRenderer.ReactTestInstance[] = [];
    for (let node = status?.parent ?? null; node !== null; node = node.parent) {
      ancestors.push(node);
    }
    const gutter = ancestors.find(candidate => String(candidate.props.className).includes('px-4'));
    const outer = gutter?.parent;
    // The insets and the gutter sit on separate wrappers: an inline padding on
    // one node would replace its className padding.
    expect(gutter).toBeDefined();
    expect(String(outer?.props.className)).toContain('bottom-0');
    // The card keeps only its half-step gap to the footer, which owns the
    // home-indicator band; `pb-2` compiles to 7pt at the app's 14pt rem.
    const cardBottomGap = await compiledLengthDp(String(gutter?.props.className), 'paddingBottom');
    expect(cardBottomGap).toBe(7);
    unmount();
  });

  it('empty: an empty backend catalog shows credits.empty with no purchase CTA', async () => {
    backend.response = { appAccountToken: '550e8400-e29b-41d4-a716-446655440000', products: [] };

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('Credit packs are unavailable right now.'));

    expect(packRows(renderer)).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
    unmount();
  });

  it('pins the copy in the footer and lays the pack states out in flow', async () => {
    // The four pack states render in flow directly under the balance card, so a
    // shorter state ends sooner instead of leaving a reserved blank band under
    // it. The description and the legal links are no longer scroll content:
    // they sit in the footer below the scroll area, the last child of the screen
    // root, so no store answer and no locale can move them off the bottom edge.
    const DESCRIPTION_PREFIX = 'Credits are a one-time purchase';
    const surfaceKinds = ['row', 'placeholder', 'empty', 'notice', 'account'] as const;
    type SurfaceKind = (typeof surfaceKinds)[number];

    const styleOf = (node: TestRenderer.ReactTestInstance): Record<string, unknown> => {
      const style: unknown = node.props.style;
      return typeof style === 'object' && style !== null && !Array.isArray(style)
        ? { ...style }
        : {};
    };
    const minHeightOf = (node: TestRenderer.ReactTestInstance): number => {
      const value = styleOf(node).minHeight;
      return typeof value === 'number' ? value : 0;
    };
    const testIDOf = (node: TestRenderer.ReactTestInstance): string => {
      const value: unknown = node.props.testID;
      return typeof value === 'string' ? value : '';
    };
    const surfaceOf = (node: TestRenderer.ReactTestInstance): SurfaceKind | undefined => {
      if (testIDOf(node) === 'credit-pack-row') {
        return 'row';
      }
      if (testIDOf(node) === 'credit-pack-placeholder') {
        return 'placeholder';
      }
      if (node.children.some(child => child === 'Credit packs are unavailable right now.')) {
        return 'empty';
      }
      if (node.children.some(child => child === 'App Store products unavailable')) {
        return 'notice';
      }
      if (node.children.some(child => child === 'Could not load')) {
        return 'account';
      }
      return undefined;
    };
    /** The description paragraphs in `scope`: the footer's copy, not a label. */
    const descriptionsIn = (scope: TestRenderer.ReactTestInstance): number =>
      scope.findAll(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(
            part => typeof part === 'string' && part.startsWith(DESCRIPTION_PREFIX)
          )
      ).length;

    const cases: { state: string; expected: SurfaceKind; prepare: () => void }[] = [
      {
        state: 'loading',
        expected: 'placeholder',
        prepare: () => {
          owner.connected = false;
        },
      },
      { state: 'happy', expected: 'row', prepare: () => undefined },
      {
        state: 'empty',
        expected: 'empty',
        prepare: () => {
          backend.response = {
            appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
            products: [],
          };
        },
      },
      {
        state: 'store unavailable',
        expected: 'notice',
        prepare: () => {
          owner.fetchStoreProducts.mockRejectedValue(new Error('Failed to query product for sku'));
        },
      },
    ];

    const measured: {
      state: string;
      surfaces: SurfaceKind[];
      packAreaFound: boolean;
      packAreaMinHeight: unknown;
      reservesInScroller: number;
      copyInScroller: boolean;
      legalInScroller: number;
      descriptionInFooter: number;
      legalInFooter: number;
      footerIsScreenRootLastChild: boolean;
      footerUnderScrollArea: boolean;
    }[] = [];
    // Sequential, not parallel: every scenario mutates the same owner mock and
    // the same backend fixture, so two mounted screens would race.
    /* eslint-disable no-await-in-loop -- each scenario mutates the shared mocks */
    for (const scenario of cases) {
      owner.connected = true;
      owner.fetchStoreProducts.mockResolvedValue(STORE_LISTINGS);
      backend.response = {
        appAccountToken: '550e8400-e29b-41d4-a716-446655440000',
        products: BACKEND_PRODUCTS,
      };
      scenario.prepare();
      const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
      await waitFor(
        () =>
          allText(renderer).includes(DESCRIPTION_PREFIX) &&
          renderer.root.findAll(() => true).some(node => surfaceOf(node) === scenario.expected)
      );
      const scroller = renderer.root.findByType(DetailScreenScrollView);
      const screenRoot = renderer.root.findByProps({ testID: 'credit-purchase-screen' });
      const screenChildren = screenRoot.children.filter(
        (child): child is TestRenderer.ReactTestInstance => typeof child !== 'string'
      );
      const footer = screenChildren.at(-1);
      // The pack area is the scroller's own child holding this state's surface.
      // The balance card carries two reservations of its own, so they are told
      // apart by their testIDs.
      const packArea = scroller.children.find(
        (child): child is TestRenderer.ReactTestInstance =>
          typeof child !== 'string' &&
          child.findAll(node => surfaceOf(node) !== undefined).length > 0
      );
      const reservesInScroller = scroller
        .findAll(node => minHeightOf(node) > 0)
        .filter(node => !/^credit-(balance|expiry)-slot$/.test(testIDOf(node))).length;
      const surfaces = scroller
        .findAll(node => surfaceOf(node) !== undefined)
        .map(node => surfaceOf(node))
        .filter((kind): kind is SurfaceKind => kind !== undefined);
      measured.push({
        state: scenario.state,
        surfaces,
        packAreaFound: packArea !== undefined,
        packAreaMinHeight: packArea ? styleOf(packArea).minHeight : undefined,
        reservesInScroller,
        copyInScroller: descriptionsIn(scroller) > 0,
        legalInScroller: legalLinkNodes(scroller).length,
        descriptionInFooter: footer ? descriptionsIn(footer) : 0,
        legalInFooter: footer ? legalLinkNodes(footer).length : 0,
        // The footer is the screen's last child and renders `ScreenFooter`,
        // which owns the hairline the old inline View carried.
        footerIsScreenRootLastChild: footer?.type === ScreenFooter,
        footerUnderScrollArea:
          screenChildren.at(-2)?.findAllByType(DetailScreenScrollView).length === 1,
      });
      unmount();
      vi.clearAllMocks();
    }
    /* eslint-enable no-await-in-loop */

    for (const result of measured) {
      const scenario = cases.find(candidate => candidate.state === result.state);
      // One card at a time: the account failure, the store notice or the empty
      // catalogue. A store failure keeps the card alone — the rows it cannot
      // price stay off the screen — while a catalogue that answered renders
      // its rows.
      const expectedSurfaces: SurfaceKind[] = [];
      if (scenario !== undefined) {
        expectedSurfaces.push(scenario.expected);
      }
      expect(
        [...new Set(result.surfaces)].sort((a, b) => a.localeCompare(b)),
        result.state
      ).toEqual([...expectedSurfaces].sort((a, b) => a.localeCompare(b)));
      expect(result.surfaces.length, result.state).toBeGreaterThan(0);
      // The pack area sits in flow and reserves nothing: only the balance
      // card's two data slots keep a height in the scroller, so a shorter pack
      // state leaves no blank band under it.
      expect(result.packAreaFound, result.state).toBe(true);
      expect(result.packAreaMinHeight, result.state).toBeUndefined();
      expect(result.reservesInScroller, result.state).toBe(0);
      // The copy is outside the scroll content, in the footer that closes the
      // screen: the description plus exactly the two store legal links.
      expect(result.copyInScroller, result.state).toBe(false);
      expect(result.legalInScroller, result.state).toBe(0);
      expect(result.descriptionInFooter, result.state).toBe(1);
      expect(result.legalInFooter, result.state).toBe(2);
      expect(result.footerIsScreenRootLastChild, result.state).toBe(true);
      expect(result.footerUnderScrollArea, result.state).toBe(true);
    }
  });

  it('pads the footer with the bottom inset so the copy holds the safe-area edge', async () => {
    // The footer, not the floating card, clears the home-indicator band. With
    // no home indicator the app's 16 dp floor keeps the links off the edge.
    const footerPadding = async (): Promise<number | undefined> => {
      const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
      await waitFor(() => packRows(renderer).length === 4);
      const screenRoot = renderer.root.findByProps({ testID: 'credit-purchase-screen' });
      // The reserved band is on the footer's own bar: `ScreenFooter` is a
      // component, so its host View carries the style the test reads.
      const bar = screenRoot.findByType(ScreenFooter).findByType('View');
      const style: unknown = bar.props.style;
      const padding =
        typeof style === 'object' && style !== null && 'paddingBottom' in style
          ? style.paddingBottom
          : undefined;
      unmount();
      return typeof padding === 'number' ? padding : undefined;
    };

    safeAreaInsets.bottom = 0;
    expect(await footerPadding()).toBe(16);
    safeAreaInsets.bottom = 34;
    expect(await footerPadding()).toBe(34);
    safeAreaInsets.bottom = 0;
  });

  it('reserves a pack row height with its placeholder at the default and stacked scales', async () => {
    // A row and its placeholder render the same row primitive, so the loading
    // reservation is the loaded row's geometry at both the default scale and
    // the scale where the row stacks its tile above the copy.
    dimensions.fontScale = 1;
    const framesOfLoaded = async (): Promise<string[]> => {
      owner.connected = true;
      const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
      await waitFor(() => packRows(renderer).length === 4);
      const classes = frameClasses(renderer);
      unmount();
      return classes;
    };
    const framesOfPlaceholders = async (): Promise<string[]> => {
      owner.connected = false;
      const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
      await waitFor(() => placeholderShells(renderer).length === 4);
      const classes = frameClasses(renderer);
      unmount();
      return classes;
    };

    const expectOneGeometry = async (fontScale: number): Promise<void> => {
      dimensions.fontScale = fontScale;
      const loaded = await framesOfLoaded();
      vi.clearAllMocks();
      const placeholders = await framesOfPlaceholders();
      expect(loaded, `font scale ${fontScale}`).toHaveLength(4);
      expect(placeholders, `font scale ${fontScale}`).toHaveLength(4);
      expect(new Set([...loaded, ...placeholders]).size, `font scale ${fontScale}`).toBe(1);
    };

    await expectOneGeometry(1);
    await expectOneGeometry(1.8);
    dimensions.fontScale = 1;
  });

  it('caps every text block a pack row sizes', async () => {
    // The row's height is its capped text plus its spacing, so an uncapped line
    // would grow the row past the height it reserves.
    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);
    const caps = renderer.root
      .findAll(node => typeof node.props.numberOfLines === 'number')
      .map(node => Number(node.props.numberOfLines));
    // Every row caps its one state line to a line, so the store price's own
    // `shrink-0` line stays the only unclamped one and no row grows when the
    // copy changes. This non-expiring catalogue's single expiry statement is
    // the balance card's own line; the group adds no caption.
    expect(caps.filter(cap => cap === 1)).toHaveLength(4);
    unmount();
  });

  it('names an expiring balance and states plainly when none expires', async () => {
    // The card paints a caption in both states, so the space it reserves is
    // never a band: the quiet state says the same thing the Profile credits
    // card says instead of leaving the second line blank.
    const quiet = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(quiet.renderer).length === 4);
    expect(allText(quiet.renderer)).toContain('No expiring credits.');
    quiet.unmount();

    creditBlocks.entries = [{ balance_mUsd: 10_000_000, expiry_date: '2027-10-15T00:00:00Z' }];
    const expiring = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(expiring.renderer).includes('in credits expires'));
    expect(allText(expiring.renderer)).not.toContain('No expiring credits.');
    expiring.unmount();
  });

  it('holds the balance card height in every state of its two reads', async () => {
    // The card is the only block above the pack area whose content arrives
    // late, so it paints one height in every state: a skeleton, the value, the
    // failed read's retry target, and a caption in all three cases. Otherwise a
    // settling read would move the packs below it.
    /** The card's data-slot Views, found by the testID the screen sets. */
    const slotOf = (scope: TestRenderer.ReactTestInstance, testID: string) => {
      const [slot] = scope.findAll(node => (node.props as { testID?: string }).testID === testID);
      return slot;
    };
    const heightOf = (slot: TestRenderer.ReactTestInstance | undefined): number => {
      const minHeight: unknown = slot?.props.style;
      const value =
        typeof minHeight === 'object' && minHeight !== null && 'minHeight' in minHeight
          ? (minHeight as { minHeight: unknown }).minHeight
          : 0;
      return typeof value === 'number' ? value : 0;
    };
    const textOf = (slot: TestRenderer.ReactTestInstance | undefined): string => {
      if (!slot) {
        return '';
      }
      const texts: string[] = [];
      const walk = (instance: TestRenderer.ReactTestInstance): void => {
        for (const child of instance.children) {
          if (typeof child === 'string') {
            texts.push(child);
          } else if (typeof child === 'number') {
            texts.push(String(child));
          } else {
            walk(child);
          }
        }
      };
      walk(slot);
      return texts.join(' ');
    };
    const cases: { state: string; expected: string; prepare: () => void }[] = [
      {
        state: 'reads pending',
        expected: 'Credits are a one-time purchase',
        prepare: () => undefined,
      },
      {
        state: 'nothing expires',
        expected: 'No expiring credits.',
        prepare: () => {
          balance.state = 'ok';
          creditBlocks.state = 'ok';
        },
      },
      {
        state: 'expiring balance',
        expected: 'in credits expires',
        prepare: () => {
          balance.state = 'ok';
          creditBlocks.state = 'ok';
          creditBlocks.entries = [
            { balance_mUsd: 10_000_000, expiry_date: '2027-10-15T00:00:00Z' },
          ];
        },
      },
      {
        state: 'credit blocks failed',
        expected: 'Credit expiry unavailable.',
        prepare: () => {
          balance.state = 'ok';
          creditBlocks.state = 'error';
        },
      },
      {
        state: 'balance failed',
        expected: 'Failed to load balance. Tap to retry.',
        prepare: () => {
          balance.state = 'error';
          creditBlocks.state = 'ok';
        },
      },
    ];

    const measured: { state: string; amount: number; caption: number; captionSlotText: string }[] =
      [];
    /* eslint-disable no-await-in-loop -- each scenario mutates the shared read state */
    for (const scenario of cases) {
      balance.state = 'pending';
      creditBlocks.state = 'pending';
      creditBlocks.entries = [];
      scenario.prepare();
      const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
      await waitFor(() => allText(renderer).includes(scenario.expected));
      const card = renderer.root.findAll(
        node => (node.props as { testID?: string }).testID === 'credit-purchase-screen'
      )[0];
      if (!card) {
        throw new Error(`expected the screen in ${scenario.state}`);
      }
      measured.push({
        state: scenario.state,
        amount: heightOf(slotOf(card, 'credit-balance-slot')),
        caption: heightOf(slotOf(card, 'credit-expiry-slot')),
        captionSlotText: textOf(slotOf(card, 'credit-expiry-slot')),
      });
      unmount();
      vi.clearAllMocks();
    }
    /* eslint-enable no-await-in-loop */

    const amountHeight = measured[0]?.amount ?? 0;
    const captionHeight = measured[0]?.caption ?? 0;
    // Each floor is the text's own line box at the default scale, so the
    // reservation matches the painted lines: one `text-2xl` line for the
    // amount, and the sentence's two `text-xs` lines for the caption. The
    // compiled `lineHeight` is a multiplier, so the box is the font size times
    // that leading.
    const amountLine =
      (await compiledLengthDp('text-2xl', 'fontSize')) *
      (await compiledLengthDp('text-2xl', 'lineHeight'));
    const captionLine =
      (await compiledLengthDp('text-xs', 'fontSize')) *
      (await compiledLengthDp('text-xs', 'lineHeight'));
    expect(amountHeight).toBeCloseTo(amountLine, 0);
    expect(captionHeight).toBeGreaterThanOrEqual(2 * captionLine);
    for (const result of measured) {
      expect(result.amount, result.state).toBe(amountHeight);
      expect(result.caption, result.state).toBe(captionHeight);
    }
    // A raised scale fits fewer characters per line, so the caption needs more
    // lines than it does at the default scale. The floor must count those
    // lines, not just scale the two lines' height, or the caption outgrows it
    // and the packs below move.
    dimensions.fontScale = 1.5;
    const raised = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(raised.renderer).includes('No expiring credits.'));
    const raisedCard = raised.renderer.root.findAll(
      node => (node.props as { testID?: string }).testID === 'credit-purchase-screen'
    )[0];
    if (!raisedCard) {
      throw new Error('expected the screen at the raised scale');
    }
    expect(heightOf(slotOf(raisedCard, 'credit-expiry-slot'))).toBeGreaterThanOrEqual(
      3 * captionLine * 1.5
    );
    expect(heightOf(slotOf(raisedCard, 'credit-balance-slot'))).toBeCloseTo(amountLine * 1.5, 0);
    raised.unmount();
    dimensions.fontScale = 1;
    // The caption slot paints one caption in every state; the slot's own
    // subtree carries the copy, so the assertion cannot pass through the rest
    // of the screen. The failed balance line sits in the amount slot, above
    // this one, so it is not part of the caption's states.
    const captions = measured.map(result => result.captionSlotText);
    expect(captions.some(text => text.includes('No expiring credits.'))).toBe(true);
    expect(captions.some(text => text.includes('in credits expires'))).toBe(true);
    expect(captions.some(text => text.includes('Credit expiry unavailable.'))).toBe(true);
    // The skeleton paints no text, so the pending state's slot reads as empty.
    expect(captions[0]).toBe('');
    // Every state paints the caption line inside the same two-line floor, and
    // the amount keeps one line: both are the text's own box, so the card's
    // padding stays balanced.
    expect(captions.filter(text => text.length > 0)).toHaveLength(cases.length - 1);

    // The failed read's retry carries the whole touch target on its own box
    // instead of a `hitSlop`, and its negative vertical margins cancel the
    // half that overflows the amount's line, so the card's height stays put.
    balance.state = 'error';
    creditBlocks.state = 'ok';
    creditBlocks.entries = [];
    const failed = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(failed.renderer).includes('Failed to load balance. Tap to retry.'));
    const [retry] = failed.renderer.root.findAll(
      node => (node.props as { accessibilityRole?: string }).accessibilityRole === 'button'
    );
    if (!retry) {
      throw new Error('expected the balance retry target');
    }
    expect((retry.props as { hitSlop?: unknown }).hitSlop).toBeUndefined();
    expect(classNameOf(retry)).toContain(BALANCE_RETRY_TARGET_CLASS);
    expect(BALANCE_RETRY_TARGET_DP).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    // The caption slot is the retry's later sibling under the amount, so it
    // stays touch-transparent: it must not take back the box's bottom overflow.
    const captionSlot = slotOf(failed.renderer.root, 'credit-expiry-slot');
    const pointerEvents: unknown = captionSlot?.props.pointerEvents;
    expect(pointerEvents).toBe('none');
    failed.unmount();
  });

  it('identity failure: shows its own retryable card instead of an empty pack area', async () => {
    // Without a user id neither catalog read can run, so nothing settles. The
    // screen must not present that as "nothing for sale" with no way back, and
    // it must not keep a store spinner running either: an offline cold start is
    // exactly the case where the store has not connected.
    identity.userId = undefined;
    identity.isError = true;
    owner.connected = false;
    // The store read must not start for a retry that answers no identity: a
    // manual refetch bypasses the query's own gate.
    identity.refetchAsync.mockResolvedValue(undefined);

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('Check your connection and try again.'));

    expect(allText(renderer)).toContain('Could not load');
    expect(packRows(renderer)).toHaveLength(0);
    expect(placeholderShells(renderer)).toHaveLength(0);
    expect(allText(renderer)).not.toContain('Credit packs are unavailable right now.');
    // Never a blank pack area and never a spinner: the card offers the retry.
    const retry = tryAgainButton(renderer);
    expect(retry).toBeDefined();
    if (!retry) {
      throw new Error('expected a Try again button');
    }
    await act(async () => {
      (retry.props as { onPress?: () => void }).onPress?.();
      await Promise.resolve();
    });
    expect(identity.refetchAsync).toHaveBeenCalledTimes(1);
    // A repeat failure leaves the store read alone.
    expect(owner.fetchStoreProducts).not.toHaveBeenCalled();
    unmount();
  });

  it('shows the completing copy and disables every row while a purchase is in flight', async () => {
    owner.completingProductId = 'credits.usd10.v1';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    expect(allText(renderer)).toContain('Completing purchase');
    const rows = packRows(renderer);
    // The in-flight row keeps its store price and its state, and the state takes
    // the note line, so the row keeps its height and the price stays announced.
    const busyRow = rows.find(
      row =>
        (row.props as { accessibilityState?: { busy?: boolean } }).accessibilityState?.busy === true
    );
    const busyTexts = busyRow?.findAll(node => String(node.type) === 'Text') ?? [];
    // The row's text block comes before its trailing price, and the state takes
    // the subtitle line in place of the note.
    expect(busyTexts.map(node => node.props.children)).toEqual([
      `Add ${packAmount('$10.00')} of credits`,
      'Completing purchase',
      '$10.99',
    ]);
    // The label takes the row's subtitle, capped to the one line the note keeps,
    // so the row does not change height.
    const busyLine = busyTexts.filter(node => node.props.children === 'Completing purchase');
    expect(busyLine).toHaveLength(1);
    expect(busyLine[0]?.props.numberOfLines).toBe(1);
    expect(busyTexts).toHaveLength(3);
    expect(
      (busyRow?.props as { accessibilityLabel?: string } | undefined)?.accessibilityLabel
    ).toBe(
      `Add ${packAmount('$10.00')} of credits, $10.99, Completing purchase, Credits purchased through the App Store do not expire.`
    );
    expect(
      rows.every(
        row =>
          (row.props as { disabled?: boolean }).disabled === true &&
          (row.props as { accessibilityState?: { disabled?: boolean } }).accessibilityState
            ?.disabled === true
      )
    ).toBe(true);
    unmount();
  });

  it('keeps every priced row disabled while the IAP owner is not connected', async () => {
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(CreditPurchaseScreen)
    );
    await waitFor(() => packRows(renderer).length === 4);
    const update = () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(FontScaleWrapper, null, createElement(CreditPurchaseScreen))
        )
      );
    };
    expect(
      packRows(renderer).every(row => (row.props as { disabled?: boolean }).disabled === false)
    ).toBe(true);

    // expo-iap drops its purchase-update listeners when initialization fails, so
    // a priced row the owner cannot complete stays disabled until it reconnects.
    owner.connected = false;
    await act(async () => {
      update();
      await Promise.resolve();
    });

    expect(allText(renderer)).toContain('$10.99');
    const rows = packRows(renderer);
    expect(rows).toHaveLength(4);
    expect(
      rows.every(
        row =>
          (row.props as { disabled?: boolean }).disabled === true &&
          (row.props as { accessibilityState?: { disabled?: boolean } }).accessibilityState
            ?.disabled === true
      )
    ).toBe(true);
    unmount();
  });

  it('announces a granted purchase without an extra balance fetch, then refreshes once on invalidation', async () => {
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(CreditPurchaseScreen)
    );
    await waitFor(() => packRows(renderer).length === 4 && balance.fetchCount === 1);
    const update = () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(FontScaleWrapper, null, createElement(CreditPurchaseScreen))
        )
      );
    };

    for (let count = 1; count <= 2; count += 1) {
      owner.completedPurchaseCount = count;
      balance.balance = 1234 + count;
      const expectedAmount = `$${(1234 + count).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
      // eslint-disable-next-line no-await-in-loop -- each purchase completes before the next one starts
      await act(async () => {
        update();
        await new Promise(resolve => {
          setTimeout(resolve, 0);
        });
      });
      // The completion invalidation is the only post-purchase balance fetch;
      // the screen effect itself must not issue a duplicate refetch.
      expect(balance.fetchCount).toBe(count);

      // eslint-disable-next-line no-await-in-loop -- invalidate and wait for each purchase's refresh before the next
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['user', 'getContextBalance', {}] });
      });
      // eslint-disable-next-line no-await-in-loop -- wait for each purchase's balance refresh before the next
      await waitFor(
        () => balance.fetchCount === count + 1 && allText(renderer).includes(expectedAmount)
      );
    }

    expect(toastMock.success).toHaveBeenCalledTimes(2);
    expect(toastMock.success).toHaveBeenCalledWith('Credits added to your balance.');
    expect(allText(renderer)).toContain('$1,236.00');
    expect(packRows(renderer)).toHaveLength(4);
    unmount();
  });

  it('retries a failed balance read when the retry target is pressed', async () => {
    balance.state = 'error';
    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => allText(renderer).includes('Failed to load balance. Tap to retry.'));
    expect(balance.fetchCount).toBe(1);

    balance.state = 'ok';
    balance.balance = 4321;
    const retry = renderer.root.findAll(
      node =>
        String(node.type) === 'Pressable' &&
        typeof (node.props as { accessibilityLabel?: unknown }).accessibilityLabel === 'string' &&
        (node.props as { accessibilityLabel: string }).accessibilityLabel.includes(
          'Failed to load balance'
        )
    )[0];
    if (!retry) {
      throw new Error('expected the balance retry target');
    }
    await act(() => {
      (retry.props as { onPress: () => void }).onPress();
    });
    await waitFor(() => allText(renderer).includes('$4,321.00'));
    expect(balance.fetchCount).toBe(2);
    unmount();
  });

  it('gives each store legal link a full legal-link target and opens it natively', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const legalLinks = legalLinkNodes(renderer.root);
    expect(legalLinks).toHaveLength(2);
    const [termsLink, privacyLink] = legalLinks;
    if (!termsLink || !privacyLink) {
      throw new Error('store legal links not found');
    }
    for (const link of [termsLink, privacyLink]) {
      const className = String((link.props as { className?: string }).className);
      // A real 48dp box: the control-size audit reads the node's own rect, so a
      // 14dp text line with slop around it is still reported as too small.
      expect(className).toContain(LEGAL_LINK_BOX_CLASS);
      expect(className).toContain('active:opacity-70');
    }

    const row = termsLink.parent;
    expect(String((row?.props as { className?: string } | undefined)?.className)).toContain(
      LEGAL_LINK_ROW_CLASS
    );

    await act(async () => {
      await Promise.resolve();
      (termsLink.props as { onPress: () => void }).onPress();
      (privacyLink.props as { onPress: () => void }).onPress();
    });

    expect(legalNavigation.push).toHaveBeenCalledTimes(2);
    expect(legalNavigation.push).toHaveBeenNthCalledWith(1, {
      pathname: '/(app)/legal/[document]',
      params: { document: 'terms' },
    });
    expect(legalNavigation.push).toHaveBeenNthCalledWith(2, {
      pathname: '/(app)/legal/[document]',
      params: { document: 'privacy' },
    });
    unmount();
  });
});

describe('CreditPurchaseScreen unresolved purchase card', () => {
  const cardId = 'credit-unresolved-purchase';
  const waitCardId = 'credit-purchase-wait-card';

  function byTestId(
    renderer: TestRenderer.ReactTestRenderer,
    testID: string
  ): TestRenderer.ReactTestInstance | undefined {
    return renderer.root.findAll(
      candidate => (candidate.props as { testID?: string }).testID === testID
    )[0];
  }

  function cards(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
    return renderer.root.findAll(node => {
      // The host element only: a `Card` renders one View that carries the
      // testID, so counting the composite as well would count it twice.
      if (typeof node.type !== 'string') {
        return false;
      }
      const testID = (node.props as { testID?: string }).testID;
      return testID === cardId || testID === waitCardId || testID === 'credit-pack-placeholder';
    });
  }

  /** Each pack row's index among its parent's children, in render order. */
  function rowPlacement(renderer: TestRenderer.ReactTestRenderer): number[] {
    return packRows(renderer).map(rowInstance => {
      const parent = rowInstance.parent;
      if (parent === null) {
        throw new Error('expected a mounted pack row');
      }
      return parent.children.indexOf(rowInstance);
    });
  }

  async function press(instance: TestRenderer.ReactTestInstance | undefined): Promise<void> {
    if (!instance) {
      throw new Error('expected a control to press');
    }
    const control = instance.props as { onPress?: () => void };
    await act(async () => {
      control.onPress?.();
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    owner.hasUnresolvedPurchase = false;
    owner.purchaseResolution = 'unknown';
    owner.buyAgainProductId = null;
    owner.purchaseWait = null;
    owner.reconcilePurchase.mockReset();
    owner.buyAgain.mockReset();
  });

  it('shows the unresolved notice as the one card, with both actions working', async () => {
    owner.hasUnresolvedPurchase = true;
    owner.purchaseResolution = 'found';
    owner.buyAgainProductId = 'credits.usd50.v1';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const card = byTestId(renderer, cardId);
    if (!card) {
      throw new Error('expected the unresolved purchase card');
    }
    expect(cards(renderer)).toHaveLength(1);
    expect(textWithinCard(card)).toContain(i18n.t('credits.unresolvedPurchaseFound'));

    const actions = card.findAll(node => String(node.type) === 'Button');
    expect(actions).toHaveLength(2);
    // The store query is named for what it does: "Try again" beside a warning
    // about a second charge read as "buy again". It checks the earlier charge,
    // so its name carries none of the selected pack, which only Buy again names.
    const check = actions.find(node => labelOf(node).startsWith('Check purchase'));
    expect(labelOf(check)).toBe('Check purchase');
    expect(labelOf(actions.find(node => labelOf(node).startsWith('Buy again')))).toMatch(
      /^Buy again, /
    );
    await press(check);
    expect(owner.reconcilePurchase).toHaveBeenCalledTimes(1);
    await press(actions.find(node => labelOf(node).startsWith('Buy again')));
    expect(owner.buyAgain).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('tells the person to pick a pack and leaves the rows enabled without a target', async () => {
    owner.hasUnresolvedPurchase = true;

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const card = byTestId(renderer, cardId);
    if (!card) {
      throw new Error('expected the unresolved purchase card');
    }
    expect(textWithinCard(card)).toContain(i18n.t('credits.pickPackToBuyAgain'));
    expect(card.findAll(node => String(node.type) === 'Button')).toHaveLength(1);
    expect(
      packRows(renderer).every(row => (row.props as { disabled?: boolean }).disabled !== true)
    ).toBe(true);
    unmount();
  });

  it('says the store has not answered on the waiting row and in the card', async () => {
    owner.completingProductId = null;
    owner.purchaseWait = { productId: 'credits.usd10.v1', kind: 'store' };

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const waiting = i18n.t('credits.waitingForStore');
    const waitingRowNode = packRows(renderer).find(candidate =>
      labelOf(candidate).includes(waiting)
    );
    expect(waitingRowNode).toBeDefined();
    expect(allText(renderer)).not.toContain(i18n.t('credits.storeTimedOut'));
    const card = byTestId(renderer, waitCardId);
    if (!card) {
      throw new Error('expected the waiting card');
    }
    expect(textWithinCard(card)).toContain(waiting);
    expect(cards(renderer)).toHaveLength(1);
    unmount();
  });

  it('says the payment is pending on the row and in the card', async () => {
    owner.purchaseWait = { productId: 'credits.usd10.v1', kind: 'pending' };
    owner.hasUnresolvedPurchase = true;
    owner.purchaseResolution = 'found';
    owner.buyAgainProductId = 'credits.usd50.v1';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);

    const pending = i18n.t('credits.purchasePending');
    const pendingRowNode = packRows(renderer).find(candidate =>
      labelOf(candidate).includes(pending)
    );
    expect(pendingRowNode).toBeDefined();
    // The card in the slot carries the pending copy, and its actions stay
    // enabled because no purchase is in flight.
    const card = byTestId(renderer, cardId);
    if (!card) {
      throw new Error('expected the unresolved card');
    }
    expect(textWithinCard(card)).toContain(pending);
    const actions = card.findAll(node => String(node.type) === 'Button');
    expect(actions).toHaveLength(2);
    expect(
      actions.every(
        node =>
          (node.props as { disabled?: boolean }).disabled !== true &&
          (node.props as { accessibilityState?: { disabled?: boolean } }).accessibilityState
            ?.disabled !== true
      )
    ).toBe(true);
    expect(
      packRows(renderer).every(row => (row.props as { disabled?: boolean }).disabled !== true)
    ).toBe(true);
    unmount();
  });

  it('shows one card at most, with and without an error set', async () => {
    owner.hasUnresolvedPurchase = true;
    owner.purchaseResolution = 'found';

    const { renderer, unmount } = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(renderer).length === 4);
    expect(cards(renderer)).toHaveLength(1);

    // The purchase error is the floating region, not a card in the slot.
    owner.errorMessageKey = 'credits.storeTimedOut';
    const { unmount: unmountSecond, renderer: withError } = await renderWithProviders(
      createElement(CreditPurchaseScreen)
    );
    await waitFor(() => packRows(withError).length === 4);
    expect(cards(withError)).toHaveLength(1);
    expect(allText(withError)).toContain(i18n.t('credits.storeTimedOut'));
    unmount();
    unmountSecond();
  });

  it('leaves every pack row where it is when the purchase card appears, changes and goes', async () => {
    owner.hasUnresolvedPurchase = false;
    owner.purchaseWait = null;
    const absent = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(absent.renderer).length === 4);
    const placement = rowPlacement(absent.renderer);

    owner.purchaseWait = { productId: 'credits.usd10.v1', kind: 'store' };
    const waiting = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(waiting.renderer).length === 4);
    expect(byTestId(waiting.renderer, waitCardId)).toBeDefined();

    owner.hasUnresolvedPurchase = true;
    owner.purchaseResolution = 'found';
    owner.purchaseWait = null;
    const notice = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(notice.renderer).length === 4);
    const card = byTestId(notice.renderer, cardId);
    if (!card) {
      throw new Error('expected the purchase card');
    }
    const packArea = packRows(notice.renderer)[0]?.parent?.parent;
    const parent = card.parent;
    if (!packArea || !parent) {
      throw new Error('expected a mounted pack area and card');
    }
    expect(parent.children.indexOf(card)).toBeGreaterThan(parent.children.indexOf(packArea));

    owner.hasUnresolvedPurchase = false;
    const gone = await renderWithProviders(createElement(CreditPurchaseScreen));
    await waitFor(() => packRows(gone.renderer).length === 4);

    for (const step of [waiting.renderer, notice.renderer, gone.renderer]) {
      expect(rowPlacement(step)).toEqual(placement);
    }
    expect(byTestId(gone.renderer, cardId)).toBeUndefined();
    expect(byTestId(gone.renderer, waitCardId)).toBeUndefined();
    absent.unmount();
    waiting.unmount();
    notice.unmount();
    gone.unmount();
  });
});

function textWithinCard(card: TestRenderer.ReactTestInstance): string {
  const texts: string[] = [];
  const walk = (instance: TestRenderer.ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        texts.push(child);
      } else if (typeof child === 'number') {
        texts.push(String(child));
      } else {
        walk(child);
      }
    }
  };
  walk(card);
  return texts.join(' ');
}
