/* eslint-disable max-lines -- test-renderer is the DOM-free renderer for RN trees under vitest (node env, no jsdom). */

// Balance across owners: the card keeps the raw 2-element tRPC query key
// (`[path, { input, type }]`), never a userId-suffixed key. Owner switches are
// safe because sign-out clears the React Query cache (`queryClient.clear()`), so
// a new owner refetches and never reuses the previous owner's cached balance.

import { createElement, type ElementType, type ReactNode, useState } from 'react';
import type * as ReactModule from 'react';
import { Platform, Pressable } from 'react-native';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { CONTROL_PLANE_TIMEOUT_MESSAGE } from '@kilocode/app-shared/control-plane';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { CreditsCard, type CreditsCardOrgList } from './profile-credits-card';
import {
  ICON_TARGET_BOX_CLASS,
  LINE_ACTION_BOX_CLASS,
  STATE_ACTION_CLASS,
} from '@/lib/a11y/tap-target';
import { type OrgListEntry } from '@/lib/hooks/use-organization-queries';
import { OrganizationProvider, useOrganization } from '@/lib/organization-context';
import { ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

// The expiry sentence keeps its zone marker on the date's line with a no-break
// space inside a bidi isolate. Content assertions compare the readable text;
// the marker itself is asserted only where the wrapping behavior is under test.
const readable = (text: string) =>
  text.replaceAll(/[\u2066\u2068\u2069]/g, '').replaceAll('\u00A0', ' ');

/** One `caption` line at font scale 1, as the card reserves it (gate-measured). */
const CAPTION_LINE_DP = 14.1;

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const getContextBalanceQueryFn = vi.hoisted(() => vi.fn());
const personalCreditSummaryQueryFn = vi.hoisted(() => vi.fn());
const orgExpiringCreditsQueryFn = vi.hoisted(() => vi.fn());
const refetchUserId = vi.hoisted(() => vi.fn());
const currentUser = vi.hoisted(() => ({
  userId: undefined as string | undefined,
  isError: false,
}));
/** Window the card lays out in; a narrow one must stack the credits header. */
const windowDims = vi.hoisted(() => ({ width: 390, height: 844, fontScale: 1, scale: 2 }));
/** The safe-area side insets the scroller takes off the card's settled width. */
const insets = vi.hoisted(() => ({ left: 0, right: 0 }));

// The provider now announces the lost-membership recovery through the
// toast adapter, whose module graph reaches react-native's Flow source
// the mounted transform cannot parse. Suites mock the adapter (not the
// sonner package) so the mock sits at the edge that imports it.
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getContextBalance: {
        // tRPC builds `[path, { input, type }]`, so the account selection lives
        // in the key: a context switch is a different query, which is what
        // `keepPreviousData` then bridges while the new context's read runs.
        queryOptions: (input?: { organizationId?: string }) => ({
          queryKey: [
            ['user', 'getContextBalance'],
            { ...(input !== undefined && { input }), type: 'query' },
          ] as const,
          queryFn: getContextBalanceQueryFn,
        }),
      },
      getCreditSummary: {
        queryOptions: () => ({
          queryKey: ['user', 'getCreditSummary'] as const,
          queryFn: personalCreditSummaryQueryFn,
        }),
      },
    },
    organizations: {
      getExpiringCredits: {
        queryOptions: (input: { organizationId: string }) => ({
          queryKey: ['organizations', 'getExpiringCredits', input] as const,
          queryFn: orgExpiringCreditsQueryFn,
        }),
      },
    },
  }),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({
    userId: currentUser.userId,
    email: undefined,
    isLoading: false,
    isError: currentUser.isError,
    refetch: refetchUserId,
  }),
}));

const storage = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), remove: vi.fn() }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: storage.read,
  setItemAsync: storage.write,
  deleteItemAsync: storage.remove,
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  // Real semantics: owner/admin/billing_manager can manage billing.
  isMoneyRole: (role: string | undefined) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
}));

const routerPush = vi.hoisted(() => vi.fn());
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush, back: vi.fn() }),
}));
// The credits row opens its route through the press-burst guard; the assertions
// below read the router mock, so the guarded push is that same function.
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => routerPush,
}));

// The mounted OrganizationProvider reads the shared memberships from this
// list. The payload is driveable per test: a stored selection missing from
// the fetched list now recovers to the first membership (or Personal), so a
// test staging a stale stored selection seeds `listState.payload` with a
// list that still names it.
const listState = vi.hoisted(() => ({
  payload: [] as { organizationId: string; organizationName: string; role: string }[],
  isFetched: true,
  isFetchedAfterMount: true,
  isFetching: false,
  isError: false,
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: listState.payload,
    isFetched: listState.isFetched,
    isFetchedAfterMount: listState.isFetchedAfterMount,
    isFetching: listState.isFetching,
    isError: listState.isError,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('@/lib/auth/logout-cleanup', () => ({ unregisterActivityTokensAndTombstone: vi.fn() }));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: insets.left, right: insets.right, top: 0 }),
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: vi.fn() },
  FadeOut: { duration: vi.fn() },
  LinearTransition: { duration: vi.fn() },
}));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  // Sheet registers the app-level Android Back listener while it is visible.
  BackHandler: { addEventListener: vi.fn(() => ({ remove: () => undefined })) },
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: { isRTL: false },
  // The account picker's sheet is a native modal; honored like the real one so
  // the closed sheet renders nothing.
  Modal: (props: { visible?: boolean; children?: ReactNode }) =>
    props.visible ? createElement('Modal', null, props.children) : null,
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => windowDims,
}));

vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));

const balancePreference = vi.hoisted(() => ({ loaded: true }));

vi.mock('@/lib/hooks/use-hide-balance-preference', async () => {
  const { useState: useMockedState } = await vi.importActual<typeof ReactModule>('react');
  return {
    useHideBalancePreference: () => {
      const [hideBalance, setHideBalance] = useMockedState(false);
      return { hideBalance, hasLoaded: balancePreference.loaded, setHideBalance };
    },
  };
});

vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  Eye: 'Eye',
  EyeOff: 'EyeOff',
}));

vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => 'SKELETON',
}));

vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
  EYEBROW_LATIN_DISPLAY: 'font-mono-medium text-[11px]',
}));

const externalPurchase = vi.hoisted(() => ({ canLink: true }));
vi.mock('@/lib/billing/external-purchase-link', () => ({
  useCanLinkExternalPurchase: () => externalPurchase.canLink,
}));
const openExternalUrl = vi.hoisted(() => vi.fn());
vi.mock('@/lib/external-link', () => ({ openExternalUrl }));

const kiloPassCardProps = vi.hoisted(() => ({
  latest: undefined as { hideLoadingSkeleton?: boolean } | undefined,
}));
vi.mock('@/components/credits/credits-links', () => ({
  // The card's own contract is the balance block; the personal rows have their
  // own mounted suite.
  PersonalCreditsLinks: () => null,
}));

vi.mock('@/components/kilo-pass/kilo-pass-subscription-card', () => ({
  KiloPassSubscriptionCard: (props: { hideLoadingSkeleton?: boolean }) => {
    kiloPassCardProps.latest = props;
    return null;
  },
}));

/** Read the last render's props without the caller's narrowing of the store. */
function lastKiloPassProps(): { hideLoadingSkeleton?: boolean } | undefined {
  return kiloPassCardProps.latest;
}

vi.mock('@/lib/config', () => ({
  WEB_BASE_URL: 'https://example.com',
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
}));

// ── Helpers ────────────────────────────────────────────────────────────────

const BALANCE_KEY = [['user', 'getContextBalance'], { input: {}, type: 'query' }] as const;

/** A tRPC client rejection, as `readTrpcErrorField` reads it. */
function trpcError(code: string): Error {
  return Object.assign(new Error(code), { data: { code, message: code } });
}

/**
 * A read that never reached the server: a fetch rejection carries no tRPC code
 * and no HTTP status, which is what names the connection rather than the
 * server.
 */
function getConnectionBalanceFailure(): void {
  getContextBalanceQueryFn.mockRejectedValue(new TypeError('Network request failed'));
}
const savedMetadata = new Map<string, string>();
let saveCompletion: Promise<undefined> | undefined = undefined;

const organizationSwitch: { set: (id: string | null) => void } = { set: () => undefined };
/** The provider's latest published contract, so tests can await a selection phase. */
const organizationScope: {
  current: { selection: { status: string }; isLoaded: boolean } | undefined;
} = { current: undefined };

/**
 * The card plus the provider's own switch, which the header's account control
 * drives on screen. A test that switches accounts calls it directly, so the
 * card's balance behavior is observed without the picker owning the card.
 */
let setCardOrgList: ((next: CreditsCardOrgList) => void) | undefined = undefined;

function CardHarness({ orgList }: Readonly<{ orgList: CreditsCardOrgList }>) {
  const organization = useOrganization();
  const [currentOrgList, setCurrentOrgList] = useState(orgList);
  setCardOrgList = setCurrentOrgList;
  organizationSwitch.set = organization.setOrganizationId;
  organizationScope.current = organization;
  return createElement(CreditsCard, { enabled: true, orgList: currentOrgList });
}

