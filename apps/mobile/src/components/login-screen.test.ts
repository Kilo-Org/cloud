/* eslint-disable max-lines -- The mounted tests keep the refresh boundary, error mapping, globe, and draft-restore contracts together. */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// login-screen.test.ts — narrow contract tests plus mounted globe tests.
// The refresh boundary contract is verified through the useDeviceAuth hook's
// output shape; the language globe is verified by mounting LoginScreen with
// the native modules stubbed.

import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { recordPendingLinkOutcome, setPendingLinkOffer } from '@/lib/auth/pending-link-state';
import { i18n } from '@/i18n';
import { persistLoginDrafts, restoreLoginDrafts } from '@/lib/login-draft';
import LoginRoute from '@/app/(auth)/login';
import { LoginScreen } from './login-screen';
import {
  COMPACT_LOGIN_VIEWPORT_HEIGHT,
  errorMessage,
  resolveBottomChromePadding,
  resolveFieldActionReserve,
  resolveLoginScreenLayout,
} from './login-screen-state';

// ── Hoisted mocks for the mounted globe tests ──────────────────────────────

const push = vi.hoisted(() => vi.fn());
const setLanguagePickerBridge = vi.hoisted(() => vi.fn());
// The browser sign-in start is asserted with the hint each recovery passes.
const signInWithUts = vi.hoisted(() => vi.fn());
// The start closes any native sheet first through this module's export.
const abortPendingNativeSignIn = vi.hoisted(() => vi.fn());
// The session-ended announcement is asserted through this spy, so it must
// outlive a single render: the mock factory below runs per import, the spy is
// cleared per test.
const announcingWarning = vi.hoisted(() => vi.fn());
// `sessionEnded` is toggled per test to drive the login screen's announcement
// effect without re-mocking the module.
const authState = vi.hoisted(() => ({
  sessionEnded: false,
  token: undefined as string | undefined,
  isLoading: false,
}));
// Per-test safe-area insets: the header row reserves the top inset, so the
// mounted test drives it to a non-zero status bar instead of the zero default.
const safeInsets = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));
const windowSize = vi.hoisted(() => ({ width: 400, height: 800, fontScale: 1 }));
const resolvedLanguage = vi.hoisted(() => ({ current: 'en' }));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push }),
}));
// The globe's opener goes through the guarded push; the assertion below reads
// the same spy.
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => push,
}));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useWindowDimensions: () => windowSize,
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => safeInsets,
}));

vi.mock('sonner-native', () => ({ toast: vi.fn() }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('@/../assets/images/logo.png', () => ({ default: 1 }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/bootstrap-loading-surface', () => ({
  BootstrapLoadingSurface: 'BootstrapLoadingSurface',
}));
vi.mock('@/components/login/idle-auth', () => ({ IdleAuth: 'IdleAuth' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Globe: 'Globe',
  ChevronDown: 'ChevronDown',
  ExternalLink: 'ExternalLink',
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { warning: announcingWarning },
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    isLoading: authState.isLoading,
    sessionEnded: authState.sessionEnded,
    signInWithUts,
    // The screen keys the completed sign-in on the account the grant publishes.
    utsUserId: authState.token === undefined ? undefined : 'user-1',
    token: authState.token,
  }),
}));
vi.mock('@/lib/auth/use-native-auth', () => ({ abortPendingNativeSignIn }));
vi.mock('@/lib/hooks/use-language-preference', () => ({
  getResolvedLanguage: () => resolvedLanguage.current,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#111827', mutedForeground: '#6b7280' }),
}));
vi.mock('@/lib/login-draft', () => ({
  persistLoginDrafts: vi.fn().mockResolvedValue(undefined),
  restoreLoginDrafts: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/picker-bridge', () => ({
  setLanguagePickerBridge,
}));

// ── Mounted globe helpers ──────────────────────────────────────────────────

