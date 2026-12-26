/* oxlint-disable eslint/max-lines -- loading and error state coverage grows the file past 300 lines */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  FLOOR_BOX_MEASURED_DP,
  INLINE_LINK_BOX_CLASS,
  INLINE_LINK_NEIGHBOUR_RESERVE_CLASS,
  tapTargetReachDp,
  TOUCH_TARGET_DP,
} from '@/lib/a11y/tap-target';
import { CONSENT_DISCLOSURE_MAX_FONT_SCALE, ConsentCard, optionalIsPending } from './consent-card';
import { type ConsentLoadStatus } from './consent-load-status';
import { i18n } from '@/i18n';

const mockedAcceptConsent = vi.hoisted(() => vi.fn());
const mockedReadConsent = vi.hoisted(() => vi.fn());
const mockedSetOptionalConsent = vi.hoisted(() => vi.fn());
const mockedRevokeConsent = vi.hoisted(() => vi.fn());
const mockedSignOut = vi.hoisted(() => vi.fn());
const mockedConfirmRequest = vi.hoisted(() => vi.fn());
const mockedUseCurrentUserId = vi.hoisted(() => vi.fn());
const currentUserId = vi.hoisted(() => ({ value: 'test-user-1' as string | undefined }));
const authState = vi.hoisted(() => ({
  token: 'fake-token' as string | undefined,
  hasSession: true,
}));
const safeAreaInsets = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));

vi.mock('@/lib/consent', () => ({
  acceptConsent: mockedAcceptConsent,
  readConsent: mockedReadConsent,
  setOptionalConsent: mockedSetOptionalConsent,
  revokeConsent: mockedRevokeConsent,
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    signOut: mockedSignOut,
    token: authState.token,
    hasSession: authState.hasSession,
  }),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: (options?: { enabled?: boolean }) => {
    mockedUseCurrentUserId(options);
    return {
      userId: currentUserId.value,
      email: 'user@example.com',
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    };
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => safeAreaInsets,
}));
const mockedReplace = vi.hoisted(() => vi.fn());
const mockedPush = vi.hoisted(() => vi.fn());
const mockedBack = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: mockedPush, back: mockedBack }),
}));
// The accept hand-off goes through the push-then-retire hook that keeps Android
// Fabric alive; its own mechanics have their own suite, so here it
// stands in for the navigation call and the assertion stays about the route.
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: mockedReplace }),
}));
vi.mock('@/components/ui/icons', () => ({
  ChevronRight: 'ChevronRight',
  LineChart: 'LineChart',
  MessageSquare: 'MessageSquare',
  Shield: 'Shield',
  Smartphone: 'Smartphone',
  Sparkles: 'Sparkles',
  User: 'User',
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'ChevronRight' }));
vi.mock('@/components/tab-screen', () => ({ useTabBarBottomPadding: () => 0 }));
vi.mock('react-native-keyboard-controller', () => ({
  useKeyboardState: (select: (state: { height: number }) => unknown) => select({ height: 0 }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/dialog', () => ({
  // The real confirm presents a native sheet, which the string-typed test
  // tree cannot host. The mock records the request instead: tests assert the
  // card asked for the confirm and run `onConfirm` themselves, so the
  // behaviour after the decision stays covered while the sheet itself is not
  // (it is a native surface).
  useConfirmDialog: () => {
    const request = { current: null as { onConfirm: () => void } | null };
    return {
      confirm: (next: { onConfirm: () => void }) => {
        mockedConfirmRequest(next);
        request.current = next;
      },
      dialog: 'ConfirmDialog',
    };
  },
}));
vi.mock('@/lib/config', () => ({
  WEB_BASE_URL: 'https://kilo.ai',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#fff',
    foreground: '#000',
    primary: '#4F5A10',
    secondary: '#F0EEE6',
    mutedForeground: '#6F6A61',
    card: '#FFFFFF',
    border: 'rgba(20, 15, 10, 0.09)',
  }),
}));
vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Switch: 'Switch',
  View: 'View',
}));

type R = TestRenderer.ReactTestRenderer;
type I = TestRenderer.ReactTestInstance;

function mountCard(mode: 'onboarding' | 'review' = 'onboarding'): R {
  const ref: { current: R | undefined } = { current: undefined };
  TestRenderer.act(() => {
    ref.current = TestRenderer.create(createElement(ConsentCard, { mode }));
  });
  const r = ref.current;
  if (!r) {
    throw new Error('renderer was not created');
  }
  return r;
}

function singleSwitch(root: I): I {
  const nodes = root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Switch');
  if (nodes.length !== 1) {
    throw new Error(`expected 1 Switch, got ${nodes.length}`);
  }
  const n = nodes[0];
  if (!n) {
    throw new Error('switch not found');
  }
  return n;
}

function countByType(root: I, type: string): number {
  return root.findAll(n => typeof n.type === 'string' && (n.type as string) === type).length;
}

function findButton(root: I, label: string): I {
  const nodes = root.findAll(
    n =>
      typeof n.type === 'string' &&
      ((n.type as string) === 'Button' || (n.type as string) === 'Pressable') &&
      (n.props.accessibilityLabel as string | undefined) === label
  );
  const btn = nodes[0];
  if (!btn) {
    throw new Error(`button "${label}" not found`);
  }
  return btn;
}

function texts(root: I): string[] {
  return root
    .findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Text' &&
        typeof n.props.children === 'string'
    )
    .map(n => n.props.children as string);
}

/**
 * The titles the shared row primitives render. Their rows are host elements in
 * this suite, so a title lives in the row's props rather than in a Text child.
 */