async function mountCard(
  queryClient: QueryClient = createTestQueryClient(),
  orgs?: OrgListEntry[],
  orgList?: CreditsCardOrgList
) {
  // Most suites pass a plain membership list; the union's own states are given
  // only by the tests that drive the pending and failed windows.
  const resolvedOrgList: CreditsCardOrgList =
    orgList ?? (orgs !== undefined ? { status: 'ready', orgs } : { status: 'loading' });
  const ui = await renderWithProviders(createElement(CardHarness, { orgList: resolvedOrgList }), {
    queryClient,
    wrapper: OrganizationProvider,
  });
  return {
    ...ui,
    texts: () =>
      ui.renderer.root
        .findAll(() => true)
        .flatMap(node => node.children.filter(child => typeof child === 'string')),
    labels: () =>
      ui.renderer.root
        .findAll(() => true)
        .map(node => node.props.accessibilityLabel)
        .filter(label => typeof label === 'string'),
  };
}

/** The credits section's purchase action: the header control the card renders. */
function addCreditsAction(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(
    node => node.type === Pressable && node.props.accessibilityLabel === i18n.t('addCredits.cta')
  );
}

/** The purchase action when the scope offers one, without throwing when it does not. */
function findPurchase(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  return renderer.root.findAll(
    node => node.type === Pressable && node.props.accessibilityLabel === i18n.t('addCredits.cta')
  )[0];
}

/** Switches the active account through the provider, as the header control does. */
async function switchAccountTo(organizationId: string | null) {
  await act(() => {
    organizationSwitch.set(organizationId);
  });
}

/** Presses a plain control of the card by its visible label. */
async function pressLabel(renderer: ReactTestRenderer, label: string) {
  const target = renderer.root.find(
    node => node.type === Pressable && node.props.accessibilityLabel === label
  );
  await act(() => {
    (target.props.onPress as () => void)();
  });
}

/** A node's class tokens, so a class assertion never depends on their order. */
function classesOf(node: ReactTestInstance): string[] {
  return String(node.props.className ?? '')
    .split(/\s+/)
    .filter(Boolean);
}

function hasClasses(node: ReactTestInstance, expected: readonly string[]): boolean {
  const tokens = classesOf(node);
  return expected.every(token => tokens.includes(token));
}

/** Whether `node` or one of its descendants renders the given string. */
function renders(node: ReactTestInstance, text: string): boolean {
  return (
    node.findAll(
      candidate =>
        candidate.children.some(child => typeof child === 'string' && child.includes(text)) ||
        // A mock child rendered as a bare component name, such as
        // `'SKELETON'`, is its own text.
        (typeof candidate.type === 'string' && candidate.type === text)
    ).length > 0
  );
}

/** The card's balance shell: its only `min-h-16 rounded-xl bg-secondary` box. */
function balanceBlock(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(
    node =>
      Object.is(node.type, 'View') && hasClasses(node, ['min-h-16', 'rounded-xl', 'bg-secondary'])
  );
}

/** The value column of any layout: the amount (or its retry surface) and the note. */
function valueColumn(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(
    node => Object.is(node.type, 'View') && hasClasses(node, ['min-h-[48px]', 'flex-1', 'gap-1'])
  );
}

/** The value line of the stacked layout: the amount and its visibility toggle. */
function amountRow(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(
    node =>
      Object.is(node.type, 'View') &&
      String(node.props.className) === 'min-w-0 flex-row items-center gap-1'
  );
}

/** The note's fixed box: the one View the card tags as the expiry slot. */
function noteSlot(renderer: ReactTestRenderer): ReactTestInstance {
  const [slot] = renderer.root.findAll(node => node.props.testID === 'credits-expiry-slot');
  if (slot === undefined) {
    throw new Error('The card painted no expiry slot');
  }
  return slot;
}

/** The height the slot reserves, in dp, at the test's font scale of 1. */
function slotHeight(slot: ReactTestInstance): number {
  const style: unknown = slot.props.style;
  if (style === null || typeof style !== 'object' || !('minHeight' in style)) {
    return 0;
  }
  const { minHeight } = style;
  return typeof minHeight === 'number' ? minHeight : 0;
}

beforeEach(() => {
  Platform.OS = 'ios';
  balancePreference.loaded = true;
  windowDims.width = 390;
  windowDims.fontScale = 1;
  insets.left = 0;
  insets.right = 0;
  // A test that simulates the app reporting offline must not leak that state.
  onlineManager.setOnline(true);
  savedMetadata.clear();
  saveCompletion = undefined;
  externalPurchase.canLink = true;
  openExternalUrl.mockReset();
  // The shared memberships the provider reads default to none; tests that
  // stage a stored selection set their own payload.
  listState.payload = [];
  listState.isFetched = true;
  listState.isFetchedAfterMount = true;
  listState.isFetching = false;
  listState.isError = false;
  organizationScope.current = undefined;
  setCardOrgList = undefined;
  routerPush.mockReset();
  storage.read.mockReset().mockImplementation(async (key: string) => {
    await Promise.resolve();
    return savedMetadata.get(key) ?? null;
  });
  storage.write.mockReset().mockImplementation(async (key: string, value: string) => {
    await saveCompletion;
    savedMetadata.set(key, value);
  });
  storage.remove.mockReset().mockImplementation(async (key: string) => {
    await saveCompletion;
    savedMetadata.delete(key);
  });
  getContextBalanceQueryFn.mockReset();
  getContextBalanceQueryFn.mockResolvedValue(null);
  personalCreditSummaryQueryFn.mockReset();
  orgExpiringCreditsQueryFn.mockReset();
  orgExpiringCreditsQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
  refetchUserId.mockReset();
  currentUser.userId = undefined;
  currentUser.isError = false;
  personalCreditSummaryQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
});