function findGlobe(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  const pressables = root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'Pressable'
  );
  const globe = pressables.find(pressable => pressable.props.accessibilityLabel === 'Language');
  if (!globe) {
    throw new Error('language globe not found');
  }
  return globe;
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

/** The mocked IdleAuth's start prop the screen threads the sign-in mode and recovery address through. */
type IdleAuthStart = (mode?: 'signin' | 'sso', email?: string) => Promise<void>;

async function mountLoginScreen(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(LoginScreen));
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function mountLoginRoute(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(LoginRoute));
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

describe('login-screen error mapping', () => {
  it('maps expired to a distinct message', () => {
    expect(errorMessage('expired', undefined)).toBe(
      'Your sign-in code has expired. Please try again.'
    );
  });

  it('maps denied to a distinct message', () => {
    expect(errorMessage('denied', undefined)).toBe('Access was denied.');
  });

  it('translates a keyed error descriptor at render', () => {
    expect(errorMessage('error', { kind: 'key', key: 'authErrors.invalidToken' })).toBe(
      'Sign-in failed. Please try again.'
    );
  });

  it('falls back to default when no error is provided', () => {
    expect(errorMessage('error', undefined)).toBe('Something went wrong. Please try again.');
  });
});

describe('login-screen bottom chrome padding', () => {
  it('floors the reported inset at the platform bottom chrome', () => {
    // The reported inset is not a reliable floor for the chrome the platform
    // draws over the app: Android reports navigationBars() only and reports 0
    // when the window does not inset for the bar, so a bare inset let the
    // form's last control sit under the home indicator (landscape gesture bar).
    // 48 is the tallest bottom chrome either platform draws.
    expect(resolveBottomChromePadding({ bottomInset: 28 })).toBe(48);
    expect(resolveBottomChromePadding({ bottomInset: 0 })).toBe(48);
  });

  it('keeps a reported inset larger than the floor', () => {
    expect(resolveBottomChromePadding({ bottomInset: 63 })).toBe(63);
  });
});

describe('login-screen keyboard field action reserve', () => {
  it('floors the reserve at the action and the form gaps when nothing reported a height', () => {
    // One action box and a form gap on each side.
    expect(resolveFieldActionReserve({ fontScale: 1, belowFieldHeight: 0 })).toBe(68);
  });

  it('covers a measured block under the field, such as a wrapped refusal', () => {
    // A two-line refusal above the action is taller than the action alone, and
    // the reserve follows it instead of a fixed count of lines.
    expect(resolveFieldActionReserve({ fontScale: 1, belowFieldHeight: 92 })).toBe(116);
  });

  it('grows with the system text scale', () => {
    // The action's label is text; the gaps are fixed lengths.
    expect(resolveFieldActionReserve({ fontScale: 1.5, belowFieldHeight: 0 })).toBe(90);
    expect(resolveFieldActionReserve({ fontScale: 2, belowFieldHeight: 0 })).toBe(112);
  });
});

