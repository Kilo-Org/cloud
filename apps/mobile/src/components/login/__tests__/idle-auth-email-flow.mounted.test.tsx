/* eslint-disable max-lines -- one suite shares the provider, keychain and issuer-adapter mocks across the landing, code and refusal cases */
/**
 * The idle screen's email sign-in, driven through the issuer adapter the hook calls.
 *
 * Every case states one adapter answer and then the screen the person sees: the
 * code step it opens, the refusal it keeps, and the control that clears it. The
 * adapter is the module boundary the hook owns (`uts-native-signin`), so a case
 * here pins the screen's behaviour without restating the issuer's wire format.
 */
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { i18n } from '@/i18n';
import type * as UtsSessionTypes from '@/lib/auth/uts-session';
import { act, TestRenderer } from '@/test/renderer';

const adapters = vi.hoisted(() => ({
  startEmail: vi.fn<(email: string) => Promise<{ withCode: boolean }>>(),
  complete: vi.fn<() => Promise<UtsSessionTypes.MobileUtsSession>>(),
}));
const authMock = vi.hoisted(() => ({ signInWithUtsSession: vi.fn() }));
// Live so a case can flip the interface direction before it renders: the email
// field's base direction is read per render from `I18nManager.isRTL`.
const rtl = vi.hoisted(() => ({ isRTL: false }));
const loginDraft = vi.hoisted(() => ({
  email: '',
  ssoRecovery: null as { email: string; ssoOrganizationId: string | undefined } | null,
}));

// The screen reads the platform, the keychain and the provider SDKs; none of them exist in a Node
// project, and this suite's subject is the email step, so each is a stand-in.
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'http://localhost:3000',
  GOOGLE_IOS_CLIENT_ID: 'ios-client-id',
  GOOGLE_WEB_CLIENT_ID: 'web-client-id',
}));
vi.mock('react-native', () => ({
  I18nManager: rtl,
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  useColorScheme: () => 'light',
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('expo-application', () => ({ nativeApplicationVersion: '1.0.4' }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo-apple-authentication', () => ({
  AppleAuthenticationButton: 'AppleAuthenticationButton',
  AppleAuthenticationButtonStyle: { WHITE: 0, BLACK: 1 },
  AppleAuthenticationButtonType: { SIGN_IN: 0 },
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
  formatFullName: vi.fn(),
  signInAsync: vi.fn(),
  isAvailableAsync: vi.fn().mockResolvedValue(false),
}));
vi.mock('@expo/app-integrity', () => ({
  isSupported: false,
  generateKeyAsync: vi.fn(),
  attestKeyAsync: vi.fn(),
  generateAssertionAsync: vi.fn(),
  prepareIntegrityTokenProviderAsync: vi.fn(),
  requestIntegrityCheckAsync: vi.fn(),
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 1 },
  digestStringAsync: vi.fn(),
  getRandomBytesAsync: vi.fn(),
}));
vi.mock('@sentry/react-native', () => ({ addBreadcrumb: vi.fn() }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => authMock }));
// The issuer adapter: each case answers `startEmail`/`complete` and the screen reacts.
vi.mock('@/lib/auth/uts-native-signin', () => ({
  startNativeEmailSignIn: adapters.startEmail,
  completeNativeSignIn: adapters.complete,
  requestNativeChallenge: vi.fn(),
  exchangeNativeCode: vi.fn(),
}));
vi.mock('@/lib/login-draft', () => ({
  beginLoginEmail: vi.fn((email: string) => {
    loginDraft.email = email;
  }),
  holdSsoRecovery: vi.fn((recovery: typeof loginDraft.ssoRecovery) => {
    loginDraft.ssoRecovery = recovery;
  }),
  readLoginDraft: vi.fn(() => ({
    email: loginDraft.email,
    ssoRecovery: loginDraft.ssoRecovery,
  })),
}));
// UI primitives render as host strings so the test can drive their props.
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/login/email-otp-form', () => ({ EmailOtpForm: 'EmailOtpForm' }));
vi.mock('@/components/login/apple-logo', () => ({ AppleLogo: 'AppleLogo' }));
vi.mock('@/components/login/google-logo', () => ({ GoogleLogo: 'GoogleLogo' }));
vi.mock('@/components/ui/icons', () => ({
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  KeyRound: 'KeyRound',
  LogOut: 'LogOut',
  Logs: 'Logs',
  Mail: 'Mail',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#14130f', mutedForeground: '#6f6a61' }),
}));