function rowTitles(root: I): string[] {
  return root
    .findAll(
      n =>
        typeof n.type === 'string' &&
        ((n.type as string) === 'ConfigureRow' || (n.type as string) === 'PreferenceRow') &&
        typeof n.props.title === 'string'
    )
    .map(n => n.props.title as string);
}

function disclosureTexts(root: I): I[] {
  return root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Text' &&
      n.props.children === 'Kilo privacy policy'
  );
}

function requireDisclosure(root: I): I {
  const nodes = disclosureTexts(root);
  if (nodes.length !== 1) {
    throw new Error(`expected 1 privacy disclosure, got ${nodes.length}`);
  }
  const n = nodes[0];
  if (!n) {
    throw new Error('privacy disclosure not found');
  }
  return n;
}

function findDetailsRow(root: I): I {
  const label = i18n.t('consent.seeFullDetails');
  const rows = root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Pressable' &&
      (n.props.accessibilityLabel as string) === label
  );
  if (rows.length !== 1) {
    throw new Error(`expected 1 details row, got ${rows.length}`);
  }
  const row = rows[0];
  if (!row) {
    throw new Error('details row not found');
  }
  return row;
}

function requireParent(node: I): I {
  const parent = node.parent;
  if (!parent) {
    throw new Error('node has no parent');
  }
  return parent;
}

function hasAncestorOfType(node: I, type: string): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === type) {
      return true;
    }
  }
  return false;
}

async function flush() {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 10);
  });
}

