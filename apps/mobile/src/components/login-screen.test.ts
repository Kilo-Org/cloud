/* eslint-disable max-lines -- The mounted tests keep the refresh boundary, error mapping, globe, and draft-restore contracts together. */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// login-screen.test.ts — narrow contract tests plus mounted globe tests.
// The refresh boundary contract is verified through the useDeviceAuth hook's
// output shape; the language globe is verified by mounting LoginScreen with
// the native modules stubbed.

import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { setPendingLinkOffer } from '@/lib/auth/pending-link-state';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { i18n } from '@/i18n';
import { persistLoginDrafts, restoreLoginDrafts } from '@/lib/login-draft';
import LoginRoute from '@/app/(auth)/login';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { LoginScreen } from './login-screen';
import { SCREEN_GUTTER_CLASS } from '@/lib/layout';
import {
  errorMessage,
  resolveBottomChromePadding,
  resolveFieldActionReserve,
  resolveLanguagePillLabel,
  resolveShortLocaleCode,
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
// iOS sign-in failure announcements go through AccessibilityInfo; the platform
// is mutable so a test can exercise both iOS and Android announcement channels.
const announceForAccessibility = vi.hoisted(() => vi.fn());
const platformMock = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));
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
// The compact sign-in layout keys off the window height, so the layout tests
// toggle this object instead of re-mocking react-native per case.
const windowDims = vi.hoisted(() => ({ width: 400, height: 800, fontScale: 1 }));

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
  AccessibilityInfo: { announceForAccessibility },
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: { isRTL: false },
  Platform: platformMock,
  Pressable: 'Pressable',
  View: 'View',
  useWindowDimensions: () => windowDims,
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
vi.mock('@/components/login/idle-auth', async () => {
  const { createElement: h } = await import('react');
  return {
    IdleAuth: (props: { header?: ReactNode } & Record<string, unknown>) =>
      h('IdleAuth', props, props.header),
  };
});
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Globe: 'Globe',
  ExternalLink: 'ExternalLink',
  ChevronDown: 'ChevronDown',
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