const { IdleAuth } = await import('@/components/login/idle-auth');
// Loaded after the mocks so the class the hook catches is the one these cases throw.
const { MobileUtsError } = await import('@/lib/auth/uts-error');

type R = TestRenderer.ReactTestRenderer;
type I = TestRenderer.ReactTestInstance;
type StartFn = (mode: 'signin' | 'sso', ssoEmail?: string, linkToken?: string) => Promise<void>;

const SESSION: UtsSessionTypes.MobileUtsSession = {
  key: 'synthetic-key',
  refreshToken: 'synthetic-refresh',
  subject: { userId: 'user-1', grantId: 'grant-1' },
  tokens: new Map(),
};

function findAll(root: I, type: string): I[] {
  return root.findAll(n => typeof n.type === 'string' && (n.type as string) === type);
}

function field(root: I): I {
  const found = findAll(root, 'FormField')[0];
  if (!found) {
    throw new Error('FormField not found');
  }
  return found;
}

function continueButton(root: I): I {
  const button = findAll(root, 'Button').find(
    b => (b.props.accessibilityLabel as string) === 'Continue with email'
  );
  if (!button) {
    throw new Error('Continue with email button not found');
  }
  return button;
}

/** The code step's form, re-read after every update: its props carry the refusal. */
function codeStep(root: I): I {
  const form = findAll(root, 'EmailOtpForm')[0];
  if (!form) {
    throw new Error('EmailOtpForm not found');
  }
  return form;
}