describe('CreditsCard balance state', () => {
  it('shows available credit details while the balance request is pending', async () => {
    currentUser.userId = 'user-a';
    const pendingBalance = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(pendingBalance.promise);
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [{ balance_mUsd: 2_000_000, expiry_date: '2099-12-17T12:00:00Z' }],
    });
    const { renderer, texts, unmount } = await mountCard();
    try {
      await waitFor(() => texts().some(text => text.includes('$2.00')));
      expect(texts()).toContain('SKELETON');
      expect(addCreditsAction(renderer).props.accessibilityRole).toBe('button');
      expect(texts()).not.toContain('$0.00');
      await act(async () => {
        pendingBalance.resolve({ balance: 7 });
        await pendingBalance.promise;
      });
      await waitFor(() => texts().includes('$7.00'));
      expect(texts().some(text => text.includes('$2.00'))).toBe(true);
    } finally {
      unmount();
      pendingBalance.resolve({ balance: 7 });
    }
  });

  it('masks credit amounts until the balance privacy preference loads', async () => {
    currentUser.userId = 'user-a';
    balancePreference.loaded = false;
    getContextBalanceQueryFn.mockResolvedValue({ balance: 7 });
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [{ balance_mUsd: 2_000_000, expiry_date: '2099-12-17T12:00:00Z' }],
    });
    const { texts, unmount } = await mountCard();
    try {
      await waitFor(() => texts().some(text => text.includes('2099')));
      const rendered = texts().join(' ');
      expect(rendered).toContain('*****');
      expect(rendered).not.toContain('$2.00');
      expect(rendered).not.toContain('$7.00');
    } finally {
      unmount();
    }
  });

  it('shows no in-progress indicator while a cached balance refreshes', async () => {
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });

    const queryClient = createTestQueryClient();
    queryClient.setQueryData(BALANCE_KEY, { balance: 10 });

    const { renderer, texts, unmount } = await mountCard(queryClient);
    await waitFor(() => texts().includes('$10.00'));

    // A refresh that never answers: the indicator used to ride every in-flight
    // refresh, so this one spun until the read finally settled -- or forever.
    const stalledRefresh = Promise.withResolvers<undefined>();
    getContextBalanceQueryFn.mockReturnValue(stalledRefresh.promise);
    act(() => {
      // The refetch never answers, so this promise stays pending by design.
      void queryClient.invalidateQueries({ queryKey: BALANCE_KEY });
    });
    await waitFor(() => queryClient.getQueryState(BALANCE_KEY)?.fetchStatus === 'fetching');
    // Flush the observer notification the refetch schedules, so the card is
    // judged on a render that knows the refresh is in flight.
    await act(async () => {
      const tick = Promise.withResolvers<undefined>();
      setTimeout(() => {
        tick.resolve(undefined);
      }, 0);
      await tick.promise;
    });

    expect(renderer.root.findAllByType('ActivityIndicator' as ElementType)).toHaveLength(0);
    expect(texts()).toContain('$10.00');

    unmount();
  });

  it('shows the skeleton instead of the previous account balance while a switch settles', async () => {
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });
    // Member roles keep the amount on the member read, whose switch window this
    // test observes; a money role's amount comes from the list with no read.
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'member' },
      { organizationId: 'org-b', organizationName: 'Beta', role: 'member' },
    ] as OrgListEntry[];
    listState.payload = orgs;
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');

    const { texts, unmount } = await mountCard(createTestQueryClient(), orgs);
    await waitFor(() => texts().includes('$10.00'));

    // The newly selected account's read never answers: the previous account's
    // amount must not stay on the row under the new account's name.
    const stalled = Promise.withResolvers<undefined>();
    getContextBalanceQueryFn.mockReturnValue(stalled.promise);
    await switchAccountTo('org-b');

    await waitFor(() => texts().includes('SKELETON'));
    expect(texts()).not.toContain('$10.00');

    unmount();
  });

  it.each([
    { name: 'empty credits', expiringCreditGroups: [] },
    {
      name: 'nonexpiring credits',
      expiringCreditGroups: [{ balance_mUsd: 10_000_000, expiry_date: null }],
    },
  ])(
    'keeps the expiry note visible for $name when amounts are hidden',
    async ({ expiringCreditGroups }) => {
      currentUser.userId = 'user-a';
      getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });
      personalCreditSummaryQueryFn.mockResolvedValue({ expiringCreditGroups });
      const { renderer, texts, unmount } = await mountCard();
      await waitFor(() => texts().includes('No expiring credits.'));

      await pressLabel(renderer, 'Hide balance');
      expect(texts()).toContain('No expiring credits.');
      expect(texts()).toContain('*****');
      expect(texts()).not.toContain('$10.00');
      unmount();
    }
  );

  it('masks the expiry amount and keeps its date and explanation visible', async () => {
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [{ balance_mUsd: 2_000_000, expiry_date: '2099-12-17T12:00:00Z' }],
    });
    const { renderer, texts, unmount } = await mountCard();
    const explanation =
      ' in credits expires 12/17/2099 (UTC). Credits with the earliest expiry are used first.';
    await waitFor(() =>
      texts()
        .map(text => readable(text))
        .includes(`$2.00${explanation}`)
    );

    await pressLabel(renderer, 'Hide balance');
    expect(texts().map(text => readable(text))).toContain(`*****${explanation}`);
    expect(texts().map(text => readable(text))).not.toContain(`$2.00${explanation}`);
    expect(texts()).not.toContain('$10.00');
    await pressLabel(renderer, 'Show balance');
    expect(texts().map(text => readable(text))).toContain(`$2.00${explanation}`);
    expect(texts()).toContain('$10.00');
    unmount();
  });

  it('reserves the expiry note while the credit blocks load', async () => {
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });
    const pending = Promise.withResolvers<{ expiringCreditGroups: [] }>();
    personalCreditSummaryQueryFn.mockReturnValue(pending.promise);
    const { renderer, texts, unmount } = await mountCard();
    await waitFor(() => texts().includes('$10.00'));

    expect(texts()).toContain('SKELETON');
    expect(texts()).not.toContain('No expiring credits.');
    await pressLabel(renderer, 'Hide balance');
    expect(texts()).toContain('SKELETON');
    await act(async () => {
      pending.resolve({ expiringCreditGroups: [] });
      await pending.promise;
    });
    await waitFor(() => texts().includes('No expiring credits.'));
    expect(texts()).not.toContain('SKELETON');
    unmount();
  });

  it.each(['personal', 'organization'])(
    'shows unavailable expiry for failed %s credits',
    async context => {
      currentUser.userId = 'user-a';
      getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });
      const orgs = [
        { organizationId: 'org-a', organizationName: 'Acme', role: 'owner', balance: 0 },
      ] as OrgListEntry[];
      if (context === 'organization') {
        listState.payload = orgs;
        savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
        orgExpiringCreditsQueryFn.mockRejectedValue(new Error('Unavailable'));
      } else {
        personalCreditSummaryQueryFn.mockRejectedValue(new Error('Unavailable'));
      }
      const { renderer, texts, unmount } = await mountCard(createTestQueryClient(), orgs);
      await waitFor(() => texts().includes('Credit expiry unavailable.'));
      expect(texts()).not.toContain('No expiring credits.');
      const [failureText] = renderer.root.findAll(
        node => Object.is(node.type, 'Text') && node.props.children === 'Credit expiry unavailable.'
      );
      expect(failureText?.props.variant).toBe('caption');
      await pressLabel(renderer, 'Hide balance');
      expect(texts()).toContain('Credit expiry unavailable.');
      unmount();
    }
  );

  it('reserves expiry for the selected organization while its credits load', async () => {
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'owner', balance: 10_000_000 },
      { organizationId: 'org-b', organizationName: 'Beta', role: 'owner', balance: 10_000_000 },
    ] as OrgListEntry[];
    listState.payload = orgs;
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    orgExpiringCreditsQueryFn.mockResolvedValue({
      expiringCreditGroups: [{ balance_mUsd: 2_000_000, expiry_date: '2099-12-17T12:00:00Z' }],
    });
    const { texts, unmount } = await mountCard(createTestQueryClient(), orgs);
    const previousNote =
      '$2.00 in credits expires 12/17/2099 (UTC). Credits with the earliest expiry are used first.';
    await waitFor(() =>
      texts()
        .map(text => readable(text))
        .includes(previousNote)
    );
    const pending = Promise.withResolvers<{ expiringCreditGroups: [] }>();
    orgExpiringCreditsQueryFn.mockReturnValue(pending.promise);
    await switchAccountTo('org-b');
    await waitFor(() => texts().includes('$10.00') && texts().includes('SKELETON'));

    expect(texts()).not.toContain(previousNote);
    expect(texts()).not.toContain('No expiring credits.');
    await act(async () => {
      pending.resolve({ expiringCreditGroups: [] });
      await pending.promise;
    });
    await waitFor(() => texts().includes('No expiring credits.'));
    expect(texts()).not.toContain('SKELETON');
    unmount();
  });

  it.each([
    { name: 'expired grants', future: false },
    { name: 'mixed grants', future: true },
  ])('excludes elapsed expiry dates from $name', async ({ future }) => {
    const now = Date.parse('2026-10-17T12:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [
        { balance_mUsd: 1_900_000, expiry_date: '2026-06-17T12:00:00Z' },
        { balance_mUsd: 3_000_000, expiry_date: '2026-10-17T12:00:00Z' },
        { balance_mUsd: 7_000_000, expiry_date: null },
        ...(future ? [{ balance_mUsd: 2_000_000, expiry_date: '2026-12-17T12:00:00Z' }] : []),
      ],
    });
    try {
      const { texts, unmount } = await mountCard();
      try {
        await waitFor(() => texts().includes('$0.00') && !texts().includes('SKELETON'));
        const notes = texts().filter(text => text.includes('in credits expires'));
        expect(notes.map(text => readable(text))).toEqual(
          future
            ? [
                '$2.00 in credits expires 12/17/2026 (UTC). Credits with the earliest expiry are used first.',
              ]
            : []
        );
      } finally {
        unmount();
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('excludes elapsed expiry dates from organization credits', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-17T12:00:00Z'));
    currentUser.userId = 'user-a';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
    // The personal query keeps its own future grant, so a subtitle built from
    // it would read $5.00 expiring 1/17/2027, and one that summed both sources
    // would read $7.00 expiring 12/17/2026.
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [{ balance_mUsd: 5_000_000, expiry_date: '2027-01-17T12:00:00Z' }],
    });
    orgExpiringCreditsQueryFn.mockResolvedValue({
      expiringCreditGroups: [
        { balance_mUsd: 1_900_000, expiry_date: '2026-06-17T12:00:00Z' },
        { balance_mUsd: 2_000_000, expiry_date: '2026-12-17T12:00:00Z' },
      ],
    });
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'owner', balance: 0 },
    ] as OrgListEntry[];
    listState.payload = orgs;
    try {
      const { texts, unmount } = await mountCard(createTestQueryClient(), orgs);
      try {
        await waitFor(() => texts().includes('$0.00') && !texts().includes('SKELETON'));
        expect(
          texts()
            .filter(text => text.includes('in credits expires'))
            .map(text => readable(text))
        ).toEqual([
          '$2.00 in credits expires 12/17/2026 (UTC). Credits with the earliest expiry are used first.',
        ]);
      } finally {
        unmount();
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('shows no expiring credits for an empty organization block list', async () => {
    currentUser.userId = 'user-a';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
    orgExpiringCreditsQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'owner', balance: 0 },
    ] as OrgListEntry[];
    listState.payload = orgs;
    const { texts, unmount } = await mountCard(createTestQueryClient(), orgs);
    try {
      await waitFor(() => texts().includes('$0.00') && !texts().includes('SKELETON'));
      expect(texts().filter(text => text.includes('in credits expires'))).toEqual([]);
      expect(texts()).toContain('No expiring credits.');
    } finally {
      unmount();
    }
  });

  it('shows a skeleton (not $0) when no signed-in user is resolved yet', async () => {
    const { renderer, texts, unmount } = await mountCard();

    expect(texts()).toContain('SKELETON');
    expect(texts()).not.toContain('$0.00');
    // The personal purchase is the section action, so it never pops in when
    // the balance read answers.
    expect(addCreditsAction(renderer).props.accessibilityRole).toBe('button');

    unmount();
  });

  it('hides the KiloPass loading skeleton while the balance skeleton is the section loader', async () => {
    // One loading indicator per section: while the balance slot shimmers, the
    // card reserves its slot quietly; once the balance resolves, the card may
    // show its own loader again.
    kiloPassCardProps.latest = undefined;
    const { unmount } = await mountCard();
    expect(lastKiloPassProps()?.hideLoadingSkeleton).toBe(true);
    unmount();

    kiloPassCardProps.latest = undefined;
    const queryClient = createTestQueryClient();
    currentUser.userId = 'user-1';
    queryClient.setQueryData([...BALANCE_KEY], { balance: 10 });
    const settled = await mountCard(queryClient);
    await waitFor(() => settled.texts().includes('$10.00'));
    expect(lastKiloPassProps()?.hideLoadingSkeleton).toBe(false);
    settled.unmount();
  });

  it('shows a cached balance without reusing it after an account change', async () => {
    const queryClient = createTestQueryClient();

    // Owner A signs in and has a cached balance.
    currentUser.userId = 'user-A';
    queryClient.setQueryData([...BALANCE_KEY], { balance: 10 });

    // Hold the next owner's balance fetch until the test resolves it, so the
    // skeleton state between the switch and the resolved fetch is observable.
    const balanceB = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(balanceB.promise);

    const a = await mountCard(queryClient);

    // User A renders from cache once the organization selection and note read settle.
    await waitFor(() => a.texts().includes('$10.00') && !a.texts().includes('SKELETON'));
    expect(a.texts()).toContain('$10.00');
    expect(a.texts()).not.toContain('SKELETON');

    // Sign-out unmounts the profile and clears the React Query cache.
    a.unmount();

    // Owner B mounts with an empty cache and must refetch.
    currentUser.userId = 'user-B';
    const b = await mountCard(queryClient);

    // B must never reuse A's cache: show the skeleton while B's fetch is in
    // flight, and A's dollars must never appear as the current amount.
    expect(b.texts()).toContain('SKELETON');
    expect(b.texts()).not.toContain('$10.00');

    // Resolve user B's balance.
    await act(() => {
      balanceB.resolve({ balance: 25 });
    });
    await waitFor(() => b.texts().includes('$25.00'));

    expect(b.texts()).toContain('$25.00');
    expect(b.texts()).not.toContain('$10.00');

    b.unmount();
  });

  it('retries account and balance reads after the account read fails', async () => {
    currentUser.isError = true;

    const { renderer, texts, unmount } = await mountCard();

    expect(addCreditsAction(renderer).props.accessibilityRole).toBe('button');
    expect(texts()).not.toContain('$0.00');

    const errorPressable = renderer.root.find(
      node =>
        node.type === Pressable &&
        node.props.accessibilityRole === 'button' &&
        node.props.accessibilityLabel === 'Failed to load balance. Tap to retry.'
    );
    await act(async () => {
      const onPress = errorPressable.props.onPress as () => void;
      onPress();
      await Promise.resolve();
    });

    expect(refetchUserId).toHaveBeenCalledTimes(1);
    // The balance read already started alongside the identity read, and the
    // retry asks for it again with the identity.
    expect(getContextBalanceQueryFn).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('toggles the balance between the amount and ***** with a spoken label per state', async () => {
    currentUser.userId = 'user-A';
    const queryClient = createTestQueryClient();
    queryClient.setQueryData([...BALANCE_KEY], { balance: 10 });

    const { renderer, texts, labels, unmount } = await mountCard(queryClient);
    await waitFor(() => texts().includes('$10.00'));
    // The amount is spoken as itself: pass the amount, not nothing, because a
    // label React Native stops receiving keeps its previous value on Android.
    expect(labels()).toEqual(expect.arrayContaining(['$10.00']));
    expect(labels()).not.toContain('Balance hidden');

    const hide = renderer.root.findByProps({ accessibilityLabel: 'Hide balance' });
    expect(hide.props.accessibilityRole).toBe('button');
    await act(() => {
      (hide.props.onPress as () => void)();
    });

    expect(texts()).toContain('*****');
    expect(texts()).not.toContain('$10.00');
    expect(labels()).toEqual(expect.arrayContaining(['Balance hidden']));
    expect(labels()).not.toContain('$10.00');
    const show = renderer.root.findByProps({ accessibilityLabel: 'Show balance' });
    expect(show.findAllByType('Eye' as ElementType)).toHaveLength(1);

    await act(() => {
      (show.props.onPress as () => void)();
    });
    expect(texts()).toContain('$10.00');
    expect(texts()).not.toContain('*****');
    expect(labels()).toEqual(expect.arrayContaining(['$10.00']));
    expect(labels()).not.toContain('Balance hidden');

    unmount();
  });

  it('gives the balance toggle the shared 48dp icon box as its own target', async () => {
    currentUser.userId = 'user-A';
    const queryClient = createTestQueryClient();
    queryClient.setQueryData([...BALANCE_KEY], { balance: 10 });

    const { renderer, texts, unmount } = await mountCard(queryClient);
    await waitFor(() => texts().includes('$10.00'));

    // The audit reads the button's own node rect: `min-h-11` is 38.5pt under
    // NativeWind's 14pt rem, and `hitSlop` never widens that rect.
    const toggle = renderer.root.findByProps({ accessibilityLabel: 'Hide balance' });
    expect(String(toggle.props.className)).toContain(ICON_TARGET_BOX_CLASS);
    expect(toggle.props.hitSlop).toBeUndefined();

    unmount();
  });

  it('keeps the expiry zone on its date when the sentence wraps in a right-to-left language', async () => {
    currentUser.userId = 'user-A';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 2 });
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [{ balance_mUsd: 2_000_000, expiry_date: '2027-08-27T12:00:00Z' }],
    });
    await i18n.changeLanguage('ar');
    try {
      const { texts, unmount } = await mountCard();
      // A breakable space let the wrapped zone marker start the next line, where
      // a right-to-left sentence reads it after the following sentence, detached
      // from the date it belongs to.
      let note = '';
      await waitFor(() => {
        note = texts().find(text => text.includes('UTC')) ?? '';
        return note.includes('\u00A0');
      });
      expect(note).toContain('\u00A0\u2068(UTC)\u2069');
      expect(note).not.toContain(' (UTC)');
      // The amount reads symbol-first like the headline, not `2.00$`.
      expect(note).toMatch(/\u2066\$[^\u2069]+\u2069/);
      unmount();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('paints a negative balance with the sign in front of the symbol', async () => {
    currentUser.userId = 'user-A';
    getContextBalanceQueryFn.mockResolvedValue({ balance: -5 });

    const { texts, unmount } = await mountCard();
    await waitFor(() => texts().includes('-$5.00'));

    // A balance can go negative; the sign leads the whole amount, and no
    // "$-5.00" form of the same figure.
    expect(texts()).not.toContain('$-5.00');
    unmount();
  });

  it('keeps the symbol in front of the amount in a right-to-left language', async () => {
    currentUser.userId = 'user-A';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 10 });
    await i18n.changeLanguage('ar');
    try {
      const { renderer, texts, unmount } = await mountCard();
      let amount = '';
      await waitFor(() => {
        amount = texts().find(text => text.includes('$')) ?? '';
        return amount.length > 0;
      });
      // The formatter's own pattern for this language puts the currency behind
      // the number ("0.00 $"), so the same balance read as a different figure
      // than the "$0.00" the other cells paint (design review, Profile rtl
      // cell, 2026-11-07). The digits stay the locale's.
      expect(amount.startsWith('$')).toBe(true);
      expect(amount).not.toContain('\u00A0');
      expect(amount).not.toContain(' ');
      // The run also carries its own direction, so the symbol cannot move
      // behind the number in a right-to-left paragraph.
      const amountNode = renderer.root.find(
        node => Object.is(node.type, 'Text') && node.children.includes(amount)
      );
      expect(amountNode.props.style).toEqual({ direction: 'ltr', writingDirection: 'ltr' });
      unmount();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('shows the nearest paid or bonus deadline and masks its amount with the balance', async () => {
    currentUser.userId = 'user-A';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 65 });
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [
        { balance_mUsd: 10_000_000, expiry_date: '2027-10-15T00:00:00Z' },
        { balance_mUsd: 5_000_000, expiry_date: '2027-10-15T00:00:00Z' },
        { balance_mUsd: 50_000_000, expiry_date: '2028-10-15T00:00:00Z' },
      ],
    });
    const { renderer, texts, unmount } = await mountCard();
    await waitFor(() => texts().some(text => readable(text).includes('$15.00 in credits expires')));
    expect(texts().some(text => readable(text).includes('$65.00 in credits expires'))).toBe(false);
    expect(texts().some(text => readable(text).includes('bonus credits'))).toBe(false);

    const hide = renderer.root.findByProps({ accessibilityLabel: 'Hide balance' });
    await act(() => {
      (hide.props.onPress as () => void)();
    });
    expect(texts().map(text => readable(text))).toContain(
      '***** in credits expires 10/15/2027 (UTC). Credits with the earliest expiry are used first.'
    );
    unmount();
  });
});