describe('login-screen language globe', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    windowSize.height = 800;
    resolvedLanguage.current = 'en';
    push.mockClear();
    setLanguagePickerBridge.mockClear();
  });

  it('renders the labeled locale pill with a symmetric chevron and full touch target', async () => {
    const renderer = await mountLoginScreen();
    const globe = findGlobe(renderer.root);

    expect(globe.props.accessibilityRole).toBe('button');
    expect(globe.props.accessibilityLabel).toBe('Language');
    expect(globe.props.accessibilityValue).toEqual({ text: 'English' });
    expect(globe.props.disabled).toBe(false);
    expect(globe.props.accessibilityState).toEqual({ disabled: false });
    expect(globe.props.className).toContain('min-h-[48px]');
    expect(globe.props.className).toContain('min-w-[48px]');
    expect(globe.props.className).toContain('flex-row');
    expect(globe.props.className).toContain('items-center');
    expect(globe.props.className).toContain('rounded-full');
    expect(globe.props.className).toContain('border-border');
    expect(globe.props.className).toContain('bg-secondary');
    expect(globe.props.className).toContain('px-3.5');

    const icons = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Globe'
    );
    expect(icons).toHaveLength(1);
    const chevrons = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'ChevronDown'
    );
    expect(chevrons).toHaveLength(1);
    const pillLabels = globe.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Text'
    );
    expect(pillLabels).toHaveLength(1);
    expect(pillLabels[0]?.props.children).toBe('English');

    renderer.unmount();
  });

  it('shows the resolved language endonym after a language switch', async () => {
    resolvedLanguage.current = 'ja';
    const renderer = await mountLoginScreen();
    const globe = findGlobe(renderer.root);

    expect(globe.props.accessibilityValue).toEqual({ text: '日本語' });
    const pillLabels = globe.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Text'
    );
    expect(pillLabels[0]?.props.children).toBe('日本語');

    renderer.unmount();
  });

  it('reserves a header row above the scroll content for the globe', async () => {
    safeInsets.top = 24;
    const renderer = await mountLoginScreen();
    const globe = findGlobe(renderer.root);
    const headerRow = globe.parent;
    if (!headerRow) {
      throw new Error('language globe parent not found');
    }

    const screen = headerRow.parent;
    if (!screen) {
      throw new Error('language globe header row parent not found');
    }
    const scrollViewIndex = screen.children.findIndex(
      child => typeof child !== 'string' && (child.type as string) === 'KeyboardAwareScrollView'
    );
    // The row comes first and the scroller after it, so the scroll content
    // starts below the control instead of running under an absolute overlay.
    expect(screen.children.indexOf(headerRow)).toBeLessThan(scrollViewIndex);
    // The row clears the status bar before the globe's own 48dp box.
    expect(headerRow.props.style).toMatchObject({ paddingTop: 24 + 8, paddingEnd: 16 });
    expect(globe.props.className).not.toMatch(/\bz-/);
    // The scroller keeps room under the focused field for whatever the form
    // renders below it, and can scroll that far because the keyboard spacer
    // participates in layout.
    const scroller = findByType(renderer.root, 'KeyboardAwareScrollView')[0];
    expect(scroller?.props.bottomOffset).toBe(
      resolveFieldActionReserve({ fontScale: 1, belowFieldHeight: 0 })
    );
    expect(scroller?.props.mode).toBe('layout');

    renderer.unmount();
    safeInsets.top = 0;
  });

  it('disables the globe during pending auth', async () => {
    authState.isLoading = true;
    const renderer = await mountLoginScreen();
    const globe = findGlobe(renderer.root);

    expect(globe.props.disabled).toBe(true);
    expect(globe.props.accessibilityState).toEqual({ disabled: true });

    renderer.unmount();
  });

  it('disables the locale pill while the sign-in form is busy', async () => {
    const renderer = await mountLoginScreen();
    const idle = findByType(renderer.root, 'IdleAuth')[0];
    if (!idle) {
      throw new Error('idle form not found');
    }

    act(() => {
      (idle.props.onBusyChange as (busy: boolean) => void)(true);
    });

    const globe = findGlobe(renderer.root);
    expect(globe.props.disabled).toBe(true);
    expect(globe.props.accessibilityState).toEqual({ disabled: true });

    renderer.unmount();
  });

  it('globe press sets the language bridge and opens the auth language picker', async () => {
    const renderer = await mountLoginScreen();
    const globe = findGlobe(renderer.root);

    act(() => {
      (globe.props.onPress as () => void)();
    });

    expect(setLanguagePickerBridge).toHaveBeenCalledTimes(1);
    expect(setLanguagePickerBridge).toHaveBeenCalledWith({ beforeReload: persistLoginDrafts });
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/(auth)/language-picker');

    renderer.unmount();
  });
});