async function mount(
  props: Partial<React.ComponentProps<typeof IdleAuth>> = {}
): Promise<{ renderer: R; start: Mock<StartFn> }> {
  const start = vi.fn<StartFn>();
  const ref: { current: R | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(React.createElement(IdleAuth, { start, ...props }));
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return { renderer, start };
}

/** Types the address and settles the Continue press the person would make. */
async function submit(renderer: R, email: string): Promise<void> {
  act(() => {
    (field(renderer.root).props.onChangeText as (value: string) => void)(email);
  });
  await act(async () => {
    (continueButton(renderer.root).props.onPress as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Mounts the screen and lands on the code step with the adapter accepting the address. */
async function mountCodeStep(email = 'user@example.com'): Promise<R> {
  const { renderer } = await mount();
  await submit(renderer, email);
  return renderer;
}

beforeEach(() => {
  vi.clearAllMocks();
  rtl.isRTL = false;
  loginDraft.email = '';
  loginDraft.ssoRecovery = null;
  adapters.startEmail.mockResolvedValue({ withCode: true });
  adapters.complete.mockResolvedValue(SESSION);
});

afterEach(() => {
  vi.clearAllMocks();
  rtl.isRTL = false;
});

describe('IdleAuth email sign-in', () => {
  it('pins the email field value left to right in an RTL interface', async () => {
    rtl.isRTL = true;
    const { renderer } = await mount();

    // `ltrValueTextStyle` pins both platforms' paragraph direction (the value
    // and cursor keep LTR order) while the value stays on the label's right
    // start edge in RTL. Without the field's style prop, neither direction key
    // would be present and the value would inherit the RTL interface.
    expect(field(renderer.root).props.style).toEqual({
      direction: 'ltr',
      writingDirection: 'ltr',
      textAlign: 'right',
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('posts the typed address and opens the code step', async () => {
    const { renderer } = await mount();

    act(() => {
      (field(renderer.root).props.onChangeText as (value: string) => void)('User@Example.com ');
    });
    await act(async () => {
      (continueButton(renderer.root).props.onPress as () => void)();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(adapters.startEmail).toHaveBeenCalledExactlyOnceWith('user@example.com');
    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('submits the address from the keyboard Go key', async () => {
    const { renderer } = await mount();

    act(() => {
      (field(renderer.root).props.onChangeText as (value: string) => void)('go@example.com');
    });
    await act(async () => {
      (field(renderer.root).props.onSubmitEditing as () => void)();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('shows the empty-address error under the field and never calls the adapter', async () => {
    const { renderer } = await mount();

    await act(async () => {
      (continueButton(renderer.root).props.onPress as () => void)();
      await Promise.resolve();
    });

    // The message renders through FormField's error slot, never as a toast.
    expect(field(renderer.root).props.error).toBe(i18n.t('login.pleaseEnterEmail'));
    expect(adapters.startEmail).not.toHaveBeenCalled();
    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(0);
    const { toast } = await import('sonner-native');
    expect(toast.error).not.toHaveBeenCalled();

    act(() => {
      (field(renderer.root).props.onChangeText as (value: string) => void)('user@example.com');
    });
    expect(field(renderer.root).props.error).toBeUndefined();

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the landing and reports a generic start refusal, then advances on retry', async () => {
    adapters.startEmail.mockRejectedValueOnce(new MobileUtsError('temporarily_unavailable'));
    const { renderer } = await mount();
    const { toast } = await import('sonner-native');

    await submit(renderer, 'fail@example.com');
    expect(toast.error).toHaveBeenCalledWith(i18n.t('login.couldNotCompleteSignIn'));
    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(0);
    expect(findAll(renderer.root, 'FormField')).toHaveLength(1);

    await submit(renderer, 'fail@example.com');
    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('offers the emailed link when codes are stopped for the address', async () => {
    adapters.startEmail.mockResolvedValueOnce({ withCode: false });
    const { renderer } = await mount();

    await submit(renderer, 'stopped@example.com');

    expect(field(renderer.root).props.error).toBe(i18n.t('authErrors.emailLinkSent'));
    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(0);
    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the landing when the organization requires SSO', async () => {
    adapters.startEmail.mockRejectedValueOnce(new MobileUtsError('sso_required'));
    const { renderer } = await mount();
    const { toast } = await import('sonner-native');

    await submit(renderer, 'person@corp.example');

    // The recovery block owns the landing: no code step, and no generic toast over it.
    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(0);
    expect(findAll(renderer.root, 'FormField')).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('signs in through the session when the correct code verifies, and stays silent', async () => {
    const renderer = await mountCodeStep();
    const { announcingToast } = await import('@/lib/a11y/announcing-toast');
    const { toast } = await import('sonner-native');

    await act(async () => {
      (codeStep(renderer.root).props.onVerify as (code: string) => void)('123456');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(adapters.complete).toHaveBeenCalledTimes(1);
    expect(authMock.signInWithUtsSession).toHaveBeenCalledExactlyOnceWith(
      SESSION,
      expect.any(AbortSignal)
    );
    // A returning sign-in is not announced as a created account.
    expect(announcingToast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('keeps a rejected-code refusal inline until the person edits the code', async () => {
    const renderer = await mountCodeStep();
    adapters.complete.mockRejectedValueOnce(new MobileUtsError('invalid_code'));

    await act(async () => {
      (codeStep(renderer.root).props.onVerify as (code: string) => void)('000000');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(codeStep(renderer.root).props.error).toBe(i18n.t('authErrors.invalidCode'));
    // The copy names the resend and the other sign-in methods, so both controls render.
    expect(codeStep(renderer.root).props.recovery).toBe('options');

    act(() => {
      (codeStep(renderer.root).props.onCodeChange as () => void)();
    });
    // A wrong code is not a dead end: editing it retires the refusal and its control.
    expect(codeStep(renderer.root).props.error).toBeUndefined();
    expect(codeStep(renderer.root).props.recovery).toBeUndefined();
    act(() => {
      renderer.unmount();
    });
  });

  it('offers the other sign-in methods for an unlinked identity and keeps the refusal', async () => {
    adapters.complete.mockRejectedValueOnce(new MobileUtsError('link_required'));
    const { renderer, start } = await mount();
    await submit(renderer, 'unlinked@example.com');

    await act(async () => {
      (codeStep(renderer.root).props.onVerify as (code: string) => void)('123456');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // The identity has no account to verify: only the browser page can link it.
    expect(codeStep(renderer.root).props.error).toBe(i18n.t('authErrors.signupStepUpBack'));
    expect(codeStep(renderer.root).props.recovery).toBe('options');
    // Editing the code cannot clear a dead end this address cannot type its way out of.
    act(() => {
      (codeStep(renderer.root).props.onCodeChange as () => void)();
    });
    expect(codeStep(renderer.root).props.recovery).toBe('options');

    await act(async () => {
      (codeStep(renderer.root).props.onAlternativeSignIn as () => void)();
      await Promise.resolve();
    });
    // The browser page pre-fills the address the code step was for.
    expect(start).toHaveBeenCalledWith('signin', 'unlinked@example.com', undefined);
    act(() => {
      renderer.unmount();
    });
  });

  it.each(['email_unverified', 'method_in_use'] as const)(
    'keeps a terminal %s refusal and its other-sign-in-methods control across edits and resends',
    async code => {
      const renderer = await mountCodeStep();
      adapters.complete.mockRejectedValueOnce(new MobileUtsError(code));

      await act(async () => {
        (codeStep(renderer.root).props.onVerify as (code: string) => void)('123456');
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // On the code step an existing sign-in method is the way on: the copy names the
      // options control beside the message instead of sending the person back to email.
      const expectedMessage = i18n.t('authErrors.differentOauth');
      expect(codeStep(renderer.root).props.error).toBe(expectedMessage);
      expect(codeStep(renderer.root).props.recovery).toBe('options');

      act(() => {
        (codeStep(renderer.root).props.onCodeChange as () => void)();
      });
      expect(codeStep(renderer.root).props.error).toBe(expectedMessage);
      expect(codeStep(renderer.root).props.recovery).toBe('options');

      await act(async () => {
        await (codeStep(renderer.root).props.onResend as () => Promise<boolean>)();
      });
      expect(codeStep(renderer.root).props.error).toBe(expectedMessage);
      expect(codeStep(renderer.root).props.recovery).toBe('options');
      act(() => {
        renderer.unmount();
      });
    }
  );

  it('resends through the adapter and keeps the code step', async () => {
    const renderer = await mountCodeStep();
    const { toast } = await import('sonner-native');

    let sent: boolean | undefined = undefined;
    await act(async () => {
      sent = await (codeStep(renderer.root).props.onResend as () => Promise<boolean>)();
    });

    expect(sent).toBe(true);
    expect(adapters.startEmail).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalledWith(i18n.t('login.codeSent'));
    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('returns to a fresh landing on Back', async () => {
    const renderer = await mountCodeStep();

    act(() => {
      (codeStep(renderer.root).props.onBack as () => void)();
    });

    expect(findAll(renderer.root, 'EmailOtpForm')).toHaveLength(0);
    expect(findAll(renderer.root, 'FormField')).toHaveLength(1);
    expect(field(renderer.root).props.error).toBeUndefined();
    act(() => {
      renderer.unmount();
    });
  });

  it('does not submit an address the field cannot parse', async () => {
    const { renderer } = await mount();

    await submit(renderer, 'not-an-address');

    expect(adapters.startEmail).not.toHaveBeenCalled();
    expect(field(renderer.root).props.error).toBe(i18n.t('authErrors.invalidRequest'));
    act(() => {
      renderer.unmount();
    });
  });
});