describe('CreditsCard organization balance source', () => {
  // 36_120_000 microdollars is $36.12: a member's `$0.00` read under the same
  // organization name is visibly wrong beside it.
  const organizationBalance = 36_120_000;
  const billingManagerOrgs = [
    {
      organizationId: 'org-a',
      organizationName: 'Acme',
      role: 'billing_manager',
      balance: organizationBalance,
    },
  ] as OrgListEntry[];

  // Every money role manages the organization's money, so every one of them
  // paints the organization's own balance. The member read answers zero for
  // them — the defect was painting that figure under the organization's name.
  it.each(['owner', 'admin', 'billing_manager'])(
    'paints the organization balance for a %s instead of the member read',
    async role => {
      currentUser.userId = 'user-1';
      savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
      const moneyRoleOrgs = [{ ...billingManagerOrgs[0], role }] as OrgListEntry[];
      getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
      listState.payload = moneyRoleOrgs;

      const { texts, unmount } = await mountCard(createTestQueryClient(), undefined, {
        status: 'ready',
        orgs: moneyRoleOrgs,
      });
      try {
        await waitFor(() => texts().includes('$36.12'));
        expect(texts()).not.toContain('$0.00');
        // The amount is the organization's own balance, so no member-scope copy.
        expect(texts()).not.toContain('Available to spend in this organization');
      } finally {
        unmount();
      }
    }
  );

  it.each(['owner', 'admin', 'billing_manager'])(
    'skips the unused member balance read for a %s while loading organization credits',
    async role => {
      currentUser.userId = 'user-1';
      savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
      const moneyRoleOrgs = [{ ...billingManagerOrgs[0], role }] as OrgListEntry[];
      getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
      listState.payload = moneyRoleOrgs;

      const { texts, unmount } = await mountCard(createTestQueryClient(), undefined, {
        status: 'ready',
        orgs: moneyRoleOrgs,
      });
      try {
        await waitFor(
          () => texts().includes('$36.12') && orgExpiringCreditsQueryFn.mock.calls.length === 1
        );
        expect(getContextBalanceQueryFn).not.toHaveBeenCalled();
        expect(orgExpiringCreditsQueryFn).toHaveBeenCalledTimes(1);
      } finally {
        unmount();
      }
    }
  );

  it('starts the member balance read in parallel while the organization role is still loading', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    listState.payload = billingManagerOrgs;
    const pendingBalance = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(pendingBalance.promise);

    const { texts, unmount } = await mountCard(createTestQueryClient());
    try {
      await waitFor(
        () =>
          getContextBalanceQueryFn.mock.calls.length === 1 &&
          orgExpiringCreditsQueryFn.mock.calls.length === 1 &&
          texts().includes('SKELETON')
      );
      expect(getContextBalanceQueryFn).toHaveBeenCalledTimes(1);
      expect(orgExpiringCreditsQueryFn).toHaveBeenCalledTimes(1);
      expect(texts()).toContain('SKELETON');
      expect(texts()).not.toContain('$0.00');
    } finally {
      unmount();
      pendingBalance.resolve({ balance: 0 });
    }
  });

  it('keeps the balance skeleton until the organization role settles even after the parallel read answers', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    listState.payload = billingManagerOrgs;
    getContextBalanceQueryFn.mockResolvedValue({ balance: 7 });

    const { texts, unmount } = await mountCard(createTestQueryClient());
    try {
      await waitFor(() => getContextBalanceQueryFn.mock.calls.length === 1);
      await act(async () => {
        await Promise.resolve();
      });
      expect(texts()).toContain('SKELETON');
      expect(texts()).not.toContain('$7.00');
      expect(texts()).not.toContain('$0.00');
    } finally {
      unmount();
    }
  });

  it('keeps a refused membership list failure when the parallel member read timed out', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    listState.payload = billingManagerOrgs;
    getContextBalanceQueryFn.mockRejectedValue(
      Object.assign(new Error(CONTROL_PLANE_TIMEOUT_MESSAGE), {
        data: { code: 'INTERNAL_SERVER_ERROR', message: CONTROL_PLANE_TIMEOUT_MESSAGE },
      })
    );

    const { labels, texts, unmount } = await mountCard(createTestQueryClient());
    try {
      await waitFor(() => getContextBalanceQueryFn.mock.calls.length === 1);
      await act(async () => {
        setCardOrgList?.({
          status: 'error',
          error: trpcError('FORBIDDEN'),
          retry: vi.fn<() => void>(),
        });
        await Promise.resolve();
      });
      await waitFor(() => texts().includes("You don't have permission to view this balance."));
      expect(labels()).not.toContain('Failed to load balance. Tap to retry.');
    } finally {
      unmount();
    }
  });

  it('keeps a retryable membership list failure when the parallel member read was refused', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    listState.payload = billingManagerOrgs;
    getContextBalanceQueryFn.mockRejectedValue(trpcError('FORBIDDEN'));

    const { labels, texts, unmount } = await mountCard(createTestQueryClient());
    try {
      await waitFor(() => getContextBalanceQueryFn.mock.calls.length === 1);
      await act(async () => {
        setCardOrgList?.({
          status: 'error',
          error: trpcError('INTERNAL_SERVER_ERROR'),
          retry: vi.fn<() => void>(),
        });
        await Promise.resolve();
      });
      await waitFor(() => labels().includes('Failed to load balance. Tap to retry.'));
      expect(texts()).not.toContain("You don't have permission to view this balance.");
    } finally {
      unmount();
    }
  });

  it('starts personal balance and credit block reads before the identity resolves', async () => {
    currentUser.userId = undefined;
    const pendingBalance = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(pendingBalance.promise);

    const { texts, unmount } = await mountCard();
    try {
      await waitFor(
        () =>
          getContextBalanceQueryFn.mock.calls.length === 1 &&
          personalCreditSummaryQueryFn.mock.calls.length === 1
      );
      expect(texts()).toContain('SKELETON');
      expect(texts()).not.toContain('$0.00');
    } finally {
      unmount();
      pendingBalance.resolve({ balance: 0 });
    }
  });

  it("paints a plain member's spend balance with its scope caption", async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    getContextBalanceQueryFn.mockResolvedValue({ balance: 4.2 });
    const orgs = [
      {
        organizationId: 'org-a',
        organizationName: 'Acme',
        role: 'member',
        balance: organizationBalance,
      },
    ] as OrgListEntry[];
    listState.payload = orgs;

    const { texts, unmount } = await mountCard(createTestQueryClient(), orgs);
    try {
      // The allowance the server caps at the organization balance, not the
      // organization balance itself; the caption marks the member branch, so
      // the wait cannot pass on the personal frame before the context restores.
      await waitFor(
        () =>
          texts().includes('$4.20') && texts().includes('Available to spend in this organization')
      );
      expect(texts()).not.toContain('$36.12');
    } finally {
      unmount();
    }
  });

  it('hides the member scope caption while the balance block paints its failure', async () => {
    // The caption describes the amount under it, so the failure window keeps
    // its row and takes it out of sight and out of the reading order: the card
    // must not explain an amount that is not on screen.
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    getContextBalanceQueryFn.mockRejectedValue(trpcError('INTERNAL_SERVER_ERROR'));
    const orgs = [
      {
        organizationId: 'org-a',
        organizationName: 'Acme',
        role: 'member',
        balance: organizationBalance,
      },
    ] as OrgListEntry[];
    listState.payload = orgs;

    const { renderer, texts, unmount } = await mountCard(createTestQueryClient(), orgs);
    try {
      await waitFor(() => texts().includes("Couldn't load balance"));

      const captions = renderer.root.findAll(
        node =>
          Object.is(node.type, 'Text') &&
          node.children.some(
            child =>
              typeof child === 'string' && child === 'Available to spend in this organization'
          )
      );
      // The row stays in the tree, so the block keeps the height the amount
      // paints at; no other copy of the caption can be visible beside it.
      expect(captions).toHaveLength(1);
      const caption = renderer.root.find(
        node =>
          Object.is(node.type, 'Text') &&
          node.children.some(
            child =>
              typeof child === 'string' && child === 'Available to spend in this organization'
          )
      );
      expect(hasClasses(caption, ['text-xs', 'opacity-0'])).toBe(true);
      expect(caption.props.accessibilityElementsHidden).toBe(true);
      expect(caption.props.importantForAccessibility).toBe('no');
    } finally {
      unmount();
    }
  });

  it('turns a failed membership list into the balance retry surface', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
    const retryOrganizations = vi.fn<() => void>();
    // The provider still needs the memberships to restore the selection.
    listState.payload = billingManagerOrgs;

    const { renderer, labels, texts, unmount } = await mountCard(
      createTestQueryClient(),
      undefined,
      { status: 'error', error: trpcError('INTERNAL_SERVER_ERROR'), retry: retryOrganizations }
    );
    try {
      await waitFor(() => labels().includes('Failed to load balance. Tap to retry.'));
      expect(texts()).toContain("Couldn't load balance");
      expect(texts()).not.toContain('$36.12');

      const retry = renderer.root.find(
        node =>
          node.type === Pressable &&
          node.props.accessibilityRole === 'button' &&
          node.props.accessibilityLabel === 'Failed to load balance. Tap to retry.'
      );
      await act(async () => {
        (retry.props.onPress as () => void)();
        await Promise.resolve();
      });

      expect(retryOrganizations).toHaveBeenCalledTimes(1);
      expect(refetchUserId).toHaveBeenCalledTimes(1);
      // A failed list leaves no role to choose a source by, so the member
      // balance read stays off and the retry cannot fetch past that gate.
      expect(getContextBalanceQueryFn).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('keeps a Personal balance failure out of the membership list error', async () => {
    // A Personal balance comes from `getContextBalance` alone; the membership
    // read stands for an organization context only. A failed list must not
    // rename the personal failure's kind or drop its Retry. The empty settled
    // membership list is what leaves the provider on Personal.
    currentUser.userId = 'user-1';
    savedMetadata.delete(ORGANIZATION_STORAGE_KEY);
    getContextBalanceQueryFn.mockRejectedValue(trpcError('INTERNAL_SERVER_ERROR'));
    listState.payload = [];

    const { renderer, texts, unmount } = await mountCard(createTestQueryClient(), undefined, {
      status: 'error',
      error: trpcError('FORBIDDEN'),
      retry: vi.fn<() => void>(),
    });
    try {
      await waitFor(() => texts().includes("Couldn't load balance"));
      expect(texts()).not.toContain("You don't have permission to view this balance.");

      const retry = renderer.root.findAll(
        node =>
          node.type === Pressable &&
          node.props.accessibilityLabel === 'Failed to load balance. Tap to retry.'
      );
      expect(retry).toHaveLength(1);
    } finally {
      unmount();
    }
  });

  it('names a refused membership list instead of offering a retry', async () => {
    // The list is where this context's balance comes from, so its refusal is
    // the balance's own refusal: the retryable line beside a Retry could never
    // succeed on a permission error.
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
    listState.payload = billingManagerOrgs;

    const { renderer, texts, unmount } = await mountCard(createTestQueryClient(), undefined, {
      status: 'error',
      error: trpcError('FORBIDDEN'),
      retry: vi.fn<() => void>(),
    });
    try {
      const REFUSAL_COPY = "You don't have permission to view this balance.";
      await waitFor(() => texts().includes(REFUSAL_COPY));
      expect(texts()).toContain(REFUSAL_COPY);
      expect(texts()).not.toContain('Failed to load balance. Tap to retry.');

      const retryLines = renderer.root.findAll(
        node =>
          node.type === Pressable &&
          node.props.accessibilityLabel === 'Failed to load balance. Tap to retry.'
      );
      expect(retryLines).toHaveLength(0);
      // The refusal is a statement, so no control carries it either.
      const refusalControls = renderer.root.findAll(
        node => node.type === Pressable && node.props.accessibilityLabel === REFUSAL_COPY
      );
      expect(refusalControls).toHaveLength(0);
    } finally {
      unmount();
    }
  });

  it('keeps the member scope caption out of sight while the amount is a skeleton', async () => {
    // A member's cold start answers the role from the list before the member
    // balance lands, and the caption would name a figure that is not on screen.
    // It stays in the tree for the row's height, hidden from eye and reader.
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    const pendingBalance = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(pendingBalance.promise);
    const orgs = [
      {
        organizationId: 'org-a',
        organizationName: 'Acme',
        role: 'member',
        balance: organizationBalance,
      },
    ] as OrgListEntry[];
    listState.payload = orgs;

    const { renderer, texts, unmount } = await mountCard(createTestQueryClient(), orgs);
    try {
      await waitFor(
        () =>
          texts().includes('SKELETON') &&
          texts().includes('Available to spend in this organization')
      );

      const captions = renderer.root.findAll(
        node =>
          Object.is(node.type, 'Text') &&
          node.children.some(
            child =>
              typeof child === 'string' && child === 'Available to spend in this organization'
          )
      );
      // One caption, kept for the row's height, and never painted over the bar.
      expect(captions).toHaveLength(1);
      const caption = renderer.root.find(
        node =>
          Object.is(node.type, 'Text') &&
          node.children.some(
            child =>
              typeof child === 'string' && child === 'Available to spend in this organization'
          )
      );
      expect(hasClasses(caption, ['text-xs', 'opacity-0'])).toBe(true);
      expect(caption.props.accessibilityElementsHidden).toBe(true);
      expect(caption.props.importantForAccessibility).toBe('no');
    } finally {
      unmount();
      pendingBalance.resolve({ balance: 4.2 });
    }
  });

  it('holds the skeleton while the membership list has not named the role', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    // The member read answers `$0.00` for this billing manager, and the list
    // that decides the amount's source has not answered: neither figure paints.
    getContextBalanceQueryFn.mockResolvedValue({ balance: 0 });
    listState.payload = billingManagerOrgs;

    const { texts, unmount } = await mountCard(createTestQueryClient());
    try {
      await waitFor(() => texts().includes('SKELETON'));
      expect(texts()).not.toContain('$0.00');
      expect(texts()).not.toContain('$36.12');
      expect(texts()).not.toContain('Available to spend in this organization');
    } finally {
      unmount();
    }
  });

  it('keeps painting the membership row when the member read fails', async () => {
    // React Query keeps `data` through a failed background refetch, so the
    // screen hands the card a settled list even while its read is in error. The
    // retained rows decide the amount, so the failed member read paints nothing.
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    getContextBalanceQueryFn.mockRejectedValue(new Error('Balance unavailable'));
    listState.payload = billingManagerOrgs;

    const { labels, texts, unmount } = await mountCard(createTestQueryClient(), undefined, {
      status: 'ready',
      orgs: billingManagerOrgs,
    });
    try {
      await waitFor(() => texts().includes('$36.12'));
      expect(texts()).not.toContain("Couldn't load balance");
      expect(labels()).not.toContain('Failed to load balance. Tap to retry.');
    } finally {
      unmount();
    }
  });

  it('never paints the member scope caption for a money role', async () => {
    // The caption waits for the settled role: a money role's amount is the
    // organization's own balance whatever window the card is in.
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    const stalled = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(stalled.promise);
    listState.payload = billingManagerOrgs;

    const { texts, unmount } = await mountCard(createTestQueryClient(), undefined, {
      status: 'ready',
      orgs: billingManagerOrgs,
    });
    try {
      await waitFor(() => texts().includes('$36.12'));
      expect(texts()).not.toContain('Available to spend in this organization');
    } finally {
      unmount();
      stalled.resolve({ balance: 0 });
    }
  });

  it('keeps the organization amount and offers a retry when the identity read fails', async () => {
    // The credit reads run alongside the identity read, but their result is
    // blocked here. The amount still paints from the membership row, and the
    // note slot carries the exit instead of an unreachable skeleton.
    currentUser.userId = undefined;
    currentUser.isError = true;
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    listState.payload = billingManagerOrgs;

    const { renderer, labels, texts, unmount } = await mountCard(
      createTestQueryClient(),
      undefined,
      { status: 'ready', orgs: billingManagerOrgs }
    );
    try {
      await waitFor(() => texts().includes('$36.12'));
      expect(texts()).not.toContain('SKELETON');
      expect(labels()).not.toContain('Failed to load balance. Tap to retry.');
      expect(labels()).toContain('Retry');
      // The retryable branch is one `text-sm` line in the slot's
      // two-caption-line reserve: the failure status is capped to a single
      // line and the action's 28 dp box cancels its own overflow, so the card
      // keeps its height when the exit paints.
      expect(slotHeight(noteSlot(renderer))).toBeCloseTo(CAPTION_LINE_DP * 2, 5);
      const [failureLine] = renderer.root.findAll(
        node => Object.is(node.type, 'Text') && node.props.children === 'Credit expiry unavailable.'
      );
      expect(failureLine?.props.numberOfLines).toBe(1);
      expect(texts()).toContain('Credit expiry unavailable.');

      const retry = renderer.root.find(
        node =>
          node.type === Pressable &&
          node.props.accessibilityRole === 'button' &&
          node.props.accessibilityLabel === 'Retry'
      );
      expect(hasClasses(retry, LINE_ACTION_BOX_CLASS.split(' '))).toBe(true);
      expect(classesOf(retry)).not.toContain(STATE_ACTION_CLASS);

      await act(async () => {
        (retry.props.onPress as () => void)();
        await Promise.resolve();
      });
      expect(refetchUserId).toHaveBeenCalledTimes(1);
      expect(texts()).toContain('$36.12');
    } finally {
      unmount();
    }
  });
});