describe('login route language refresh', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  it('remounts the sign-in screen and re-labels it in the applied language', async () => {
    vi.mocked(restoreLoginDrafts).mockClear();
    vi.mocked(restoreLoginDrafts).mockResolvedValue({
      email: 'typed@example.com',
      ssoRecovery: null,
    });
    const renderer = await mountLoginRoute();
    const mountsBeforeSwitch = vi.mocked(restoreLoginDrafts).mock.calls.length;
    expect(mountsBeforeSwitch).toBeGreaterThan(0);

    await act(async () => {
      await i18n.changeLanguage('ja');
    });
    try {
      // A fresh mount re-runs the draft restore, so the count is how a remount
      // is observable: the route's `useTranslation` re-render alone would keep
      // the same screen instance.
      expect(vi.mocked(restoreLoginDrafts).mock.calls.length).toBeGreaterThan(mountsBeforeSwitch);
      // The fresh mount restores its drafts asynchronously, so flush that
      // before reading the revealed form.
      await act(async () => {
        await Promise.resolve();
      });
      const pressableLabels = renderer.root
        .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Pressable')
        .map(node => node.props.accessibilityLabel);
      expect(pressableLabels).toContain(i18n.t('common.language'));
      expect(pressableLabels).not.toContain('Language');
      // The remount keeps the address the person had typed, so a language
      // change does not blank the field it re-labels.
      const idleAuth = findByType(renderer.root, 'IdleAuth')[0];
      expect(idleAuth?.props.initialEmail).toBe('typed@example.com');
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
      vi.mocked(restoreLoginDrafts).mockResolvedValue({
        email: '',
        ssoRecovery: null,
      });
    }

    renderer.unmount();
  });
});

describe('login-screen idle form', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
    vi.mocked(persistLoginDrafts).mockClear();
  });

  it('paints the form before the draft restore and re-seeds it when an address arrives', async () => {
    const state: {
      resolve: ((value: { email: string; ssoRecovery: null }) => void) | undefined;
    } = { resolve: undefined };
    vi.mocked(restoreLoginDrafts).mockReturnValue(
      new Promise(resolve => {
        state.resolve = resolve;
      })
    );

    const renderer = await mountLoginScreen();

    // The form owns its space on the first frame, so no placeholder swaps for
    // it under the heading.
    const before = findByType(renderer.root, 'IdleAuth');
    expect(before).toHaveLength(1);
    expect(before[0]?.props.initialEmail).toBe('');

    await act(async () => {
      state.resolve?.({ email: 'stored@example.com', ssoRecovery: null });
      await Promise.resolve();
    });

    // The field reads its seed once: the restored address needs a fresh mount.
    const after = findByType(renderer.root, 'IdleAuth');
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before[0]);
    expect(after[0]?.props.initialEmail).toBe('stored@example.com');

    renderer.unmount();
  });

  it('top-aligns the column so the logo never moves', async () => {
    const renderer = await mountLoginScreen();

    const scroller = findByType(renderer.root, 'KeyboardAwareScrollView')[0];
    expect(scroller?.props.contentContainerClassName).toContain('items-center');
    expect(scroller?.props.contentContainerClassName).not.toMatch(/\bjustify-/);

    renderer.unmount();
  });

  it('mounts an empty address once a completed sign-in retired the attempt', async () => {
    /* A completed sign-in retires the attempt, so its restore answers nothing
       and the next signed-out mount starts on a blank field. */
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });

    const renderer = await mountLoginScreen();

    await act(async () => {
      await Promise.resolve();
    });

    expect(restoreLoginDrafts).toHaveBeenCalled();
    const idle = findByType(renderer.root, 'IdleAuth');
    expect(idle[0]?.props.initialEmail).toBe('');

    renderer.unmount();
  });

  it('persists the drafts when the screen unmounts so a rotation remount restores them', async () => {
    const renderer = await mountLoginScreen();

    await act(async () => {
      await Promise.resolve();
    });
    expect(persistLoginDrafts).not.toHaveBeenCalled();

    renderer.unmount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(persistLoginDrafts).toHaveBeenCalledTimes(1);
  });

  it('skips unmount persistence once the mount completed a sign-in', async () => {
    // The completed sign-in publishes its credential through the context,
    // which is what retires the drafts.
    authState.token = 'tok';

    const renderer = await mountLoginScreen();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    renderer.unmount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(persistLoginDrafts).not.toHaveBeenCalled();
  });

  it('skips unmount persistence when a sign-in publishes its token while the screen is mounted', async () => {
    // A UTS sign-in completes without the screen's own state: it publishes
    // the token through the auth context. The unmount persistence must stay
    // off for it too, or the typed email would pre-fill the next login as the
    // previous account's address.
    const renderer = await mountLoginScreen();

    await act(async () => {
      await Promise.resolve();
    });

    authState.token = 'provider-token';
    await act(async () => {
      renderer.update(createElement(LoginScreen));
      await Promise.resolve();
    });

    renderer.unmount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(persistLoginDrafts).not.toHaveBeenCalled();
  });
});