describe('ConsentCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUserId.value = 'test-user-1';
    authState.token = 'fake-token';
    authState.hasSession = true;
    safeAreaInsets.top = 0;
    safeAreaInsets.bottom = 0;
    safeAreaInsets.left = 0;
    safeAreaInsets.right = 0;
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: false });
    mockedAcceptConsent.mockResolvedValue(undefined);
    mockedSetOptionalConsent.mockResolvedValue(undefined);
    mockedRevokeConsent.mockResolvedValue(undefined);
    mockedSignOut.mockResolvedValue(undefined);
  });

  it('scopes the account read with the canonical session flag', () => {
    authState.hasSession = false;
    const renderer = mountCard('onboarding');
    expect(mockedUseCurrentUserId).toHaveBeenCalledWith({ enabled: false });
    act(() => {
      renderer.unmount();
    });
  });

  it('renders required rows grouped under "Required to use Kilo"', () => {
    const renderer = mountCard('onboarding');
    const t = [...texts(renderer.root), ...rowTitles(renderer.root)];
    expect(t).toContain('Required to use Kilo');
    expect(t).toContain('Before we get started');
    expect(t).toContain('Optional — on unless you turn it off');
    expect(t).not.toContain('Data sharing preferences');
    expect(t).not.toContain('Optional');
    expect(t).toContain('Help improve Kilo');
    expect(t).toContain('Accept and continue');
    expect(t).toContain('Decline');

    // The feature-rollout disclosure belongs to the required group, so it is
    // visible before the user has to open the full details.
    const rows = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'ConfigureRow'
    );
    const featureRow = rows.find(node => (node.props.title as string) === 'Feature rollout');
    expect(featureRow).toBeDefined();
    expect(featureRow?.props.subtitle as string).toContain('PostHog');
  });

  it('names the brand with the header mark instead of repeating it as text', () => {
    const renderer = mountCard('onboarding');
    expect(texts(renderer.root)).not.toContain(i18n.t('consent.kilo'));
    const marks = renderer.root.findAll(
      node =>
        typeof node.type === 'string' && node.props.accessibilityLabel === i18n.t('consent.kilo')
    );
    expect(marks).toHaveLength(1);
    expect(marks[0]?.props.accessibilityRole).toBe('image');
  });

  it('renders review wording in the screen header and revoke alone', () => {
    const renderer = mountCard('review');
    const header = renderer.root.find(node => String(node.type) === 'ScreenHeader');
    expect(header.props.title).toBe(i18n.t('consent.summaryTitle'));
    const t = texts(renderer.root);
    // The title lives in the header, so the body does not repeat it as a large
    // title beside it.
    expect(t).not.toContain(i18n.t('consent.summaryTitle'));
    // The optional section header is the headword alone: the toggle card's own
    // description already says the choice can be changed in Settings.
    expect(t).toContain('Optional');
    expect(t).not.toContain('Optional — you can change this any time in Settings');
    expect(t).not.toContain('Before we get started');
    expect(t).not.toContain('Optional — on unless you turn it off');

    // The header carries the way back, so the footer offers the destructive
    // action alone, outlined.
    const back = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Button' &&
        (n.props.accessibilityLabel as string) === 'Back'
    );
    expect(back).toHaveLength(0);
    const revoke = findButton(renderer.root, 'Revoke consent');
    expect(revoke.props.variant).toBe('outline-destructive');
  });

  it('defaults the optional switch to on', async () => {
    const renderer = mountCard('onboarding');
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('starts the switch from the choice an older consent record carries', async () => {
    mockedReadConsent.mockResolvedValue({
      mandatory: false,
      optional: false,
      previousOptional: false,
    });
    const renderer = mountCard('onboarding');
    await act(flush);

    expect(singleSwitch(renderer.root).props.value).toBe(false);

    const btn = findButton(renderer.root, 'Accept and continue');
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });
    // Accepting the updated disclosure keeps the choice the user already made.
    expect(mockedAcceptConsent).toHaveBeenCalledWith('test-user-1', false);
  });

  it('keeps an on choice carried from an older consent record', async () => {
    mockedReadConsent.mockResolvedValue({
      mandatory: false,
      optional: false,
      previousOptional: true,
    });
    const renderer = mountCard('onboarding');
    await act(flush);

    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('keeps an onboarding toggle made before the account id resolves', async () => {
    currentUserId.value = undefined;
    const load = Promise.withResolvers<{
      mandatory: boolean;
      optional: boolean;
      previousOptional?: boolean;
    }>();
    mockedReadConsent.mockReturnValue(load.promise);

    const renderer = mountCard('onboarding');
    await act(flush);

    // No account id yet, so nothing has been read: the switch stays operable and
    // its position is the user's own answer.
    expect(countByType(renderer.root, 'Skeleton')).toBe(0);
    const sw = singleSwitch(renderer.root);
    expect(sw.props.value).toBe(true);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(false);
    });

    // The account id resolves, and then the stored record arrives carrying the
    // opposite choice.
    currentUserId.value = 'test-user-1';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'onboarding' }));
      await Promise.resolve();
    });
    await act(async () => {
      load.resolve({ mandatory: false, optional: false, previousOptional: true });
      await Promise.resolve();
    });
    await act(flush);

    // The user's toggle survives the late read.
    expect(singleSwitch(renderer.root).props.value).toBe(false);
  });

  it('keeps the privacy line clear of the pinned actions', () => {
    // Finding 2 (the sentence cut in half at the footer boundary) is fixed at
    // the base revision by pinning the disclosure into the footer above the
    // actions, so the footer edge can no longer cut it and the actions cannot
    // overlay it. The earlier assertion that the sentence was the tail of the
    // scrolling body no longer holds: the sentence has left the scroller.
    const renderer = mountCard('onboarding');
    const scroller = renderer.root.findByType('ScrollView' as never);

    const privacyPrefix = i18n.t('consent.privacyPolicyPrefix');
    const privacyLine = renderer.root.findAll(node => {
      const text = node.children
        .filter((child): child is string => typeof child === 'string')
        .join('');
      return (node.type as string) === 'Text' && text.length > 0 && text.includes(privacyPrefix);
    });
    expect(privacyLine).toHaveLength(1);
    const line = privacyLine[0];
    if (!line) {
      throw new Error('privacy line not found');
    }
    expect(hasAncestorOfType(line, 'ScrollView')).toBe(false);

    // The pinned actions are outside the scroller, so they never cover it.
    const primary = findButton(renderer.root, 'Accept and continue');
    expect(scroller.findAll(node => node === primary)).toHaveLength(0);
  });

  it('accepts with optional on when the switch is untouched', async () => {
    const renderer = mountCard('onboarding');
    await act(flush);
    const btn = findButton(renderer.root, 'Accept and continue');
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });
    expect(mockedAcceptConsent).toHaveBeenCalledWith('test-user-1', true);
    // The hand-off still lands on the tabs, now through the push-then-retire hook.
    expect(mockedReplace).toHaveBeenCalledWith('/(app)/(tabs)');
  });

  it('calls acceptConsent with optional value on primary action', async () => {
    const renderer = mountCard('onboarding');
    await act(flush);
    const sw = singleSwitch(renderer.root);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(false);
    });
    const btn = findButton(renderer.root, 'Accept and continue');
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });
    expect(mockedAcceptConsent).toHaveBeenCalledWith('test-user-1', false);
  });

  it('shows error when acceptConsent fails and does not navigate', async () => {
    mockedAcceptConsent.mockRejectedValue(new Error('write failed'));
    const renderer = mountCard('onboarding');
    await act(flush);
    const btn = findButton(renderer.root, 'Accept and continue');
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });
    await act(flush);
    expect(texts(renderer.root)).toContain('Could not save your consent. Please try again.');
    expect(mockedReplace).not.toHaveBeenCalled();
  });

  it('renders the consent card in onboarding mode without crashing', () => {
    const renderer = mountCard('onboarding');
    expect(renderer).toBeTruthy();
  });

  it('loads stored optional value in review mode', async () => {
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: true });
    const renderer = mountCard('review');
    await act(flush);
    expect(mockedReadConsent).toHaveBeenCalledWith('test-user-1');
    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('shows a same-size placeholder, not a default-off switch, while the stored value loads', async () => {
    let resolveLoad: ((v: { mandatory: boolean; optional: boolean }) => void) | undefined =
      undefined;
    mockedReadConsent.mockReturnValue(
      new Promise(resolve => {
        resolveLoad = resolve;
      })
    );
    const renderer = mountCard('review');
    await act(async () => {
      await Promise.resolve();
    });
    // The pre-load state must not claim "off": an e3 revoke check mistook the
    // pre-load off for a completed revoke (b911 vr5, e3-toggled-off.png).
    expect(countByType(renderer.root, 'Switch')).toBe(0);
    const placeholderRows = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'ConfigureRow' &&
        n.props.title === 'Help improve Kilo'
    );
    expect(placeholderRows).toHaveLength(1);
    const placeholderRow = placeholderRows[0];
    if (!placeholderRow) {
      throw new Error('missing placeholder row');
    }
    // The trailing slot holds the loading bar until the consent record lands.
    const trailing: unknown =
      'trailing' in placeholderRow.props ? placeholderRow.props.trailing : undefined;
    expect(
      typeof trailing === 'object' && trailing !== null && 'type' in trailing
        ? trailing.type
        : undefined
    ).toBe('Skeleton');

    await act(() => {
      resolveLoad?.({ mandatory: true, optional: true });
    });
    await act(flush);
    expect(countByType(renderer.root, 'Switch')).toBe(1);
    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('gives the placeholder and the settled row one uncapped disclosure', async () => {
    // The two branches paint the same copy, so the row cannot change height
    // when the stored answer lands. No line count bounds that copy: a count
    // that fits English clips the longer catalogs mid-sentence.
    const deferred = Promise.withResolvers<{ mandatory: boolean; optional: boolean }>();
    mockedReadConsent.mockReturnValue(deferred.promise);
    const renderer = mountCard('review');
    await act(async () => {
      await Promise.resolve();
    });
    const placeholder = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'ConfigureRow' &&
        n.props.title === 'Help improve Kilo'
    );
    expect(placeholder).toHaveLength(1);
    expect(placeholder[0]?.props.subtitleNumberOfLines).toBe('all');

    await act(() => {
      deferred.resolve({ mandatory: true, optional: true });
    });
    await act(flush);
    // The settled row paints the same copy with no cap, so the two branches
    // reserve the same height in every language.
    const settled = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Text' &&
        n.props.children === i18n.t('consent.helpImproveDescription')
    );
    expect(settled.length).toBeGreaterThan(0);
    for (const node of settled) {
      expect(node.props.numberOfLines).toBeUndefined();
    }
  });

  it('derives the pending phase from the account and the load phase together', () => {
    // `optionalIsPending` gates the switch placeholder: the b911 vr5 pre-load
    // state read as a completed revoke, so any render that has an account but
    // no stored answer must hold the placeholder. The cases cover every
    // (account, phase) pair the card can commit, including the idle render
    // between the account arriving and the load effect committing `loading`
    // — a render `mountCard` cannot observe, because it flushes effects
    // inside `act`.
    const phases: ConsentLoadStatus[] = [
      { status: 'idle' },
      { status: 'loading' },
      { status: 'ready' },
      { status: 'failed', message: 'consent.couldNotLoadConsentSettings' },
    ];
    for (const hasAccount of [false, true]) {
      for (const load of phases) {
        const pending = optionalIsPending(hasAccount, load);
        if (!hasAccount) {
          // Nothing to load: the switch renders as before.
          expect(pending).toBe(false);
        } else {
          // An account without a stored answer is un-loaded, whatever the
          // phase label: only `ready` and `failed` have observed the record.
          expect(pending).toBe(load.status === 'loading' || load.status === 'idle');
        }
      }
    }
  });

  it('shows the switch with an error when the stored value fails to load', async () => {
    mockedReadConsent.mockRejectedValue(new Error('keychain read failed'));
    const renderer = mountCard('review');
    await act(flush);
    expect(texts(renderer.root)).toContain(
      'Could not load your consent settings. Please try again.'
    );
    // The placeholder is gone: the error names the unreliability, so the
    // control is at least operable (a failed toggle reverts with its error).
    expect(singleSwitch(renderer.root)).toBeTruthy();
  });

  it('replaces the load error with the latest failure on the failed card', async () => {
    // On a failed stored read the Retry is not the only line in the slot: a
    // later action writes its own failure (Decline's failed sign-out here),
    // and the hardcoded load copy would hide it while the card still claims
    // the failure it no longer has.
    mockedReadConsent.mockRejectedValue(new Error('keychain read failed'));
    mockedSignOut.mockRejectedValue(new Error('sign-out failed'));
    const renderer = mountCard('onboarding');
    await act(flush);
    expect(texts(renderer.root)).toContain(
      'Could not load your consent settings. Please try again.'
    );
    const decline = findButton(renderer.root, i18n.t('consent.decline'));
    await act(async () => {
      await Promise.resolve();
      (decline.props.onPress as () => void)();
    });
    await act(flush);
    // The card asked for the destructive confirm (a native sheet on device,
    // recorded by the mock here): the latest request's handler runs.
    expect(mockedConfirmRequest).toHaveBeenCalledTimes(1);
    const request = mockedConfirmRequest.mock.calls[0]?.[0] as
      | { onConfirm: () => void }
      | undefined;
    await act(async () => {
      await Promise.resolve();
      request?.onConfirm();
    });
    await act(flush);
    // The action failure now owns the copy: the load failure lives in the
    // load union, and the newest failure wins the visible line.
    expect(texts(renderer.root)).toContain('Could not sign out. Please try again.');
    expect(texts(renderer.root)).not.toContain(
      'Could not load your consent settings. Please try again.'
    );
    // Retry re-runs the stored read that blocks the primary, so it stays
    // rendered for the whole failed phase, beside whichever failure the line
    // shows.
    const retryAfterLaterFailure = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Pressable' &&
        (n.props.accessibilityLabel as string | undefined) === i18n.t('common.retry')
    );
    expect(retryAfterLaterFailure).toHaveLength(1);
    mockedSignOut.mockResolvedValue(undefined);
  });

  it('names the wait in the reserved status line while the stored read is in flight', async () => {
    let resolveLoad: ((v: { mandatory: boolean; optional: boolean }) => void) | undefined =
      undefined;
    mockedReadConsent.mockReturnValue(
      new Promise(resolve => {
        resolveLoad = resolve;
      })
    );
    const renderer = mountCard('onboarding');
    await act(async () => {
      await Promise.resolve();
    });
    expect(texts(renderer.root)).toContain(i18n.t('consent.loadingConsentSettings'));
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);

    await act(() => {
      resolveLoad?.({ mandatory: false, optional: false });
    });
    await act(flush);
    expect(texts(renderer.root)).not.toContain(i18n.t('consent.loadingConsentSettings'));
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBeFalsy();
  });

  it('keeps the no-account primary operable and reports the account error on tap', async () => {
    currentUserId.value = undefined;
    const renderer = mountCard('onboarding');
    await act(flush);
    expect(mockedReadConsent).not.toHaveBeenCalled();
    const btn = findButton(renderer.root, 'Accept and continue');
    expect(btn.props.disabled).toBeFalsy();
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });
    await act(flush);
    expect(texts(renderer.root)).toContain('Could not load your account. Please try again.');
    expect(mockedAcceptConsent).not.toHaveBeenCalled();
  });

  it('offers Retry on the load failure and re-runs the read when pressed', async () => {
    // The failed card renders the load error beside its Retry affordance.
    // Pressing Retry re-runs the read for the same account and clears the
    // failure once it answers.
    mockedReadConsent.mockRejectedValueOnce(new Error('keychain read failed'));
    const second = Promise.withResolvers<{ mandatory: boolean; optional: boolean }>();
    const renderer = mountCard('onboarding');
    await act(flush);
    expect(texts(renderer.root)).toContain(
      'Could not load your consent settings. Please try again.'
    );
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);

    mockedReadConsent.mockReturnValueOnce(second.promise);
    await act(async () => {
      await Promise.resolve();
      (findButton(renderer.root, i18n.t('common.retry')).props.onPress as () => void)();
    });
    expect(mockedReadConsent).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve({ mandatory: false, optional: false });
      await Promise.resolve();
    });
    await act(flush);
    expect(texts(renderer.root)).not.toContain(
      'Could not load your consent settings. Please try again.'
    );
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBeFalsy();
  });

  it('holds the pending status while a stalled read keeps the card waiting', async () => {
    // The pre-bound state the finding reported: the read has not settled, so
    // the card names the wait and keeps the primary disabled until the bound
    // or the read settles it (the bound itself is the timeout test below).
    const first = Promise.withResolvers<{ mandatory: boolean; optional: boolean }>();
    mockedReadConsent.mockReturnValueOnce(first.promise);
    const renderer = mountCard('onboarding');
    await act(async () => {
      await Promise.resolve();
    });
    expect(texts(renderer.root)).toContain(i18n.t('consent.loadingConsentSettings'));
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);
    // The read owns the wait: a Retry affordance is not offered while the
    // attempt is still in flight.
    const retryNodes = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Pressable' &&
        (n.props.accessibilityLabel as string | undefined) === i18n.t('common.retry')
    );
    expect(retryNodes).toHaveLength(0);
  });

  it('settles a stalled stored read as the load error at the timeout bound', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = Promise.withResolvers<{ mandatory: boolean; optional: boolean }>();
    mockedReadConsent.mockReturnValueOnce(first.promise);
    const renderer = mountCard('onboarding');
    await act(async () => {
      await Promise.resolve();
    });
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);

    // The read stalls past the bound: the card settles as failed, names the
    // failure and offers Retry instead of holding a silent disabled button.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(texts(renderer.root)).toContain(
      'Could not load your consent settings. Please try again.'
    );
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);
    expect(findButton(renderer.root, i18n.t('common.retry'))).toBeTruthy();

    // A late resolve from the abandoned attempt must not publish over the
    // failed state: the read only answers for the attempt that still owns the
    // load, so the card keeps its failure and Retry. Real timers come back
    // first: `flush` uses a setTimeout, which fake timers would never fire.
    vi.useRealTimers();
    await act(async () => {
      first.resolve({ mandatory: true, optional: false });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(flush);
    expect(texts(renderer.root)).toContain(
      'Could not load your consent settings. Please try again.'
    );
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);
  });

  it('does not accept while the stored read is unresolved', async () => {
    let resolveLoad: ((v: { mandatory: boolean; optional: boolean }) => void) | undefined =
      undefined;
    mockedReadConsent.mockReturnValue(
      new Promise(resolve => {
        resolveLoad = resolve;
      })
    );
    const renderer = mountCard('onboarding');
    await act(async () => {
      await Promise.resolve();
    });
    // Defense in depth beside the disabled state: a primary press that slips
    // past the disabled flag must not write the default over a stored decline
    // the read has not answered.
    await act(async () => {
      await Promise.resolve();
      (findButton(renderer.root, 'Accept and continue').props.onPress as () => void)();
    });
    await act(flush);
    expect(mockedAcceptConsent).not.toHaveBeenCalled();
    expect(mockedReplace).not.toHaveBeenCalled();

    await act(async () => {
      resolveLoad?.({ mandatory: false, optional: false });
      await Promise.resolve();
    });
    await act(flush);
    const btn = findButton(renderer.root, 'Accept and continue');
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });
    expect(mockedAcceptConsent).toHaveBeenCalledWith('test-user-1', true);
  });

  it('writes optional choice immediately without sign-out on toggle', async () => {
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: false });
    const renderer = mountCard('review');
    await act(flush);
    const sw = singleSwitch(renderer.root);
    expect(sw.props.value).toBe(false);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    await act(flush);
    expect(mockedSetOptionalConsent).toHaveBeenCalledWith('test-user-1', true);
    expect(mockedSignOut).not.toHaveBeenCalled();
  });

  it('reverts switch and shows error when setOptionalConsent fails', async () => {
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: false });
    mockedSetOptionalConsent.mockRejectedValue(new Error('write failed'));
    const renderer = mountCard('review');
    await act(flush);
    const sw = singleSwitch(renderer.root);
    expect(sw.props.value).toBe(false);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    await act(flush);
    expect(mockedSetOptionalConsent).toHaveBeenCalledWith('test-user-1', true);
    expect(texts(renderer.root)).toContain('Could not save your choice. Please try again.');
    expect(singleSwitch(renderer.root).props.value).toBe(false);
  });

  it('reads the stored choice in onboarding so an older record can carry it', async () => {
    const renderer = mountCard('onboarding');
    await act(flush);

    expect(mockedReadConsent).toHaveBeenCalledWith('test-user-1');
    // No older record: onboarding keeps its on-by-default.
    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('clears error when optional toggle succeeds after a prior failure', async () => {
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: false });
    mockedSetOptionalConsent.mockRejectedValueOnce(new Error('write failed'));
    const renderer = mountCard('review');
    await act(flush);
    const sw = singleSwitch(renderer.root);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    await act(flush);
    expect(texts(renderer.root)).toContain('Could not save your choice. Please try again.');

    mockedSetOptionalConsent.mockResolvedValueOnce(undefined);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    await act(flush);
    expect(mockedSetOptionalConsent).toHaveBeenCalledTimes(2);
    expect(texts(renderer.root)).not.toContain('Could not save your choice. Please try again.');
  });

  it('allows stored load after review toggle reverts without userId', async () => {
    currentUserId.value = undefined;
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: true });
    const renderer = mountCard('review');

    // Toggle should revert — no userId available.
    const sw = singleSwitch(renderer.root);
    expect(sw.props.value).toBe(false);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    await act(flush);
    // Switch reverted.
    expect(singleSwitch(renderer.root).props.value).toBe(false);
    expect(texts(renderer.root)).toContain('Could not load your account. Please try again.');

    // Later: userId arrives — stored value must load.
    currentUserId.value = 'test-user-1';
    await act(() => {
      renderer.update(createElement(ConsentCard, { mode: 'review' }));
    });
    await act(flush);
    expect(mockedReadConsent).toHaveBeenCalledWith('test-user-1');
    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('drops the previous account state, blocks the primary and reads the new account', async () => {
    mockedReadConsent.mockResolvedValueOnce({
      mandatory: false,
      optional: false,
      previousOptional: false,
    });
    const renderer = mountCard('onboarding');
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(false);

    const sw = singleSwitch(renderer.root);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    expect(singleSwitch(renderer.root).props.value).toBe(true);

    const nextAccount = Promise.withResolvers<{
      mandatory: boolean;
      optional: boolean;
      previousOptional?: boolean;
    }>();
    mockedReadConsent.mockReturnValueOnce(nextAccount.promise);
    currentUserId.value = 'test-user-2';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'onboarding' }));
      await Promise.resolve();
    });

    expect(mockedReadConsent).toHaveBeenCalledTimes(2);
    expect(mockedReadConsent).toHaveBeenLastCalledWith('test-user-2');
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);
    expect(countByType(renderer.root, 'Switch')).toBe(0);

    await act(async () => {
      nextAccount.resolve({ mandatory: false, optional: false, previousOptional: false });
      await Promise.resolve();
    });
    await act(flush);

    expect(singleSwitch(renderer.root).props.value).toBe(false);
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBeFalsy();
  });

  it('drops the previous mode state and reads the new mode when mode changes', async () => {
    mockedReadConsent.mockResolvedValueOnce({ mandatory: true, optional: false });
    const renderer = mountCard('review');
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(false);

    const nextMode = Promise.withResolvers<{
      mandatory: boolean;
      optional: boolean;
      previousOptional?: boolean;
    }>();
    mockedReadConsent.mockReturnValueOnce(nextMode.promise);
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'onboarding' }));
      await Promise.resolve();
    });

    expect(mockedReadConsent).toHaveBeenCalledTimes(2);
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBe(true);
    expect(countByType(renderer.root, 'Switch')).toBe(0);

    await act(async () => {
      nextMode.resolve({ mandatory: false, optional: false, previousOptional: true });
      await Promise.resolve();
    });
    await act(flush);

    expect(singleSwitch(renderer.root).props.value).toBe(true);
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBeFalsy();
  });

  it('starts a changed mode from its own default when the new read fails', async () => {
    mockedReadConsent.mockResolvedValueOnce({ mandatory: true, optional: false });
    const renderer = mountCard('review');
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(false);

    mockedReadConsent.mockRejectedValueOnce(new Error('keychain read failed'));
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'onboarding' }));
      await Promise.resolve();
    });
    await act(flush);

    expect(mockedReadConsent).toHaveBeenCalledTimes(2);
    expect(texts(renderer.root)).toContain(
      'Could not load your consent settings. Please try again.'
    );
    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('ignores a late stored read from the replaced account', async () => {
    const first = Promise.withResolvers<{
      mandatory: boolean;
      optional: boolean;
      previousOptional?: boolean;
    }>();
    mockedReadConsent.mockReturnValueOnce(first.promise);
    const renderer = mountCard('onboarding');
    await act(async () => {
      await Promise.resolve();
    });

    mockedReadConsent.mockResolvedValueOnce({
      mandatory: false,
      optional: false,
      previousOptional: false,
    });
    currentUserId.value = 'test-user-2';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'onboarding' }));
      await Promise.resolve();
    });
    await act(flush);
    expect(mockedReadConsent).toHaveBeenLastCalledWith('test-user-2');
    expect(singleSwitch(renderer.root).props.value).toBe(false);

    await act(async () => {
      first.resolve({ mandatory: false, optional: false, previousOptional: true });
      await Promise.resolve();
    });
    await act(flush);

    expect(singleSwitch(renderer.root).props.value).toBe(false);
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBeFalsy();
  });

  it('ignores an optional-save failure from the replaced account', async () => {
    mockedReadConsent.mockResolvedValueOnce({ mandatory: true, optional: false });
    const renderer = mountCard('review');
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(false);

    const save = Promise.withResolvers<undefined>();
    mockedSetOptionalConsent.mockReturnValueOnce(save.promise);
    const sw = singleSwitch(renderer.root);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    expect(mockedSetOptionalConsent).toHaveBeenCalledWith('test-user-1', true);
    expect(singleSwitch(renderer.root).props.value).toBe(true);

    mockedReadConsent.mockResolvedValueOnce({ mandatory: true, optional: true });
    currentUserId.value = 'test-user-2';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'review' }));
      await Promise.resolve();
    });
    await act(flush);
    expect(mockedReadConsent).toHaveBeenLastCalledWith('test-user-2');
    expect(singleSwitch(renderer.root).props.value).toBe(true);

    await act(async () => {
      save.reject(new Error('write failed'));
      await Promise.resolve();
    });
    await act(flush);

    expect(singleSwitch(renderer.root).props.value).toBe(true);
    expect(texts(renderer.root)).not.toContain('Could not save your choice. Please try again.');
  });

  it('ignores an accept failure that settles after an account round trip', async () => {
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: false });
    const accept = Promise.withResolvers<undefined>();
    mockedAcceptConsent.mockReturnValueOnce(accept.promise);
    const renderer = mountCard('onboarding');
    await act(flush);
    const btn = findButton(renderer.root, 'Accept and continue');
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });
    expect(findButton(renderer.root, 'Accept and continue').props.loading).toBe(true);

    currentUserId.value = 'test-user-2';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'onboarding' }));
      await Promise.resolve();
    });
    await act(flush);

    currentUserId.value = 'test-user-1';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'onboarding' }));
      await Promise.resolve();
    });
    await act(flush);

    await act(async () => {
      accept.reject(new Error('write failed'));
      await Promise.resolve();
    });
    await act(flush);

    expect(texts(renderer.root)).not.toContain('Could not save your consent. Please try again.');
    expect(findButton(renderer.root, 'Accept and continue').props.loading).toBeFalsy();
    expect(findButton(renderer.root, 'Accept and continue').props.disabled).toBeFalsy();
    expect(mockedReplace).not.toHaveBeenCalled();
  });

  it('ignores a revoke failure that settles after an account round trip', async () => {
    mockedReadConsent.mockResolvedValue({ mandatory: true, optional: false });
    const revoke = Promise.withResolvers<undefined>();
    mockedRevokeConsent.mockReturnValueOnce(revoke.promise);
    const renderer = mountCard('review');
    await act(flush);
    await act(async () => {
      await Promise.resolve();
      (findButton(renderer.root, 'Revoke consent').props.onPress as () => void)();
    });
    const request = mockedConfirmRequest.mock.calls[0]?.[0] as
      | { onConfirm: () => void }
      | undefined;
    await act(async () => {
      await Promise.resolve();
      request?.onConfirm();
    });
    expect(mockedRevokeConsent).toHaveBeenCalledWith('test-user-1');
    expect(findButton(renderer.root, 'Revoke consent').props.loading).toBe(true);

    currentUserId.value = 'test-user-2';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'review' }));
      await Promise.resolve();
    });
    await act(flush);

    currentUserId.value = 'test-user-1';
    await act(async () => {
      renderer.update(createElement(ConsentCard, { mode: 'review' }));
      await Promise.resolve();
    });
    await act(flush);

    await act(async () => {
      revoke.reject(new Error('revoke failed'));
      await Promise.resolve();
    });
    await act(flush);

    expect(texts(renderer.root)).not.toContain('Could not revoke consent. Please try again.');
    expect(findButton(renderer.root, 'Revoke consent').props.loading).toBeFalsy();
  });

  it('lets a retried stored read correct the switch after its save fails', async () => {
    mockedReadConsent.mockRejectedValueOnce(new Error('keychain read failed'));
    const renderer = mountCard('review');
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(false);

    mockedSetOptionalConsent.mockRejectedValueOnce(new Error('write failed'));
    const sw = singleSwitch(renderer.root);
    await act(async () => {
      await Promise.resolve();
      (sw.props.onValueChange as (v: boolean) => void)(true);
    });
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(false);
    expect(texts(renderer.root)).toContain('Could not save your choice. Please try again.');

    mockedReadConsent.mockResolvedValueOnce({ mandatory: true, optional: true });
    await act(async () => {
      await Promise.resolve();
      (findButton(renderer.root, i18n.t('common.retry')).props.onPress as () => void)();
    });
    await act(flush);
    expect(singleSwitch(renderer.root).props.value).toBe(true);
  });

  it('renders Account row with literal ampersand, not HTML entity', () => {
    const renderer = mountCard('onboarding');
    const rows = renderer.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'ConfigureRow' &&
        (n.props.title as string).includes('usage data')
    );
    expect(rows.length).toBe(1);
    const row = rows[0];
    expect(row).toBeDefined();
    expect(row?.props.title).toBe('Account & usage data');
    expect(row?.props.title).not.toContain('&amp;');
  });

  it('exposes the see-full-details row as a button that opens the details screen', () => {
    for (const mode of ['onboarding', 'review'] as const) {
      mockedPush.mockClear();
      const row = findDetailsRow(mountCard(mode).root);
      expect(row.props.accessibilityRole).toBe('button');
      expect(row.props.accessibilityLabel).toBe(i18n.t('consent.seeFullDetails'));
      (row.props.onPress as () => void)();
      expect(mockedPush).toHaveBeenCalledWith(
        mode === 'review' ? '/(app)/consent-details?mode=review' : '/(app)/consent-details'
      );
    }
  });

  it('renders the privacy disclosure in the pinned footer, outside the scrolling body', () => {
    for (const mode of ['onboarding', 'review'] as const) {
      const renderer = mountCard(mode);
      const root = renderer.root;
      // One scroll region and one disclosure: the disclosure lives in the
      // pinned footer, where the footer edge cannot cut it (the body tail
      // rendered across the fold on a full-height screen).
      expect(countByType(root, 'ScrollView')).toBe(1);
      const disclosure = requireDisclosure(root);
      expect(hasAncestorOfType(disclosure, 'ScrollView')).toBe(false);

      const primary = mode === 'onboarding' ? 'Accept and continue' : 'Revoke consent';
      const footer = requireParent(findButton(root, primary));
      expect(disclosureTexts(footer).length).toBe(1);
    }
  });

  it('keeps the privacy disclosure in the footer when an error occupies the footer slot', async () => {
    mockedReadConsent.mockRejectedValue(new Error('keychain read failed'));
    const renderer = mountCard('review');
    await act(flush);
    const root = renderer.root;
    expect(texts(root)).toContain('Could not load your consent settings. Please try again.');
    const footer = requireParent(findButton(root, 'Revoke consent'));
    expect(disclosureTexts(footer).length).toBe(1);
    expect(hasAncestorOfType(requireDisclosure(root), 'ScrollView')).toBe(false);
  });

  it('caps the pinned disclosure font scale so its footer height stays bounded', () => {
    // The cap is bounded by the two-line guarantee, not by taste: on the
    // smallest supported width the card leaves 318dp for the sentence, and
    // its longer segment (the pt-BR lead-in, `text-sm`) measures 209.52dp at
    // scale 1, so a cap above 318 / 209.52 = 1.52 would wrap that segment and
    // push the pinned footer's second action off the sheet. Headroom is why
    // the shipped value is lower than the bound.
    expect(CONSENT_DISCLOSURE_MAX_FONT_SCALE * 209.52).toBeLessThanOrEqual(318);
    for (const mode of ['onboarding', 'review'] as const) {
      const root = mountCard(mode).root;
      // The sentence has no line cap: uncapped it grows to several lines at
      // the largest system text size and the pinned footer's fixed height
      // pushes the actions off the sheet.
      const outer = root.findAll(
        n =>
          typeof n.type === 'string' &&
          (n.type as string) === 'Text' &&
          Array.isArray(n.props.children) &&
          n.props.children.includes('Your data is handled per the')
      );
      expect(outer.length).toBe(1);
      expect(outer[0]?.props.maxFontSizeMultiplier).toBe(CONSENT_DISCLOSURE_MAX_FONT_SCALE);
      // The nested link is its own native text node, so it needs the cap too.
      expect(requireDisclosure(root).props.maxFontSizeMultiplier).toBe(
        CONSENT_DISCLOSURE_MAX_FONT_SCALE
      );
    }
  });

  it('gives the pinned disclosure privacy link a full target and opens the policy natively', async () => {
    mockedPush.mockClear();
    const links = (['onboarding', 'review'] as const).map(mode => {
      const root = mountCard(mode).root;
      const found = root.findAll(
        n =>
          typeof n.type === 'string' &&
          (n.type as string) === 'Pressable' &&
          (n.props as { accessibilityRole?: string }).accessibilityRole === 'link'
      );
      expect(found).toHaveLength(1);
      const link = found[0];
      if (!link) {
        throw new Error('privacy link not found');
      }
      // Test renderer props are untyped; name the two reads once.
      const props = link.props as {
        className?: string;
        hitSlop?: { top?: number; bottom?: number };
      };
      expect(String(props.className)).toContain(INLINE_LINK_BOX_CLASS);
      // The sentence row under the link reserves the box's own overflow, so the
      // action button below the footer's `gap-3` cannot take the downward band.
      expect(String(link.parent?.props.className)).toContain(INLINE_LINK_NEIGHBOUR_RESERVE_CLASS);
      // Measured from the box's Android height, not the declared 28dp floor.
      expect(
        tapTargetReachDp(FLOOR_BOX_MEASURED_DP, props.hitSlop?.top ?? 0)
      ).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
      return link;
    });

    await act(async () => {
      await Promise.resolve();
      for (const link of links) {
        (link.props as { onPress: () => void }).onPress();
      }
    });

    expect(mockedPush).toHaveBeenCalledTimes(2);
    expect(mockedPush).toHaveBeenCalledWith({
      pathname: '/(app)/legal/[document]',
      params: { document: 'privacy' },
    });
  });

  it('uses h3 heading, readable intro size, centered wide column, and Duo corner clearance on onboarding', () => {
    safeAreaInsets.top = 0;
    safeAreaInsets.right = 64;
    const renderer = mountCard('onboarding');
    const root = renderer.root;

    const scroll = root.find(
      n => typeof n.type === 'string' && (n.type as string) === 'ScrollView'
    );
    expect(scroll.props.style).toEqual({ paddingTop: 24, marginLeft: 8, marginRight: 64 });

    const title = root.find(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Text' &&
        n.props.children === i18n.t('consent.beforeWeGetStarted')
    );
    expect(title.props.variant).toBe('h3');

    const intro = root.find(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Text' &&
        n.props.children === i18n.t('consent.introDescription')
    );
    expect(intro.props.className).toBe('text-base');

    const bodyColumn = scroll.find(
      n => typeof n.type === 'string' && String(n.props.className).includes('max-w-xl')
    );
    expect(String(bodyColumn.props.className)).toContain('self-center');

    const footer = requireParent(findButton(root, 'Accept and continue'));
    expect(String(footer.props.className)).toContain('max-w-xl');
    expect(String(footer.props.className)).toContain('self-center');
  });

  it('keeps review mode full-width to match its ScreenHeader while still clearing side insets', () => {
    safeAreaInsets.top = 0;
    safeAreaInsets.right = 64;
    const renderer = mountCard('review');
    const root = renderer.root;

    const scroll = root.find(
      n => typeof n.type === 'string' && (n.type as string) === 'ScrollView'
    );
    expect(scroll.props.style).toEqual({ marginLeft: 8, marginRight: 64 });
    expect(
      scroll.findAll(
        n => typeof n.type === 'string' && String(n.props.className).includes('max-w-xl')
      )
    ).toHaveLength(0);

    const footer = requireParent(findButton(root, 'Revoke consent'));
    expect(String(footer.props.className)).not.toContain('max-w-xl');
  });
});