describe('CreditsCard organization selection gate', () => {
  const orgs = [
    {
      organizationId: 'org-a',
      organizationName: 'Acme',
      role: 'member',
      balance: 1_000_000,
    },
  ] as OrgListEntry[];

  const cases = [
    {
      name: 'reading',
      expected: 'reading',
      arrange: () => {
        storage.read.mockReturnValue(new Promise(() => undefined));
      },
    },
    {
      name: 'awaiting-default',
      expected: 'awaiting-default',
      arrange: () => {
        listState.isFetched = false;
        listState.isFetching = true;
      },
    },
    {
      name: 'restored',
      expected: 'restored',
      arrange: () => {
        savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
        listState.payload = orgs;
        listState.isFetched = true;
        listState.isFetchedAfterMount = false;
        listState.isFetching = true;
      },
    },
  ] as const;

  it.each(cases)(
    'waits for the $name phase before loading balance or credit blocks',
    async ({ expected, arrange }) => {
      currentUser.userId = 'user-1';
      getContextBalanceQueryFn.mockResolvedValue({ balance: 5 });
      personalCreditSummaryQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
      orgExpiringCreditsQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
      arrange();

      const { renderer, unmount } = await mountCard(createTestQueryClient(), orgs);
      try {
        await waitFor(() => {
          const scope = organizationScope.current;
          return scope?.selection.status === expected && !scope.isLoaded;
        });

        expect(getContextBalanceQueryFn).not.toHaveBeenCalled();
        expect(personalCreditSummaryQueryFn).not.toHaveBeenCalled();
        expect(orgExpiringCreditsQueryFn).not.toHaveBeenCalled();
        expect(renders(balanceBlock(renderer), 'SKELETON')).toBe(true);
        expect(renders(noteSlot(renderer), 'SKELETON')).toBe(true);
      } finally {
        unmount();
      }
    }
  );
});