describe('login-screen session-ended announcement', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    announcingWarning.mockClear();
    authState.sessionEnded = false;
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
  });

  it('announces the ended session once and stays silent while it is live', async () => {
    // s2 reaches `signOut(true)` only on a server-confirmed 401, so `sessionEnded`
    // is the only signal that the stored session is gone. The login screen must
    // announce it once, keyed so a remount while still signed out does not
    // repeat the toast.
    authState.sessionEnded = true;
    const ended = await mountLoginScreen();

    expect(announcingWarning).toHaveBeenCalledTimes(1);
    expect(announcingWarning).toHaveBeenCalledWith(i18n.t('login.sessionEnded'), {
      id: 'session-ended',
    });
    ended.unmount();

    announcingWarning.mockClear();
    authState.sessionEnded = false;
    const live = await mountLoginScreen();

    expect(announcingWarning).not.toHaveBeenCalled();
    live.unmount();
  });
});

describe('login-screen pending link across a remount', () => {
  const offer: PendingLinkOffer = {
    token: 'link-token',
    provider: 'github',
    email: 'person@example.com',
    methods: ['google'],
    emailCode: true,
    expiresAt: Date.now() + 15 * 60 * 1000,
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    announcingWarning.mockClear();
    authState.sessionEnded = false;
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
    setPendingLinkOffer(null);
  });

  it('returns to the same link after an activity restart', async () => {
    setPendingLinkOffer(offer);

    const restarted = await mountLoginScreen();

    // The restart lost the screen's own state; the link comes back with it
    // instead of falling through to the plain landing.
    const idle = findByType(restarted.root, 'IdleAuth')[0];
    expect(idle?.props.pendingLink).toEqual(offer);
    restarted.unmount();
  });

  it('tells the person once what happened to a link the restart interrupted', async () => {
    setPendingLinkOffer(offer);
    recordPendingLinkOutcome({ status: 'failed', reason: 'WRONG_ACCOUNT' });

    const restarted = await mountLoginScreen();
    expect(announcingWarning).toHaveBeenCalledWith(
      "GitHub wasn't added because you signed in to a different account."
    );
    restarted.unmount();

    announcingWarning.mockClear();
    const later = await mountLoginScreen();
    expect(announcingWarning).not.toHaveBeenCalled();
    later.unmount();
  });

  it('drops a record the link outlived', async () => {
    setPendingLinkOffer({ ...offer, expiresAt: Date.now() - 1 });
    recordPendingLinkOutcome({ status: 'linked', provider: 'github' });

    const late = await mountLoginScreen();
    expect(announcingWarning).not.toHaveBeenCalled();
    late.unmount();
  });
});