function findLanguagePillByValue(
  root: TestRenderer.ReactTestInstance,
  localeCode: string
): TestRenderer.ReactTestInstance {
  const pressables = root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'Pressable'
  );
  const globe = pressables.find(pressable => {
    const value: unknown = pressable.props.accessibilityValue;
    return (
      typeof value === 'object' &&
      value !== null &&
      'text' in value &&
      (value as { text?: unknown }).text === localeCode
    );
  });
  if (!globe) {
    throw new Error(`language pill for ${localeCode} not found`);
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

describe('login-screen short locale code', () => {
  it('derives the uppercase primary subtag from a BCP-47 language tag', () => {
    expect(resolveShortLocaleCode('en-US')).toBe('EN');
    expect(resolveShortLocaleCode('ja')).toBe('JA');
    expect(resolveShortLocaleCode('ar')).toBe('AR');
    expect(resolveShortLocaleCode('zh-Hans-CN')).toBe('ZH');
  });

  it('normalizes underscore tags and falls back to EN when empty', () => {
    expect(resolveShortLocaleCode('pt_BR')).toBe('PT');
    expect(resolveShortLocaleCode('  ')).toBe('EN');
    expect(resolveShortLocaleCode('')).toBe('EN');
  });

  it('upper-cases with the en-US locale so Turkish i stays I', () => {
    expect(resolveShortLocaleCode('tr')).toBe('TR');
    expect(resolveShortLocaleCode('it')).toBe('IT');
  });
});

describe('login-screen language pill label', () => {
  it('shows localized endonyms for RTL locales including regional and underscore tags', () => {
    expect(resolveLanguagePillLabel('ar')).toBe('العربية');
    expect(resolveLanguagePillLabel('ar-EG')).toBe('العربية');
    expect(resolveLanguagePillLabel('ar_SA')).toBe('العربية');
    expect(resolveLanguagePillLabel('he-IL')).toBe('עברית');
    expect(resolveLanguagePillLabel('fa')).toBe('فارسی');
    expect(resolveLanguagePillLabel('ur')).toBe('اردو');
    expect(resolveLanguagePillLabel('ckb')).toBe('کوردیی ناوەندی');
    expect(resolveLanguagePillLabel('ps')).toBe('پښتو');
  });

  it('keeps the short uppercase code for LTR locales and unsupported tags', () => {
    expect(resolveLanguagePillLabel('en-US')).toBe('EN');
    expect(resolveLanguagePillLabel('ja')).toBe('JA');
    expect(resolveLanguagePillLabel('zh-Hans-CN')).toBe('ZH');
    expect(resolveLanguagePillLabel('pt_BR')).toBe('PT');
    expect(resolveLanguagePillLabel('')).toBe('EN');
    expect(resolveLanguagePillLabel('xx-YY')).toBe('XX');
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
    push.mockClear();
    setLanguagePickerBridge.mockClear();
  });

  it('renders a labeled Focus pill that names the active language', async () => {
    const renderer = await mountLoginScreen();
    const globe = findGlobe(renderer.root);

    expect(globe.props.accessibilityRole).toBe('button');
    expect(globe.props.accessibilityLabel).toBe('Language');
    expect(globe.props.accessibilityValue).toEqual({ text: 'EN' });
    expect(globe.props.disabled).toBe(false);
    expect(globe.props.accessibilityState).toEqual({ disabled: false });

    const className = String(globe.props.className);
    expect(className).toContain(TOUCH_TARGET_CLASS);
    expect(className).toContain('rounded-full');
    expect(className).toContain('border');
    expect(className).toContain('border-border');
    expect(className).toContain('bg-secondary');
    expect(className).toContain('px-3');
    expect(className).toContain('min-w-0');
    expect(className).toContain('shrink');
    expect(className).toContain('flex-row');
    expect(className).toContain('items-center');
    expect(className).toContain('justify-center');
    expect(className).toContain('gap-1.5');

    const icons = globe.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Globe'
    );
    expect(icons).toHaveLength(1);
    expect(icons[0]?.props.size).toBe(16);

    const chevrons = globe.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'ChevronDown'
    );
    expect(chevrons).toHaveLength(1);
    expect(chevrons[0]?.props.size).toBe(14);
    expect(chevrons[0]?.props.color).toBe('#6b7280');

    const labels = globe.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Text'
    );
    expect(labels).toHaveLength(1);
    expect(labels[0]?.props.variant).toBe('mono');
    expect(labels[0]?.props.numberOfLines).toBe(1);
    expect(labels[0]?.props.className).toContain('text-foreground');
    expect(labels[0]?.props.className).toContain('shrink');
    expect(labels[0]?.props.children).toBe('EN');

    // The disclosure chevron trails the label, after the leading globe.
    const childTypes = globe.children.map(child =>
      typeof child === 'string' ? child : (child.type as string)
    );
    expect(childTypes.indexOf('ChevronDown')).toBeGreaterThan(childTypes.indexOf('Text'));

    renderer.unmount();
  });

  it('shows the Arabic endonym and trailing chevron on the mounted pill', async () => {
    await act(async () => {
      await i18n.changeLanguage('ar');
    });
    try {
      const renderer = await mountLoginScreen();
      const globe = findLanguagePillByValue(renderer.root, 'العربية');
      expect(globe.props.accessibilityValue).toEqual({ text: 'العربية' });

      const label = globe.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'Text'
      )[0];
      expect(label?.props.children).toBe('العربية');
      expect(label?.props.numberOfLines).toBe(1);
      expect(label?.props.className).toContain('shrink');

      const chevrons = globe.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'ChevronDown'
      );
      expect(chevrons).toHaveLength(1);

      renderer.unmount();
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
    }
  });

  it('updates the pill locale code when the active language changes', async () => {
    await act(async () => {
      await i18n.changeLanguage('ja');
    });
    try {
      const renderer = await mountLoginScreen();
      const globe = findLanguagePillByValue(renderer.root, 'JA');
      expect(globe.props.accessibilityValue).toEqual({ text: 'JA' });
      const label = globe.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'Text'
      )[0];
      expect(label?.props.children).toBe('JA');
      renderer.unmount();
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
    }
  });

  it('reserves a header row above the scroll content for the globe', async () => {
    safeInsets.top = 24;
    const renderer = await mountLoginScreen();
    const globe = findGlobe(renderer.root);
    const headerRow = globe.parent;
    if (!headerRow) {
      throw new Error('language globe parent not found');
    }
    expect(headerRow.props.className).toBe('w-full max-w-sm flex-row justify-end');

    const headerGutter = headerRow.parent;
    if (!headerGutter) {
      throw new Error('language globe header gutter parent not found');
    }
    expect(String(headerGutter.props.className)).toContain(SCREEN_GUTTER_CLASS);
    expect(String(headerGutter.props.className)).toContain('items-center');

    const screen = headerGutter.parent;
    if (!screen) {
      throw new Error('language globe header row parent not found');
    }
    const scrollViewIndex = screen.children.findIndex(
      child => typeof child !== 'string' && (child.type as string) === 'KeyboardAwareScrollView'
    );
    // The row comes first and the scroller after it, so the scroll content
    // starts below the control instead of running under an absolute overlay.
    expect(screen.children.indexOf(headerGutter)).toBeLessThan(scrollViewIndex);
    // The row clears the status bar before the pill's own 44dp box.
    expect(headerGutter.props.style).toMatchObject({ paddingTop: 24 + 8 });
    expect(headerGutter.props.style).not.toHaveProperty('paddingEnd');
    expect(globe.props.className).not.toMatch(/\bz-/);
    expect(String(globe.props.className)).toContain(TOUCH_TARGET_CLASS);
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
      const pressables = renderer.root.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'Pressable'
      );
      const pressableLabels = pressables.map(node => node.props.accessibilityLabel);
      expect(pressableLabels).toContain(i18n.t('common.language'));
      expect(pressableLabels).not.toContain('Language');
      const languagePill = pressables.find(
        node => node.props.accessibilityLabel === i18n.t('common.language')
      );
      expect(languagePill?.props.accessibilityValue).toEqual({ text: 'JA' });
      // The remount reads the live draft store instead of a snapshot prop, so
      // newer input cannot be overwritten by a stale mount-time copy.
      const idleAuth = findByType(renderer.root, 'IdleAuth')[0];
      expect(idleAuth).toBeDefined();
      expect(idleAuth?.props).not.toHaveProperty('initialEmail');
      expect(idleAuth?.props).not.toHaveProperty('initialSsoRecovery');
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
    expect(before[0]?.props).not.toHaveProperty('initialEmail');

    await act(async () => {
      state.resolve?.({ email: 'stored@example.com', ssoRecovery: null });
      await Promise.resolve();
    });

    // The restored address lives in the draft store; IdleAuth remounts to read
    // it live without receiving a snapshot prop.
    const after = findByType(renderer.root, 'IdleAuth');
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before[0]);
    expect(after[0]?.props).not.toHaveProperty('initialEmail');
    expect(after[0]?.props).not.toHaveProperty('initialSsoRecovery');

    renderer.unmount();
  });

  it('anchors the column from the top on tall viewports so the legal footer can ground', async () => {
    const renderer = await mountLoginScreen();

    const scroller = findByType(renderer.root, 'KeyboardAwareScrollView')[0];
    const content = String(scroller?.props.contentContainerClassName);
    expect(content).toContain('items-center');
    expect(content).not.toContain('justify-center');
    expect(content).toContain('flex-grow');
    expect(content).toContain('gap-5');
    expect(content).toContain('pt-4');
    expect(content).toContain('pb-4');

    const idle = findByType(renderer.root, 'IdleAuth')[0];
    expect(idle?.parent?.parent?.props.className).toBe('w-full max-w-sm gap-3 grow');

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
    expect(idle[0]?.props).not.toHaveProperty('initialEmail');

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
});