describe('CreditsCard add-credits entry point', () => {
  it.each([
    ['ios', 0],
    ['ios', 10],
    ['android', 0],
    ['android', 10],
  ] as const)(
    'renders the personal in-app CTA as the credits section action on %s at a %i balance',
    async (os, balance) => {
      Platform.OS = os;
      currentUser.userId = 'user-1';
      const queryClient = createTestQueryClient();
      queryClient.setQueryData([...BALANCE_KEY], { balance });

      const { renderer, texts, unmount } = await mountCard(queryClient);
      await waitFor(() => texts().includes(`$${balance.toFixed(2)}`));

      const action = addCreditsAction(renderer);
      expect(action.props.accessibilityRole).toBe('button');
      act(() => {
        (action.props.onPress as () => void)();
      });
      expect(routerPush).toHaveBeenCalledWith('/(app)/credits');

      unmount();
    }
  );

  it('settles the balance read while the app reports offline', async () => {
    // NetInfo can hold the device offline while the backend is reachable. A
    // read that pauses there is pending without fetching, so the slot never
    // leaves its skeleton: the card must ask Query to settle regardless.
    currentUser.userId = 'user-1';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 12.5 });
    onlineManager.setOnline(false);

    const { texts, unmount } = await mountCard();
    await waitFor(() => texts().includes('$12.50'));

    expect(texts()).not.toContain('SKELETON');
    unmount();
    onlineManager.setOnline(true);
  });

  it('settles an unreachable balance read to the connection state while offline', async () => {
    currentUser.userId = 'user-1';
    getConnectionBalanceFailure();
    onlineManager.setOnline(false);

    const { labels, texts, unmount } = await mountCard();
    // A read that never reached the server names the connection, not a
    // server-side failure, and keeps the Retry that a restored network makes
    // useful.
    await waitFor(() => labels().includes('Could not reach the server. Try again.'));

    expect(texts()).toContain('Could not reach the server. Try again.');
    expect(texts()).toContain('Retry');
    expect(texts()).not.toContain('SKELETON');
    expect(texts()).not.toContain('$0.00');
    unmount();
    onlineManager.setOnline(true);
  });

  it('keeps personal Buy credits actionable when the balance request fails', async () => {
    currentUser.userId = 'user-1';
    getConnectionBalanceFailure();

    const { renderer, labels, texts, unmount } = await mountCard();
    await waitFor(() => labels().includes('Could not reach the server. Try again.'));

    expect(addCreditsAction(renderer).props.accessibilityRole).toBe('button');
    expect(texts()).not.toContain('$0.00');
    act(() => {
      (addCreditsAction(renderer).props.onPress as () => void)();
    });
    expect(routerPush).toHaveBeenCalledWith('/(app)/credits');

    unmount();
  });

  it('names a permission refusal without offering Retry', async () => {
    currentUser.userId = 'user-1';
    getContextBalanceQueryFn.mockRejectedValue(trpcError('FORBIDDEN'));

    const { renderer, labels, texts, unmount } = await mountCard();
    const PERMISSION_COPY = "You don't have permission to view this balance.";
    await waitFor(() => labels().includes(PERMISSION_COPY));

    expect(texts()).toContain(PERMISSION_COPY);
    // A refusal cannot be fixed by asking again, so the card offers no action.
    expect(texts()).not.toContain('Retry');
    const retrySurface = renderer.root.findAll(
      node => node.type === Pressable && node.props.accessibilityRole === 'button'
    );
    expect(
      retrySurface.some(node =>
        String(node.props.accessibilityLabel ?? '').includes('Tap to retry')
      )
    ).toBe(false);
    unmount();
  });

  it('describes a terminal balance failure as an explanation with no Retry', async () => {
    currentUser.userId = 'user-1';
    getContextBalanceQueryFn.mockRejectedValue(trpcError('NOT_FOUND'));

    const { labels, texts, unmount } = await mountCard();
    await waitFor(() => labels().includes("Balance couldn't be loaded."));

    expect(texts()).toContain("Balance couldn't be loaded.");
    expect(texts()).not.toContain('Retry');
    unmount();
  });

  it('keeps the retry line for a transient balance failure', async () => {
    currentUser.userId = 'user-1';
    getContextBalanceQueryFn.mockRejectedValue(trpcError('INTERNAL_SERVER_ERROR'));

    const { labels, texts, unmount } = await mountCard();
    await waitFor(() => labels().includes('Failed to load balance. Tap to retry.'));

    expect(texts()).toContain("Couldn't load balance");
    expect(texts()).toContain('Retry');
    unmount();
  });

  it('does not render the retired iOS-only personal disclosure copy', async () => {
    Platform.OS = 'ios';
    currentUser.userId = 'user-1';
    const queryClient = createTestQueryClient();
    queryClient.setQueryData([...BALANCE_KEY], { balance: 0 });

    const { renderer, texts, unmount } = await mountCard(queryClient);
    await waitFor(() => texts().includes('$0.00'));

    expect(texts()).not.toContain(
      'Your credit balance is empty. Credits are managed outside the iOS app for this account.'
    );
    expect(addCreditsAction(renderer).props.accessibilityRole).toBe('button');

    unmount();
  });

  it('puts an organization purchase in the credits header and opens its billing page', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    const queryClient = createTestQueryClient();
    queryClient.setQueryData([...BALANCE_KEY], { balance: 0 });
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'owner', balance: 0 },
    ] as OrgListEntry[];
    // The stored selection must stay in the fetched list, or the provider's
    // lost-membership recovery switches it to Personal before the card reads it.
    listState.payload = orgs;

    const { renderer, unmount } = await mountCard(queryClient, orgs);
    await switchAccountTo('org-a');
    await waitFor(() => findPurchase(renderer) !== undefined);

    const action = addCreditsAction(renderer);
    expect(action.props.accessibilityRole).toBe('button');
    await act(() => {
      (action.props.onPress as () => void)();
    });
    expect(openExternalUrl).toHaveBeenCalledWith(
      'https://example.com/organizations/org-a/payment-details',
      { label: i18n.t('addCredits.billingPage') }
    );
    expect(routerPush).not.toHaveBeenCalled();

    unmount();
  });

  it('paints the organization purchase before the balance read answers', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    // The balance read decides nothing about whether the organization has a
    // purchase entry point, so the action must be part of the card's first
    // paint: mounting it when the read lands moved every section below it
    // (design gate, Profile, 2026-11-06).
    const balance = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(balance.promise);
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'owner', balance: 0 },
    ] as OrgListEntry[];
    listState.payload = orgs;

    const { renderer, unmount } = await mountCard(createTestQueryClient(), orgs);
    await switchAccountTo('org-a');
    await waitFor(() => findPurchase(renderer) !== undefined);

    expect(addCreditsAction(renderer).props.accessibilityRole).toBe('button');

    unmount();
  });

  it('offers no purchase to a non-money-role org member', async () => {
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    const queryClient = createTestQueryClient();
    queryClient.setQueryData([...BALANCE_KEY], { balance: 0 });
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'member' },
    ] as OrgListEntry[];
    // Same seeding as the money-role case: keep the selection recoverable.
    listState.payload = orgs;

    const { renderer, texts, unmount } = await mountCard(queryClient, orgs);
    await switchAccountTo('org-a');
    await waitFor(() => texts().includes('$0.00'));

    // The personal action may render before the stored org resolves; the
    // settled tree must hold no purchase control for a member who cannot
    // manage billing.
    expect(findPurchase(renderer)).toBeUndefined();

    unmount();
  });

  it('shows no dead purchase label where the storefront may not link out', async () => {
    externalPurchase.canLink = false;
    currentUser.userId = 'user-1';
    savedMetadata.set(ORGANIZATION_STORAGE_KEY, 'org-a');
    const queryClient = createTestQueryClient();
    queryClient.setQueryData([...BALANCE_KEY], { balance: 0 });
    const orgs = [
      { organizationId: 'org-a', organizationName: 'Acme', role: 'owner', balance: 0 },
    ] as OrgListEntry[];
    listState.payload = orgs;

    const { renderer, texts, unmount } = await mountCard(queryClient, orgs);
    await switchAccountTo('org-a');
    await waitFor(() => texts().includes('$0.00'));

    // A plain muted label would read as a disabled action with nothing behind
    // it; the organization's own screens carry the top-up on this storefront.
    expect(findPurchase(renderer)).toBeUndefined();
    expect(texts()).not.toContain(i18n.t('addCredits.cta'));

    unmount();
  });
});