describe('login-screen browser sign-in hints', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    authState.sessionEnded = false;
    signInWithUts.mockReset().mockResolvedValue(undefined);
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
  });

  async function startFromForm(
    renderer: TestRenderer.ReactTestRenderer,
    mode?: 'signin' | 'sso',
    email?: string
  ) {
    const idle = findByType(renderer.root, 'IdleAuth')[0];
    if (!idle) {
      throw new Error('idle form not found');
    }
    const start = idle.props.start as unknown as IdleAuthStart;
    await act(async () => {
      await start(mode, email);
    });
  }

  it('passes the recovery address domain to the SSO sign-in', async () => {
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'sso', 'Person@Example.com');

    expect(signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
      kind: 'sso',
      domain: 'example.com',
    });
    renderer.unmount();
  });

  it('passes the SSO hint without a domain when the address is empty', async () => {
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'sso', '');

    expect(signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
      kind: 'sso',
    });
    renderer.unmount();
  });

  it('adds no hint for the ordinary browser sign-in', async () => {
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'signin');

    expect(signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), undefined);
    renderer.unmount();
  });
});

describe('login-screen responsive layout', () => {
  it('treats heights at or below the compact threshold as compact', () => {
    for (const windowHeight of [640, COMPACT_LOGIN_VIEWPORT_HEIGHT]) {
      const layout = resolveLoginScreenLayout({ windowHeight, topInset: 24 });
      expect(layout.headerPaddingTop).toBe(28);
      expect(layout.heroGapClassName).toBe('gap-1');
      expect(layout.heroLogoClassName).toBe('size-10 shrink-0');
      expect(layout.scrollContentClassName).toContain('px-4');
      expect(layout.scrollContentClassName).toContain('gap-3');
      expect(layout.scrollContentClassName).toContain('pt-1');
      expect(layout.scrollContentClassName).toContain('pb-4');
    }
  });

  it('keeps the base spacing above the compact threshold', () => {
    const layout = resolveLoginScreenLayout({
      windowHeight: COMPACT_LOGIN_VIEWPORT_HEIGHT + 1,
      topInset: 24,
    });
    expect(layout.headerPaddingTop).toBe(32);
    expect(layout.heroGapClassName).toBe('gap-2');
    expect(layout.heroLogoClassName).toBe('size-12 shrink-0');
    expect(layout.scrollContentClassName).toContain('px-4');
    expect(layout.scrollContentClassName).toContain('gap-6');
    expect(layout.scrollContentClassName).toContain('pt-3');
    expect(layout.scrollContentClassName).toContain('pb-8');
  });

  it('renders the hero subtitle and tightens compact layouts without breaking top alignment', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    windowSize.height = 800;
    safeInsets.top = 0;
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
    const renderer = await mountLoginScreen();

    const heroTexts = findByType(renderer.root, 'Text').map(node => node.props.children);
    expect(heroTexts).toContain('Sign in to your workspace');
    const logoImage = findByType(renderer.root, 'Image')[0];
    expect(logoImage?.props.transition).toBe(0);
    expect(logoImage?.props.className).toBe('size-12 shrink-0');
    expect(logoImage?.parent?.props.className).toContain('gap-2');
    const scroller = findByType(renderer.root, 'KeyboardAwareScrollView')[0];
    expect(scroller?.props.contentContainerClassName).toContain('gap-6');
    expect(scroller?.props.contentContainerClassName).toContain('pt-3');
    expect(scroller?.props.contentContainerClassName).toContain('pb-8');
    expect(scroller?.props.contentContainerClassName).not.toMatch(/\bjustify-/);
    renderer.unmount();

    windowSize.height = 640;
    safeInsets.top = 24;
    try {
      const compact = await mountLoginScreen();
      const compactGlobe = findGlobe(compact.root);
      expect(compactGlobe.parent?.props.style).toMatchObject({
        paddingTop: 24 + 4,
        paddingEnd: 16,
      });
      const compactScroller = findByType(compact.root, 'KeyboardAwareScrollView')[0];
      expect(compactScroller?.props.contentContainerClassName).toContain('px-4');
      expect(compactScroller?.props.contentContainerClassName).toContain('gap-3');
      expect(compactScroller?.props.contentContainerClassName).toContain('pt-1');
      expect(compactScroller?.props.contentContainerClassName).toContain('pb-4');
      expect(compactScroller?.props.contentContainerClassName).not.toMatch(/\bjustify-/);
      const compactLogo = findByType(compact.root, 'Image')[0];
      expect(compactLogo?.props.className).toBe('size-10 shrink-0');
      expect(compactLogo?.parent?.props.className).toContain('gap-1');
      compact.unmount();
    } finally {
      windowSize.height = 800;
      safeInsets.top = 0;
    }
  });
});