describe('login-screen browser sign-in hints', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    authState.sessionEnded = false;
    platformMock.OS = 'ios';
    announceForAccessibility.mockClear();
    signInWithUts.mockReset().mockResolvedValue(undefined);
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
  });

  afterEach(() => {
    platformMock.OS = 'ios';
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
      loginHint: 'person@example.com',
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

  it('pre-fills the typed address on the ordinary browser sign-in', async () => {
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'signin', ' User@Example.com ');

    expect(signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
      kind: 'email',
      loginHint: 'user@example.com',
    });
    renderer.unmount();
  });

  it('adds no hint for an ordinary browser sign-in without a usable address', async () => {
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'signin', 'not-an-email');

    expect(signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), undefined);
    renderer.unmount();
  });

  it('adds no hint for the ordinary browser sign-in', async () => {
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'signin');

    expect(signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), undefined);
    renderer.unmount();
  });

  it('does not pass a mount-cached draft back after a failed browser sign-in remount', async () => {
    const signInCall: { reject?: (error: Error) => void } = {};
    signInWithUts.mockReset().mockReturnValue(
      new Promise<never>((_resolve, reject) => {
        signInCall.reject = reject;
      })
    );
    vi.mocked(restoreLoginDrafts).mockResolvedValue({
      email: 'stored@example.com',
      ssoRecovery: { email: 'stored@example.com', ssoOrganizationId: 'org-1' },
    });
    const renderer = await mountLoginScreen();
    await act(async () => {
      await Promise.resolve();
    });
    const before = findByType(renderer.root, 'IdleAuth')[0];
    if (!before) {
      throw new Error('idle form not found');
    }
    const start = before.props.start as unknown as IdleAuthStart;

    let started: Promise<void> = Promise.resolve();
    await act(async () => {
      started = start('signin', 'newer@example.com');
      await Promise.resolve();
    });
    expect(findByType(renderer.root, 'BootstrapLoadingSurface')).toHaveLength(1);

    await act(async () => {
      signInCall.reject?.(new Error('denied'));
      await started;
    });

    const after = findByType(renderer.root, 'IdleAuth')[0];
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect(after?.props).not.toHaveProperty('initialEmail');
    expect(after?.props).not.toHaveProperty('initialSsoRecovery');

    renderer.unmount();
  });

  it('moves the failed sign-in notice into the header above the form', async () => {
    signInWithUts.mockReset().mockRejectedValue(new Error('denied'));
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'signin');

    expect(findByType(renderer.root, 'BootstrapLoadingSurface')).toHaveLength(0);
    const notice = findByType(renderer.root, 'Text').find(
      node => node.props.children === i18n.t('login.couldNotCompleteSignIn')
    );
    if (!notice) {
      throw new Error('failed sign-in notice not found');
    }
    expect(notice.props.accessibilityLiveRegion).toBeUndefined();
    expect(announceForAccessibility).toHaveBeenCalledExactlyOnceWith(
      i18n.t('login.couldNotCompleteSignIn')
    );
    const idle = findByType(renderer.root, 'IdleAuth')[0];
    expect(idle?.findAll(node => node === notice)).toHaveLength(1);

    renderer.unmount();
  });

  it('keeps the failed sign-in notice as a polite live region on Android', async () => {
    platformMock.OS = 'android';
    signInWithUts.mockReset().mockRejectedValue(new Error('denied'));
    const renderer = await mountLoginScreen();

    await startFromForm(renderer, 'signin');

    const notice = findByType(renderer.root, 'Text').find(
      node => node.props.children === i18n.t('login.couldNotCompleteSignIn')
    );
    if (!notice) {
      throw new Error('failed sign-in notice not found');
    }
    expect(notice.props.accessibilityLiveRegion).toBe('polite');
    expect(announceForAccessibility).not.toHaveBeenCalled();
    const idle = findByType(renderer.root, 'IdleAuth')[0];
    expect(idle?.findAll(node => node === notice)).toHaveLength(1);

    renderer.unmount();
  });
});