describe('CreditsCard balance row', () => {
  /** The card's outer box: the only View the card gives `gap-3` and a layout reader. */
  function cardBox(renderer: ReactTestRenderer) {
    return renderer.root.find(
      node => Object.is(node.type, 'View') && node.props.className === 'gap-3'
    );
  }

  async function mountAtCardWidth(width: number) {
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 12.34 });
    personalCreditSummaryQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
    const mounted = await mountCard();
    const box = cardBox(mounted.renderer);
    await act(() => {
      (box.props.onLayout as (event: { nativeEvent: { layout: { width: number } } }) => void)({
        nativeEvent: { layout: { width } },
      });
    });
    return mounted;
  }

  /**
   * The one-row arm's control slot: the row's last child, beside the value column.
   * The row is reanimated's `Animated.View` (it animates its own layout), which is
   * not a host `View` in the rendered tree, so it is matched by its classes alone.
   */
  function controlSlot(renderer: ReactTestRenderer): ReactTestInstance {
    const rows = renderer.root.findAll(node =>
      hasClasses(node, ['min-w-0', 'flex-1', 'flex-row', 'items-center', 'gap-1'])
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined) {
      throw new Error(`Expected one one-row arm, received ${rows.length}`);
    }
    const slot = row.children.at(-1);
    if (slot === undefined || typeof slot === 'string') {
      throw new Error('The one-row arm has no control slot');
    }
    return slot;
  }

  /** The nearest host View above the note: the column the note shares with the amount. */
  function noteColumn(renderer: ReactTestRenderer): ReactTestInstance {
    const [note] = renderer.root.findAll(
      node => typeof node.type === 'string' && node.props.children === 'No expiring credits.'
    );
    let current = note?.parent ?? null;
    // The note sits in its own fixed two-line slot; the column it shares with
    // the amount is the first `View` above that slot.
    while (
      current !== null &&
      (!Object.is(current.type, 'View') || current.props.testID === 'credits-expiry-slot')
    ) {
      current = current.parent;
    }
    if (current === null) {
      throw new Error('The note has no host column');
    }
    return current;
  }

  it('keeps the note in the amount column on a wide card', async () => {
    const { renderer, unmount } = await mountAtCardWidth(383);

    const column = noteColumn(renderer);
    expect(renders(column, '$12.34')).toBe(true);
    expect(renders(column, i18n.t('addCredits.cta'))).toBe(false);
    expect(renders(balanceBlock(renderer), i18n.t('addCredits.cta'))).toBe(false);
    unmount();
  });

  it('holds the toggle box while the balance loads, so the wide card is the same height after', async () => {
    currentUser.userId = 'user-a';
    const pending = Promise.withResolvers<{ balance: number }>();
    getContextBalanceQueryFn.mockReturnValue(pending.promise);
    personalCreditSummaryQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
    const { renderer, texts, unmount } = await mountCard();
    try {
      const box = cardBox(renderer);
      await act(() => {
        (box.props.onLayout as (event: { nativeEvent: { layout: { width: number } } }) => void)({
          nativeEvent: { layout: { width: 383 } },
        });
      });
      // The one-row arm gives the control the row's height: a placeholder that
      // is not the control's own 48pt box shrinks the card while the read runs
      // and grows it when the amount lands, moving every row below the card.
      const loadingControl = controlSlot(renderer);
      expect(classesOf(loadingControl)).toEqual(
        expect.arrayContaining(ICON_TARGET_BOX_CLASS.split(' '))
      );

      await act(async () => {
        pending.resolve({ balance: 1 });
        await pending.promise;
      });
      await waitFor(() => texts().includes('$1.00'));
      expect(String(controlSlot(renderer).props.className)).toContain(ICON_TARGET_BOX_CLASS);
    } finally {
      unmount();
      pending.resolve({ balance: 1 });
    }
  });

  it('reserves the funded note’s two lines while the credits load', async () => {
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 12.34 });
    const pending = Promise.withResolvers<{
      expiringCreditGroups: { balance_mUsd: number; expiry_date: string | null }[];
    }>();
    personalCreditSummaryQueryFn.mockReturnValue(pending.promise);
    const { renderer, texts, unmount } = await mountCard();
    try {
      // A funded note is a sentence that wraps to two `caption` lines at this
      // card's width (14.1 dp each: the gate device measured the funded
      // sentence at 28.19 dp), while the bar stands in for one. A slot that only
      // held the bar grew the card by a line when funded credits landed and
      // moved every row below it.
      expect(slotHeight(noteSlot(renderer))).toBeCloseTo(28.2, 5);

      await act(async () => {
        pending.resolve({
          expiringCreditGroups: [{ balance_mUsd: 2_000_000, expiry_date: '2099-12-17T12:00:00Z' }],
        });
        await pending.promise;
      });
      await waitFor(() => texts().some(text => text.includes('in credits expires')));
      expect(renders(noteSlot(renderer), 'in credits expires')).toBe(true);
      expect(slotHeight(noteSlot(renderer))).toBeCloseTo(28.2, 5);
    } finally {
      unmount();
      pending.resolve({ expiringCreditGroups: [] });
    }
  });

  it('reserves the wrapped note at a large font scale, not just a scaled two-line box', async () => {
    // Android's largest scale (2.0) is the gate's `font-max` cell: the column
    // keeps its dp width while every glyph widens, so the funded sentence takes
    // about twice as many lines as at scale 1 and the box has to reserve them.
    windowDims.fontScale = 2;
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockResolvedValue({ balance: 12.34 });
    personalCreditSummaryQueryFn.mockResolvedValue({
      expiringCreditGroups: [{ balance_mUsd: 2_000_000, expiry_date: '2099-12-17T12:00:00Z' }],
    });
    const { texts, renderer, unmount } = await mountCard();
    try {
      await waitFor(() => texts().some(text => text.includes('in credits expires')));
      // Four lines at 28.2 dp each, not the two a scale-multiplied box holds.
      expect(slotHeight(noteSlot(renderer))).toBeCloseTo(CAPTION_LINE_DP * 2 * 4, 5);
      expect(slotHeight(noteSlot(renderer))).toBeGreaterThan(CAPTION_LINE_DP * 2 * 2);
    } finally {
      unmount();
    }
  });

  it('keeps the stacked arm on the first frame where the scroller takes landscape insets', async () => {
    // The review's own case: the landscape insets (47/59) at font scale 2. The
    // settled width is 800 - 28 - 47 - 59 = 666 card dp, and 666 / 2 = 333
    // stacks; the window alone (800 - 28 = 772, 386 scaled) would pick the
    // one-row arm and `onLayout` would flip it.
    windowDims.width = 800;
    windowDims.fontScale = 2;
    insets.left = 47;
    insets.right = 59;
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockReturnValue(Promise.withResolvers<{ balance: number }>().promise);
    personalCreditSummaryQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
    const { renderer, unmount } = await mountCard();
    try {
      // No layout event: this is the arm the first frame paints.
      const shell = balanceBlock(renderer);
      expect(classesOf(shell)).not.toContain('flex-row');
    } finally {
      unmount();
    }
  });

  it('keeps the one-row arm on the first frame where the insets leave room for it', async () => {
    // The same window and scale without the cutout: 772 / 2 = 386 scaled dp
    // keeps the note beside the amount, so the first frame must agree.
    windowDims.width = 800;
    windowDims.fontScale = 2;
    insets.left = 0;
    insets.right = 0;
    currentUser.userId = 'user-a';
    getContextBalanceQueryFn.mockReturnValue(Promise.withResolvers<{ balance: number }>().promise);
    personalCreditSummaryQueryFn.mockResolvedValue({ expiringCreditGroups: [] });
    const { renderer, unmount } = await mountCard();
    try {
      expect(classesOf(balanceBlock(renderer))).toContain('flex-row');
    } finally {
      unmount();
    }
  });

  it.each<[string, number]>([
    // The standard matrix's compact cell (360 dp screen) and a 390 dp screen:
    // in the one-row layout the note's column there wrapped the sentence to
    // three lines, so both stack instead.
    ['the compact cell', 332],
    ['a 390 dp screen', 362],
  ])('gives the note its own line under the amount on %s', async (_name, width) => {
    const { renderer, unmount } = await mountAtCardWidth(width);

    // A stacked card keeps the value and its caption together: the amount and
    // its visibility toggle share the value line, and the note takes the
    // column's next line, so the note keeps the card's full width.
    const shell = balanceBlock(renderer);
    expect(classesOf(shell)).not.toContain('flex-row');
    const column = valueColumn(renderer);
    const wrapper = column.parent;
    expect(wrapper?.parent).toBe(shell);
    // The column's wrapper is a row, so its child's `flex-1` is a width
    // share. In a column wrapper it would be a 0 vertical basis, and the
    // 48 dp floor would pin the column: a longer note would paint outside
    // the card instead of growing it.
    if (wrapper === null) {
      throw new Error('The stacked value column has no wrapper');
    }
    expect(classesOf(wrapper)).toContain('flex-row');

    const row = amountRow(renderer);
    expect(row.parent).toBe(column);
    expect(renders(row, 'No expiring credits.')).toBe(false);
    expect(renders(row, i18n.t('addCredits.cta'))).toBe(false);
    // The toggle shares the amount's line, so the note under it keeps the
    // column's full width instead of the width left beside a toggle column.
    const toggle = renderer.root.findByProps({ accessibilityLabel: 'Hide balance' });
    expect(row.findAll(node => node === toggle)).toHaveLength(1);
    expect(wrapper.children.at(-1)).toBe(column);
    expect(renders(column, 'No expiring credits.')).toBe(true);
    expect(renders(column, i18n.t('addCredits.cta'))).toBe(false);
    // The purchase action is the section header's, so the card ends at its
    // value column and paints no empty action row.
    expect(shell.children.at(-1)).toBe(wrapper);
    unmount();
  });
});