describe('login-screen sign-in flow states', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    authState.sessionEnded = false;
    windowSize.height = 800;
    resolvedLanguage.current = 'en';
    signInWithUts.mockReset();
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
  });

  async function startFromForm(
    renderer: TestRenderer.ReactTestRenderer,
    mode?: 'signin' | 'sso',
    email?: string
  ) {
    const idle = findByType(renderer.root, 'IdleAuth')[0];
    if (!idle) {
      throw new Error('idle form not found');
    }
    const start = idle.props.start as unknown as IdleAuthStart;
    await act(async () => {
      await start(mode, email);
    });
  }

  it('shows the bootstrap loading surface while browser handoff is starting', async () => {
    let resolveSignIn: (() => void) | undefined = undefined;
    signInWithUts.mockReturnValue(
      new Promise<void>(resolve => {
        resolveSignIn = resolve;
      })
    );
    const renderer = await mountLoginScreen();
    const idle = findByType(renderer.root, 'IdleAuth')[0];
    if (!idle) {
      throw new Error('idle form not found');
    }

    act(() => {
      void (idle.props.start as unknown as IdleAuthStart)('signin');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signInWithUts).toHaveBeenCalledTimes(1);

    expect(findByType(renderer.root, 'BootstrapLoadingSurface')).toHaveLength(1);
    expect(findByType(renderer.root, 'IdleAuth')).toHaveLength(0);

    await act(async () => {
      resolveSignIn?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findByType(renderer.root, 'IdleAuth')).toHaveLength(1);
    renderer.unmount();
  });

  it('renders a polite danger-tile error banner on failure and clears it on retry', async () => {
    signInWithUts.mockRejectedValueOnce(new Error('network down'));
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'signin');

    expect(findByType(renderer.root, 'IdleAuth')).toHaveLength(1);
    const banner = findByType(renderer.root, 'Text').find(
      node => node.props.accessibilityLiveRegion === 'polite'
    );
    expect(banner?.props.children).toBe('Could not complete sign in. Please try again.');
    expect(banner?.props.className).toContain('text-destructive');
    expect(banner?.parent?.props.className).toContain('bg-danger-tile-bg');
    expect(banner?.parent?.props.className).toContain('border-danger-tile-border');

    signInWithUts.mockResolvedValueOnce(undefined);
    await startFromForm(renderer, 'signin');
    const retriedBanner = findByType(renderer.root, 'Text').find(
      node => node.props.accessibilityLiveRegion === 'polite'
    );
    expect(retriedBanner).toBeUndefined();
    renderer.unmount();
  });
});

describe('login-screen sign-in layout hierarchy', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
  });

  it('renders no duplicate browser sign-in button and fills the viewport with the form wrapper', async () => {
    const renderer = await mountLoginScreen();

    expect(findByType(renderer.root, 'Button')).toHaveLength(0);

    const idle = findByType(renderer.root, 'IdleAuth');
    expect(idle).toHaveLength(1);
    const formWrapper = idle[0]?.parent;
    expect(formWrapper?.props.className).toBe('w-full max-w-sm grow gap-3');
    expect(formWrapper?.parent?.type).toBe('KeyboardAwareScrollView');

    const scroller = findByType(renderer.root, 'KeyboardAwareScrollView')[0];
    expect(scroller?.props.contentContainerClassName).toContain('flex-grow');
    expect(scroller?.props.contentContainerClassName).not.toMatch(/\bjustify-/);

    renderer.unmount();
  });
});