describe('login-screen sign-in layout hierarchy', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authState.token = undefined;
    authState.isLoading = false;
    safeInsets.top = 0;
    windowDims.height = 800;
    vi.mocked(restoreLoginDrafts).mockResolvedValue({ email: '', ssoRecovery: null });
  });

  it('renders no duplicate browser sign-in button and anchors the sign-in composition on tall viewports', async () => {
    const renderer = await mountLoginScreen();

    expect(findByType(renderer.root, 'Button')).toHaveLength(0);

    const idle = findByType(renderer.root, 'IdleAuth');
    expect(idle).toHaveLength(1);
    const formWrapper = idle[0]?.parent?.parent;
    expect(formWrapper?.props.className).toBe('w-full max-w-sm gap-3 grow');
    expect(String(formWrapper?.props.className)).not.toContain('flex-1');
    expect(formWrapper?.parent?.type).toBe('KeyboardAwareScrollView');

    const scroller = findByType(renderer.root, 'KeyboardAwareScrollView')[0];
    const content = String(scroller?.props.contentContainerClassName);
    expect(content).toContain('flex-grow');
    expect(content).toContain('gap-5');
    expect(content).toContain('pt-4');
    expect(content).toContain('pb-4');
    expect(content).not.toContain('justify-center');
    expect(content).not.toContain('pb-8');

    renderer.unmount();
  });

  it('renders the stacked brand lockup with logo, heading, and subtitle', async () => {
    const renderer = await mountLoginScreen();

    const images = findByType(renderer.root, 'Image');
    expect(images).toHaveLength(1);
    const logo = images[0];
    if (!logo) {
      throw new Error('brand logo not found');
    }
    expect(logo.props.transition).toBe(0);
    expect(logo.props.accessibilityLabel).toBe('Kilo logo');
    expect(logo.props.className).toContain('size-14');

    const hero = logo.parent;
    expect(hero?.props.className).toBe('w-full max-w-sm items-center gap-3');
    expect(hero?.props.className).not.toMatch(/\bflex-row\b/);

    const idle = findByType(renderer.root, 'IdleAuth');
    expect(idle).toHaveLength(1);
    expect(idle[0]?.props.header).toBeDefined();
    expect(idle[0]?.findAll(node => node === logo)).toHaveLength(1);

    const texts = findByType(renderer.root, 'Text');
    const heading = texts.find(node => node.props.variant === 'h3');
    expect(heading?.props.children).toBe('Welcome');
    const subtitle = texts.find(node => node.props.variant === 'muted');
    expect(subtitle?.props.className).toBe('text-center');
    expect(subtitle?.props.children).toBe('Sign in to continue to Kilo.');

    renderer.unmount();
  });

  it('tightens the brand lockup and form spacing on a compact viewport', async () => {
    windowDims.height = 640;
    safeInsets.top = 24;
    const renderer = await mountLoginScreen();

    const logo = findByType(renderer.root, 'Image')[0];
    expect(logo?.props.className).toBe('size-12');
    expect(logo?.parent?.props.className).toBe('w-full max-w-sm items-center gap-2');

    const scroller = findByType(renderer.root, 'KeyboardAwareScrollView')[0];
    const content = String(scroller?.props.contentContainerClassName);
    expect(content).toContain('gap-2');
    expect(content).not.toMatch(/\bgap-6\b/);
    expect(content).not.toMatch(/\bgap-5\b/);
    expect(content).toContain('pt-1');
    expect(content).toContain('pb-1');
    expect(content).not.toContain('pt-4');
    expect(content).not.toContain('pb-4');
    expect(content).not.toContain('pb-8');
    expect(content).not.toMatch(/\bjustify-/);

    const globe = findGlobe(renderer.root);
    const headerGutter = globe.parent?.parent;
    expect(headerGutter?.props.style).toMatchObject({ paddingTop: 24 + 4 });
    expect(headerGutter?.props.style).not.toHaveProperty('paddingEnd');
    expect(String(headerGutter?.props.className)).toContain(SCREEN_GUTTER_CLASS);
    expect(globe.parent?.props.className).toBe('w-full max-w-sm flex-row justify-end');

    const idle = findByType(renderer.root, 'IdleAuth')[0];
    expect(idle?.props.compact).toBe(true);
    expect(idle?.parent?.parent?.props.className).toBe('w-full max-w-sm gap-3');
    expect(String(idle?.parent?.parent?.props.className)).not.toContain('flex-1');
    expect(String(idle?.parent?.parent?.props.className)).not.toContain('grow');
    // The brand header reaches the one IdleAuth instance with the compact
    // lockup, so a dropped or duplicated header fails this instead of passing
    // on the fragment's mere presence.
    expect(findByType(renderer.root, 'Image')).toHaveLength(1);
    expect(idle?.findAll(node => node === logo)).toHaveLength(1);
    const compactHero = idle?.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        node.props.className === 'w-full max-w-sm items-center gap-2'
    );
    expect(compactHero).toHaveLength(1);

    renderer.unmount();
  });

  it('shows localized admissionRequired guidance when browser sign-in rejects with device_attestation_refused', async () => {
    signInWithUts.mockRejectedValueOnce(new MobileUtsError('device_attestation_refused'));
    const renderer = await mountLoginScreen();
    const idle = findByType(renderer.root, 'IdleAuth')[0];
    const start = idle?.props.start as (mode?: 'signin' | 'sso', email?: string) => Promise<void>;

    await act(async () => {
      await start('signin');
    });

    const texts = findByType(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('authErrors.admissionRequired'));

    signInWithUts.mockRejectedValueOnce(new Error('network error'));
    await act(async () => {
      await start('sso', 'user@example.com');
    });
    const fallbackTexts = findByType(renderer.root, 'Text').map(node => node.props.children);
    expect(fallbackTexts).toContain(i18n.t('login.couldNotCompleteSignIn'));

    renderer.unmount();
  });
});
