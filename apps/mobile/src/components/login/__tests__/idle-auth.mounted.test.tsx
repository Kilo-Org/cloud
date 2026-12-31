/* eslint-disable max-lines -- the suite owns the sign-in hierarchy contract and the legal-link touch-target audit for one screen, and the SSO-recovery, passkey, legal-link, and email-validation suites share one native-auth mock harness; splitting them would duplicate every mock in this file */
// eslint-disable-next-line import/no-nodejs-modules -- Use the compiler's compatible CommonJS export.
import { createRequire } from 'node:module';
import tailwindcss from '@tailwindcss/postcss';
import postcss from 'postcss';
import { createElement } from 'react';
import type * as NativeCSSCompiler from 'react-native-css/compiler';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LEGAL_LINK_BOX_CLASS,
  LEGAL_LINK_MIN_DP,
  LEGAL_LINK_ROW_CLASS,
  TOUCH_TARGET_DP,
} from '@/lib/a11y/tap-target';
import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { i18n } from '@/i18n';
import { holdLoginEmail, holdSsoRecovery } from '@/lib/login-draft';

import { IdleAuth } from '../idle-auth';

type StartFn = (mode: 'signin' | 'sso', ssoEmail?: string) => Promise<void>;

type SsoRecoveryFixture = { email: string; ssoOrganizationId: string | undefined } | null;

const ssoRecovery: { value: SsoRecoveryFixture } = vi.hoisted(() => ({
  value: { email: 'user@example.com', ssoOrganizationId: 'org_1' },
}));

// The native passkey module is absent in the test runtime, so the capability is
// the one input the screen reads from the client module.
const passkeySupport = vi.hoisted(() => ({ supported: true }));

// Which provider controls the screen renders: Apple availability and the
// Google client ID both come from outside the component.
const providers = vi.hoisted(() => ({ appleAvailable: false, googleConfigured: false }));

// A test can hold Apple's availability check open so the late capability flip
// lands after the tall layout has already measured the group.
const appleAuth = vi.hoisted(() => ({ pending: null as Promise<boolean> | null }));

// What the screen reads from the hook: a fixed result object plus the one piece
// of state the busy treatment depends on.
const nativeAuth = vi.hoisted(() => ({
  busy: undefined as 'apple' | 'otp-send' | 'passkey' | undefined,
  emailErrorKey: undefined as 'authErrors.invalidRequest' | 'authErrors.invalidEmail' | undefined,
  clearEmailError: vi.fn(),
  requestEmailCode: vi.fn(),
  signInWithApple: vi.fn(),
  signInWithPasskey: vi.fn(),
}));

// Live so a case can flip the interface direction before it renders: the
// directional chevron picks its glyph from `I18nManager.isRTL` on every render.
const i18nManager = vi.hoisted(() => ({ isRTL: false }));

vi.mock('@/lib/auth/passkey-client', () => ({
  passkeysSupported: () => passkeySupport.supported,
}));

vi.mock('@/lib/auth/use-native-auth', () => ({
  useNativeAuth: () => ({
    busy: nativeAuth.busy,
    emailErrorKey: nativeAuth.emailErrorKey,
    clearEmailError: nativeAuth.clearEmailError,
    googleConfigured: providers.googleConfigured,
    signInWithApple: nativeAuth.signInWithApple,
    signInWithGoogle: vi.fn(),
    signInWithPasskey: nativeAuth.signInWithPasskey,
    requestEmailCode: nativeAuth.requestEmailCode,
    verifyEmailCode: vi.fn(),
    ssoRecovery: ssoRecovery.value,
    clearSsoRecovery: vi.fn(),
    handleSsoError: vi.fn(),
    pendingLinkFailure: undefined,
    clearPendingLinkFailure: vi.fn(),
  }),
}));

vi.mock('@/lib/login-draft', () => ({
  beginLoginEmail: vi.fn(),
  holdLoginEmail: vi.fn(),
  holdSsoRecovery: vi.fn(),
}));

vi.mock('expo-apple-authentication', () => ({
  isAvailableAsync: vi.fn(async () => {
    if (appleAuth.pending) {
      return appleAuth.pending;
    }
    await Promise.resolve();
    return providers.appleAvailable;
  }),
}));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: i18nManager,
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  useColorScheme: () => 'light',
  View: 'View',
}));

vi.mock('sonner-native', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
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

const mockedPush = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: mockedPush }),
}));

// The real hook pulls expo-router, which the mounted project cannot load.
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#14130f', mutedForeground: '#6f6a61' }),
}));

const { compile } = createRequire(import.meta.url)(
  'react-native-css/compiler'
) as typeof NativeCSSCompiler;

type R = TestRenderer.ReactTestRenderer;
type I = TestRenderer.ReactTestInstance;
const renderers: R[] = [];

afterEach(() => {
  i18nManager.isRTL = false;
  act(() => {
    for (const renderer of renderers.splice(0)) {
      renderer.unmount();
    }
  });
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

async function mountIdleAuth(
  start: StartFn,
  onSignInStart?: () => void,
  props: Partial<Parameters<typeof IdleAuth>[0]> = {}
): Promise<R> {
  const ref: { current: R | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(IdleAuth, { ...props, start, onSignInStart }));
    await Promise.resolve();
  });
  const r = ref.current;
  if (!r) {
    throw new Error('renderer was not created');
  }
  renderers.push(r);
  return r;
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

function findButton(root: I, label: string): I {
  const buttons = root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Button');
  const btn = buttons.find(b => (b.props.accessibilityLabel as string) === label);
  if (!btn) {
    throw new Error(`button "${label}" not found`);
  }
  return btn;
}

/**
 * The block that reports the action under the landing view's email field, so
 * the login shell reserves what the keyboard actually covers there.
 */
function belowFieldBlock(root: I): I {
  const field = root.findByType('FormField');
  const siblings = field.parent?.children ?? [];
  const next = siblings[siblings.indexOf(field) + 1];
  if (next === undefined || typeof next === 'string' || next.props.onLayout === undefined) {
    throw new Error('no measured block follows the email field');
  }
  return next;
}

function linkPressables(root: I): I[] {
  return root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Pressable' &&
      n.props.accessibilityRole === 'link'
  );
}

function findLink(root: I, label: string): I {
  const links = linkPressables(root).filter(link => link.props.accessibilityLabel === label);
  const link = links[0];
  if (!link || links.length !== 1) {
    throw new Error(`link "${label}" found ${links.length} times, expected once`);
  }
  return link;
}

/** The single naturally wrapping consent caption. */
function legalCaption(root: I): I {
  const captions = root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Text' &&
      n.props.variant === 'muted' &&
      String(n.props.className).includes('text-center')
  );
  const caption = captions[0];
  if (!caption || captions.length !== 1) {
    throw new Error(`legal caption found ${captions.length} times, expected once`);
  }
  return caption;
}

/**
 * The consent lead-in: one Text node whose copy the catalog owns, so doubled
 * spaces or punctuation drift show up here without measuring pixels.
 */
function legalSentence(root: I): string {
  return String(legalCaption(root).props.children);
}

/** The centered wrapping row holding the two standalone legal links. */
function legalLinkRow(root: I): I {
  return root.find(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'View' &&
      String(n.props.className).includes(LEGAL_LINK_ROW_CLASS)
  );
}

function mainColumn(root: I, className = 'grow gap-6'): I {
  const columns = root.findAll(
    n =>
      typeof n.type === 'string' && (n.type as string) === 'View' && n.props.className === className
  );
  expect(columns).toHaveLength(1);
  return columns[0] as I;
}

function viewByClassName(root: I, className: string): I {
  const views = root.findAll(
    n =>
      typeof n.type === 'string' && (n.type as string) === 'View' && n.props.className === className
  );
  expect(views).toHaveLength(1);
  return views[0] as I;
}

function compactFooterColumn(root: I): I {
  const footer = legalCaption(root).parent;
  if (!footer || typeof footer.parent === 'string' || !footer.parent) {
    throw new Error('expected the legal footer parent column');
  }
  return footer.parent;
}

function directViewChildren(node: I): I[] {
  return node.children.filter(
    (child): child is I => typeof child !== 'string' && (child.type as string) === 'View'
  );
}

type GroupLayoutEvent = { nativeEvent: { layout: { y: number; height: number } } };

/** Reports the tall sign-in group's measured layout frame, as native layout does. */
function reportGroupLayout(root: I, layout: { y: number; height: number }): void {
  const centered = directViewChildren(mainColumn(root))[0];
  if (!centered) {
    throw new Error('expected the tall sign-in wrapper');
  }
  const group = directViewChildren(centered)[0];
  if (!group) {
    throw new Error('expected the tall sign-in group');
  }
  act(() => {
    (group.props.onLayout as (event: GroupLayoutEvent) => void)({
      nativeEvent: { layout },
    });
  });
}

/** The box a control's className declares, in dp: its own height and width. */
function boxDp(className: string): { width: number; height: number } {
  const size = (axis: 'h' | 'w'): number => {
    const pattern = new RegExp(`^(?:min-)?${axis}-\\[(\\d+(?:\\.\\d+)?)px\\]$`);
    for (const part of className.split(/\s+/)) {
      const match = pattern.exec(part);
      if (match?.[1]) {
        return Number(match[1]);
      }
    }
    throw new Error(`no ${axis} size class in "${className}"`);
  };
  return { width: size('w'), height: size('h') };
}

/** The label Text inside a provider Button, whichever icon sits beside it. */
function labelText(button: I): I {
  return button.find(n => typeof n.type === 'string' && (n.type as string) === 'Text');
}

/** The compiled declarations of an arbitrary className, through the app's pipeline. */
async function compiledDeclarations(classes: string) {
  const { css } = await postcss([tailwindcss()]).process(
    `@reference "../../../global.css"; .target { @apply ${classes}; }`,
    { from: import.meta.filename }
  );
  return (
    compile(css, { inlineVariables: false })
      .stylesheet()
      .s?.find(([name]) => name === 'target')?.[1]
      .flatMap(rule => rule.d ?? []) ?? []
  );
}

/** The numeric value of one compiled declaration, through the app's pipeline. */
async function compiledNumber(classes: string, property: string): Promise<number | undefined> {
  for (const declaration of await compiledDeclarations(classes)) {
    if (!Array.isArray(declaration)) {
      const plain = declaration as Record<string, unknown>;
      if (property in plain) {
        return plain[property] as number;
      }
    }
  }
  return undefined;
}

/** A Button that uses the default (brand-filled) variant is a primary action. */
function filledPrimaryLabels(root: I): (string | undefined)[] {
  return root
    .findAll(n => typeof n.type === 'string' && (n.type as string) === 'Button')
    .filter(b => b.props.variant === undefined || b.props.variant === 'default')
    .map(b => b.props.accessibilityLabel as string | undefined);
}

/** Every provider control the sign-in screen renders: Apple, Google and the passkey. */
function providerRows(root: I): I[] {
  return ['Sign in with Apple', 'Sign in with Google', 'Sign in with a passkey'].map(label =>
    findButton(root, label)
  );
}

// Provider controls are opt-in per test; the file default is the plain
// email-only form every other suite renders.
beforeEach(() => {
  providers.appleAvailable = false;
  providers.googleConfigured = false;
  appleAuth.pending = null;
  vi.mocked(holdLoginEmail).mockClear();
  vi.mocked(holdSsoRecovery).mockClear();
});

describe('IdleAuth draft synchronization', () => {
  it('does not seed or clear drafts on mount without a banner', async () => {
    ssoRecovery.value = null;
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, {
      initialEmail: 'restored@example.com',
    });

    expect(holdLoginEmail).not.toHaveBeenCalled();
    expect(holdSsoRecovery).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('clears the draft once a displayed recovery banner is dismissed', async () => {
    ssoRecovery.value = { email: 'user@example.com', ssoOrganizationId: 'org_1' };
    const start = vi.fn<StartFn>();
    const renderer = await mountIdleAuth(start);
    expect(holdSsoRecovery).toHaveBeenCalledWith({
      email: 'user@example.com',
      ssoOrganizationId: 'org_1',
    });

    ssoRecovery.value = null;
    act(() => {
      renderer.update(createElement(IdleAuth, { start }));
    });
    expect(holdSsoRecovery).toHaveBeenLastCalledWith(null);
    act(() => {
      renderer.unmount();
    });
  });
});

describe('IdleAuth provider chrome parity', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    nativeAuth.signInWithApple.mockClear();
    passkeySupport.supported = true;
    providers.appleAvailable = true;
    providers.googleConfigured = true;
  });

  it('renders Apple, Google and the passkey with one outlined style', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const apple = findButton(renderer.root, 'Sign in with Apple');
    const google = findButton(renderer.root, 'Sign in with Google');
    const passkey = findButton(renderer.root, 'Sign in with a passkey');

    // One variant and size mean one border, fill, radius, height and label role
    // across the three. The native AppleAuthenticationButton drew its own
    // darker, thicker border, so Apple now renders the app's own outline
    // Button like its two siblings.
    for (const button of [apple, google, passkey]) {
      const classes = String(button.props.className);
      expect(button.props.variant).toBe('outline');
      expect(button.props.size).toBe('lg');
      expect(classes).toContain('w-full');
      expect(classes).not.toContain('border-neutral-300');
      expect(classes).not.toContain('dark:border-neutral-700');
      // Provider rows inherit the outline Button's shared `border-input`
      // control boundary and `bg-card`/`dark:bg-secondary` surface, matching
      // the email FormField and sibling pending-link outline buttons.
      expect(classes).toBe('w-full');
      for (const override of ['border-border', 'bg-secondary-fill', 'dark:bg-secondary-fill']) {
        expect(classes.split(/\s+/)).not.toContain(override);
      }
    }
    expect(apple.props.className).toBe(google.props.className);
    expect(apple.props.className).toBe(passkey.props.className);

    // Apple's HIG mark replaces the native chrome, drawn inside the button.
    expect(apple.findByType('AppleLogo')).toBeTruthy();

    // Continue keeps the primary Button role even while empty; its
    // disabled-primary fill keeps it quieter than the provider controls
    // while staying legible against the background without changing the
    // control's semantic variant.
    expect(filledPrimaryLabels(renderer.root)).toEqual(['Continue with email']);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps unified resting surfaces across login controls', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const apple = findButton(renderer.root, 'Sign in with Apple');
    const field = renderer.root.findByType('FormField');
    const more = findButton(renderer.root, 'More sign-in options');

    // The outline Button paints bg-card in light mode and dark:bg-secondary in
    // dark mode; the provider rows inherit that shared surface and border-input
    // boundary so every control on the screen speaks one Focus surface grammar.
    expect(apple.props.variant).toBe('outline');
    const providerClasses = String(apple.props.className).split(/\s+/);
    expect(providerClasses).not.toContain('border-border');
    expect(providerClasses).not.toContain('bg-secondary-fill');
    expect(providerClasses).not.toContain('dark:bg-secondary-fill');
    for (const fill of ['bg-card', 'bg-secondary', 'bg-muted', 'bg-transparent']) {
      expect(providerClasses).not.toContain(fill);
    }
    const fieldClasses = String(field.props.className).split(/\s+/);
    expect(fieldClasses).toEqual(expect.arrayContaining(['bg-card', 'dark:bg-secondary']));
    expect(String(findButton(renderer.root, 'Continue with email').props.className)).toContain(
      'bg-muted'
    );
    expect(String(more.props.className).split(/\s+/)).toContain('bg-transparent');
    expect(String(more.props.className).split(/\s+/)).not.toContain('bg-secondary');

    act(() => {
      renderer.unmount();
    });
  });

  it('draws the provider mark inside each row ahead of its label', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    // The three provider rows read as one group: each is the shared outline
    // Button holding its mark beside the label, and the busy state is the
    // button's own spinner rather than a slot the row reserves.
    const rows = providerRows(renderer.root);
    expect(rows.map(row => row.children.find(child => typeof child !== 'string')?.type)).toEqual([
      'AppleLogo',
      'GoogleLogo',
      'KeyRound',
    ]);
    for (const row of rows) {
      expect(labelText(row).props.children).toBe(row.props.accessibilityLabel);
    }

    act(() => {
      renderer.unmount();
    });
  });

  it('labels the Apple row from the app catalog, not the device language', async () => {
    await i18n.changeLanguage('de');
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    // Apple's native control titles itself in the device language, which left
    // English "Sign in with Apple" beside the translated Google row. The Apple
    // row must use the catalog like every other control on the screen.
    expect(texts(renderer.root)).toContain('Mit Apple anmelden');
    expect(texts(renderer.root)).not.toContain('Sign in with Apple');
    expect(
      renderer.root.findAll(
        n => typeof n.type === 'string' && (n.type as string) === 'AppleAuthenticationButton'
      )
    ).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('signs in with Apple through the hook handler', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const apple = findButton(renderer.root, 'Sign in with Apple');
    act(() => {
      (apple.props.onPress as () => void)();
    });

    expect(nativeAuth.signInWithApple).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the empty Continue composed without Apple sign-in', async () => {
    providers.appleAvailable = false;
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    expect(() => findButton(renderer.root, 'Sign in with Apple')).toThrow(
      'button "Sign in with Apple" not found'
    );
    expect(filledPrimaryLabels(renderer.root)).toEqual(['Continue with email']);
    expect(findButton(renderer.root, 'Continue with email').props.variant).toBe('default');

    act(() => {
      renderer.unmount();
    });
  });
});

describe('IdleAuth text action affordance', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    passkeySupport.supported = false;
    providers.appleAvailable = false;
    providers.googleConfigured = false;
  });

  it('draws "More sign-in options" as a borderless disclosure with a direction-aware chevron', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const more = findButton(renderer.root, 'More sign-in options');

    // The borderless transparent surface and chevron give the disclosure a
    // tappable affordance without an underline that clips Arabic diacritics,
    // while the secondary ink keeps it behind the primary Continue action and
    // distinct from the bordered provider rows. Button's default size supplies
    // the 44px minimum height.
    expect(more.props.variant).toBe('ghost');
    const moreClasses = String(more.props.className).split(/\s+/);
    expect(moreClasses).toEqual(expect.arrayContaining(['bg-transparent', 'active:opacity-80']));
    expect(moreClasses).not.toContain('border');
    expect(moreClasses).not.toContain('border-neutral-300');
    expect(moreClasses).not.toContain('dark:border-neutral-700');
    expect(String(more.props.className).split(/\s+/)).not.toContain('bg-secondary');
    expect(String(more.props.className).split(/\s+/)).toContain('mt-2');
    const label = more.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Text')[0];
    const labelClass = String(label?.props.className);
    expect(labelClass).toContain('text-ink2');
    expect(labelClass).not.toContain('underline');
    expect(labelClass).not.toMatch(/(?:^|\s)text-primary(?:\s|$)/);
    expect(more.findAll(n => Object.is(n.type, 'ChevronRight'))).toHaveLength(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('mirrors the "More sign-in options" chevron in an RTL interface', async () => {
    i18nManager.isRTL = true;
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const more = findButton(renderer.root, 'More sign-in options');

    expect(String(more.props.className)).toContain('bg-transparent');
    expect(more.findAll(n => Object.is(n.type, 'ChevronLeft'))).toHaveLength(1);
    expect(more.findAll(n => Object.is(n.type, 'ChevronRight'))).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('carries the typed address into the browser sign-in from More sign-in options', async () => {
    const start = vi.fn<StartFn>().mockResolvedValue(undefined);
    const renderer = await mountIdleAuth(start);

    act(() => {
      (renderer.root.findByType('FormField').props.onChangeText as (value: string) => void)(
        'typed@example.com'
      );
    });
    await act(async () => {
      (findButton(renderer.root, 'More sign-in options').props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(start).toHaveBeenCalledExactlyOnceWith('signin', 'typed@example.com', undefined);
    act(() => {
      renderer.unmount();
    });
  });
});

describe('IdleAuth SSO recovery', () => {
  beforeEach(() => {
    ssoRecovery.value = { email: 'user@example.com', ssoOrganizationId: 'org_1' };
    nativeAuth.busy = undefined;
    passkeySupport.supported = true;
  });

  it('shows the recovery copy and forwards the SSO start', async () => {
    const start = vi.fn<StartFn>();
    const renderer = await mountIdleAuth(start);

    expect(texts(renderer.root)).toContain('Your organization uses single sign-on.');

    const btn = findButton(renderer.root, 'Continue with SSO');
    await act(async () => {
      await Promise.resolve();
      (btn.props.onPress as () => void)();
    });

    // Without a pending link the browser start carries no link token.
    expect(start).toHaveBeenCalledWith('sso', 'user@example.com', undefined);
  });

  it('moves the SSO busy spinner inside its primary Button', async () => {
    const deferred: { resolve: () => void } = { resolve: () => undefined };
    const pending = new Promise<void>(resolve => {
      deferred.resolve = resolve;
    });
    const start = vi.fn<StartFn>(async () => {
      await pending;
    });
    const renderer = await mountIdleAuth(start);

    const idle = findButton(renderer.root, 'Continue with SSO');
    expect(idle.props.loading).not.toBe(true);

    act(() => {
      (idle.props.onPress as () => void)();
    });

    const busy = findButton(renderer.root, 'Continue with SSO');
    expect(busy.props.loading).toBe(true);
    expect(busy.props.disabled).toBe(true);
    // The busy spinner belongs to Button; the screen adds none of its own.
    expect(busy.findAllByType('ActivityIndicator')).toHaveLength(0);

    await act(async () => {
      deferred.resolve();
      await pending;
    });
  });
});

describe('IdleAuth passkey control', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    passkeySupport.supported = true;
    nativeAuth.busy = undefined;
    nativeAuth.signInWithPasskey.mockClear();
  });

  it('offers the passkey button above the email field', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const btn = findButton(renderer.root, 'Sign in with a passkey');
    expect(btn.props.variant).toBe('outline');
    expect(btn.props.size).toBe('lg');

    const order = renderer.root
      .findAll(n => typeof n.type === 'string' && ['Button', 'FormField'].includes(n.type))
      .map(n => n.props.accessibilityLabel ?? n.props.label);

    expect(order).toEqual([
      'Sign in with a passkey',
      'Email address',
      'Continue with email',
      'More sign-in options',
    ]);
  });

  it('starts the passkey ceremony on press', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const btn = findButton(renderer.root, 'Sign in with a passkey');
    act(() => {
      (btn.props.onPress as () => void)();
    });

    expect(nativeAuth.signInWithPasskey).toHaveBeenCalledTimes(1);
  });

  it('shows the busy treatment while the ceremony runs', async () => {
    nativeAuth.busy = 'passkey';
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const btn = findButton(renderer.root, 'Sign in with a passkey');
    expect(btn.props.disabled).toBe(true);
    // Button owns the busy spinner (from `loading`), so the row adds no
    // indicator of its own.
    expect(btn.props.loading).toBe(true);
    expect(
      btn.findAll(n => typeof n.type === 'string' && (n.type as string) === 'ActivityIndicator')
    ).toHaveLength(0);
  });

  it('renders no passkey control without the native module', async () => {
    passkeySupport.supported = false;
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    expect(() => findButton(renderer.root, 'Sign in with a passkey')).toThrow(
      'button "Sign in with a passkey" not found'
    );
    expect(texts(renderer.root)).not.toContain('Sign in with a passkey');
    // The other ways in are untouched.
    expect(findButton(renderer.root, 'Continue with email')).toBeTruthy();
  });

  // The reported capture: the Arabic passkey label ("تسجيل الدخول بمفتاح
  // المرور") wrapped onto two lines and made the passkey button visibly taller
  // than the single-line Google button directly above it. Both provider rows
  // are the shared Button, so one button anatomy keeps them at one height.
  it.each(['ar', 'en'])('keeps both provider rows on one line in %s', async language => {
    providers.googleConfigured = true;
    passkeySupport.supported = true;
    await i18n.changeLanguage(language);

    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const copies = [i18n.t('login.signInWithGoogle'), i18n.t('login.signInWithPasskey')];
    const buttons = copies.map(copy => renderer.root.findByProps({ accessibilityLabel: copy }));

    for (const [index, copy] of copies.entries()) {
      const button = buttons[index];
      // The row itself must not wrap: a wrapping row moves the label onto a
      // second line and grows the button again.
      expect(String(button?.props.className)).not.toContain('flex-wrap');
      // One button class across the two rows keeps their heights matched.
      expect(button?.props.className).toBe(buttons[0]?.props.className);
      // The full label stays the control's accessible name.
      expect(button?.props.accessibilityLabel).toBe(copy);
      expect(labelText(button as I).props.children).toBe(copy);
    }

    await i18n.changeLanguage('en');
  });
});
describe('IdleAuth provider label layout', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    passkeySupport.supported = true;
    providers.appleAvailable = false;
    providers.googleConfigured = true;
  });

  it('keeps every provider label on one line and scalable', async () => {
    // The Apple row is a provider row too: left on wrapping chrome it would let
    // its label take a second flex line and grow taller than the two siblings
    // it is drawn to match.
    providers.appleAvailable = true;
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const rows = providerRows(renderer.root);
    for (const button of rows) {
      expect(String(button.props.className).split(/\s+/)).not.toContain('flex-wrap');

      const label = labelText(button);
      // Larger accessibility text may still wrap naturally; never hide part of
      // the copy and never disable native font scaling.
      expect(label.props.numberOfLines).toBeUndefined();
      expect(label.props.adjustsFontSizeToFit).toBeUndefined();
      expect(label.props.ellipsizeMode).toBeUndefined();
      expect(label.props.allowFontScaling).not.toBe(false);
    }

    // The three provider controls carry one button class, so none of them can
    // drift onto its own chrome.
    expect(String(rows[0]?.props.className)).toBe(String(rows[1]?.props.className));
    expect(String(rows[0]?.props.className)).toBe(String(rows[2]?.props.className));

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the passkey row identical while the ceremony runs', async () => {
    const idle = await mountIdleAuth(vi.fn<StartFn>());
    const idleButton = findButton(idle.root, 'Sign in with a passkey');
    const idleClasses = String(idleButton.props.className);
    const idleLabel = String(labelText(idleButton).props.children);
    act(() => {
      idle.unmount();
    });

    nativeAuth.busy = 'passkey';
    const busy = await mountIdleAuth(vi.fn<StartFn>());
    const busyButton = findButton(busy.root, 'Sign in with a passkey');
    // Button owns the busy spinner (from `loading`), so the row adds no
    // indicator of its own and its chrome and copy stay unchanged.
    expect(busyButton.props.loading).toBe(true);
    expect(String(busyButton.props.className)).toBe(idleClasses);
    expect(String(labelText(busyButton).props.children)).toBe(idleLabel);

    act(() => {
      busy.unmount();
    });
  });

  it('keeps the Apple row identical while the request runs', async () => {
    providers.appleAvailable = true;
    const idle = await mountIdleAuth(vi.fn<StartFn>());
    const idleButton = findButton(idle.root, 'Sign in with Apple');
    const idleClasses = String(idleButton.props.className);
    act(() => {
      idle.unmount();
    });

    nativeAuth.busy = 'apple';
    const busy = await mountIdleAuth(vi.fn<StartFn>());
    const busyButton = findButton(busy.root, 'Sign in with Apple');
    // The button's own spinner replaces nothing the row sized, so the label and
    // the chrome do not move while the request runs.
    expect(busyButton.props.loading).toBe(true);
    expect(String(busyButton.props.className)).toBe(idleClasses);
    expect(String(labelText(busyButton).props.children)).toBe(busyButton.props.accessibilityLabel);

    act(() => {
      busy.unmount();
    });
  });
});
describe('IdleAuth new-attempt notification', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    nativeAuth.emailErrorKey = undefined;
    nativeAuth.signInWithApple.mockClear();
    nativeAuth.signInWithPasskey.mockClear();
    nativeAuth.requestEmailCode.mockReset();
    passkeySupport.supported = true;
    providers.appleAvailable = false;
    providers.googleConfigured = false;
  });

  it('notifies at the start of an email sign-in attempt', async () => {
    nativeAuth.requestEmailCode.mockResolvedValue(true);
    const onSignInStart = vi.fn<() => void>();
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), onSignInStart);

    await act(async () => {
      (findButton(renderer.root, 'Continue with email').props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(onSignInStart).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('notifies when a provider sign-in starts', async () => {
    providers.appleAvailable = true;
    const onSignInStart = vi.fn<() => void>();
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), onSignInStart);

    act(() => {
      (findButton(renderer.root, 'Sign in with Apple').props.onPress as () => void)();
    });

    expect(onSignInStart).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('notifies when the passkey ceremony starts', async () => {
    const onSignInStart = vi.fn<() => void>();
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), onSignInStart);

    act(() => {
      (findButton(renderer.root, 'Sign in with a passkey').props.onPress as () => void)();
    });

    expect(onSignInStart).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });
});

describe('IdleAuth email continue emphasis', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    passkeySupport.supported = false;
    providers.appleAvailable = false;
    providers.googleConfigured = false;
  });

  it('recedes Continue onto the muted surface until an address is entered', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const field = renderer.root.findByType('FormField');

    // The field stays uncontrolled: the ref owns the value, and `hasEmail` only
    // derives the button's emphasis.
    expect(field.props.value).toBeUndefined();
    expect(field.props.defaultValue).toBeUndefined();

    const empty = findButton(renderer.root, 'Continue with email');
    expect(empty.props.variant).toBe('default');
    expect(empty.props.size).toBe('lg');
    expect(empty.props.disabled).toBe(false);
    expect(empty.props.className).toBe('bg-muted shadow-none');
    expect(String(labelText(empty).props.className)).toBe('text-muted-foreground');

    act(() => {
      (field.props.onChangeText as (value: string) => void)('   ');
    });
    const whitespace = findButton(renderer.root, 'Continue with email');
    expect(whitespace.props.variant).toBe('default');
    expect(whitespace.props.size).toBe('lg');
    expect(whitespace.props.className).toBe('bg-muted shadow-none');
    expect(String(labelText(whitespace).props.className)).toBe('text-muted-foreground');

    act(() => {
      (field.props.onChangeText as (value: string) => void)('user@example.com');
    });
    const populated = findButton(renderer.root, 'Continue with email');
    expect(populated.props.variant).toBe('default');
    expect(populated.props.size).toBe('lg');
    expect(populated.props.className).toBeUndefined();
    expect(labelText(populated).props.className).toBeUndefined();

    act(() => {
      (field.props.onChangeText as (value: string) => void)('');
    });
    const cleared = findButton(renderer.root, 'Continue with email');
    expect(cleared.props.variant).toBe('default');
    expect(cleared.props.size).toBe('lg');
    expect(cleared.props.className).toBe('bg-muted shadow-none');
    expect(String(labelText(cleared).props.className)).toBe('text-muted-foreground');

    act(() => {
      renderer.unmount();
    });
  });

  it('promotes Continue when an email draft is restored into the field', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, {
      initialEmail: 'draft@example.com',
    });

    const field = renderer.root.findByType('FormField');
    expect(field.props.value).toBeUndefined();
    expect(field.props.defaultValue).toBe('draft@example.com');
    const continueButton = findButton(renderer.root, 'Continue with email');
    expect(continueButton.props.variant).toBe('default');
    expect(continueButton.props.className).toBeUndefined();
    expect(labelText(continueButton).props.className).toBeUndefined();

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the empty Continue on the muted surface when another action disables it', async () => {
    nativeAuth.busy = 'passkey';
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const button = findButton(renderer.root, 'Continue with email');
    expect(button.props.variant).toBe('default');
    expect(button.props.disabled).toBe(true);
    expect(button.props.className).toBe('bg-muted shadow-none');
    const label = button.find(n => typeof n.type === 'string' && (n.type as string) === 'Text');
    expect(String(label.props.className)).toBe('text-muted-foreground');

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps Continue primary while an OTP send is in flight even with an empty field', async () => {
    nativeAuth.busy = 'otp-send';
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const button = findButton(renderer.root, 'Continue with email');
    expect(button.props.variant).toBe('default');
    expect(button.props.size).toBe('lg');
    expect(button.props.className).toBeUndefined();
    expect(button.props.disabled).toBe(true);
    expect(button.props.loading).toBe(true);
    expect(labelText(button).props.className).toBeUndefined();

    act(() => {
      renderer.unmount();
    });
  });
});

describe('IdleAuth email continue copy', () => {
  it('shows a Continue button with email accessibility', async () => {
    const start = vi.fn<StartFn>();
    const renderer = await mountIdleAuth(start);

    expect(texts(renderer.root)).toContain('Continue');
    expect(texts(renderer.root)).not.toContain('Sign in or create an account');

    const btn = findButton(renderer.root, 'Continue with email');
    expect(btn).toBeTruthy();
  });

  it('shows the Terms and Privacy Policy line', async () => {
    const start = vi.fn<StartFn>();
    const renderer = await mountIdleAuth(start);

    expect(texts(renderer.root)).toContain('Terms of Service');
    expect(texts(renderer.root)).toContain('Privacy Policy');
  });

  it('names each legal document once, only on its own link', async () => {
    const start = vi.fn<StartFn>();
    const renderer = await mountIdleAuth(start);

    const caption = legalSentence(renderer.root);
    expect(caption).toBe('By continuing, you agree to:');
    expect(caption).not.toContain('Terms of Service');
    expect(caption).not.toContain('Privacy Policy');
    expect(linkPressables(renderer.root).map(link => link.props.accessibilityLabel)).toEqual([
      'Terms of Service',
      'Privacy Policy',
    ]);

    const shown = texts(renderer.root);
    expect(shown.filter(text => text === 'Terms of Service')).toHaveLength(1);
    expect(shown.filter(text => text === 'Privacy Policy')).toHaveLength(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('offers each legal link as its own full-size pressable target', async () => {
    const start = vi.fn<StartFn>();
    const renderer = await mountIdleAuth(start);

    const links = linkPressables(renderer.root);
    expect(links.map(link => link.props.accessibilityLabel)).toEqual([
      'Terms of Service',
      'Privacy Policy',
    ]);

    const [minHeight, minWidth] = await Promise.all([
      compiledNumber(LEGAL_LINK_BOX_CLASS, 'minHeight'),
      compiledNumber(LEGAL_LINK_BOX_CLASS, 'minWidth'),
    ]);
    expect(minHeight).toBeGreaterThanOrEqual(LEGAL_LINK_MIN_DP);
    expect(minWidth).toBeGreaterThanOrEqual(LEGAL_LINK_MIN_DP);
    expect(minHeight).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    expect(minWidth).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);

    for (const link of links) {
      const className = String(link.props.className);
      expect(link.props.accessibilityRole).toBe('link');
      // A real control-sized node: no hitSlop or negative margin reaching into
      // the Continue or More sign-in options gutters.
      expect(link.props.hitSlop).toBeUndefined();
      expect(className).not.toMatch(/(?:^|\s)-m[xy]?-/);
      expect(className).toContain(LEGAL_LINK_BOX_CLASS);
      expect(className).toContain('active:opacity-70');
      const box = boxDp(className);
      expect(box.width).toBeGreaterThanOrEqual(LEGAL_LINK_MIN_DP);
      expect(box.height).toBeGreaterThanOrEqual(LEGAL_LINK_MIN_DP);
      // The visible label and the accessible label name the same document.
      const labels = link
        .findAll(n => typeof n.type === 'string' && (n.type as string) === 'Text')
        .map(n => n.props.children);
      expect(labels).toEqual([link.props.accessibilityLabel]);
    }

    // The caption is a lead-in only; the document names live on the links.
    expect(legalSentence(renderer.root)).toBe('By continuing, you agree to:');

    act(() => {
      renderer.unmount();
    });
  });

  it('separates the legal links with a decorative dot hidden from assistive technology', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const row = legalLinkRow(renderer.root);
    const dots = row.findAll(
      n => typeof n.type === 'string' && (n.type as string) === 'Text' && n.props.children === '·'
    );
    expect(dots).toHaveLength(1);
    const dot = dots[0];
    if (!dot) {
      throw new Error('expected a decorative separator in the legal link row');
    }
    expect(dot.props.accessible).toBe(false);
    expect(dot.props.importantForAccessibility).toBe('no');
    expect(dot.props.accessibilityElementsHidden).toBeUndefined();

    const children = row.children.filter((child): child is I => typeof child !== 'string');
    expect(children.map(child => child.type)).toEqual(['Pressable', 'Text', 'Pressable']);
    expect(children[1]).toBe(dot);

    act(() => {
      renderer.unmount();
    });
  });

  it('opens Terms and Privacy Policy in their native screens', async () => {
    const start = vi.fn<StartFn>();
    mockedPush.mockClear();
    const renderer = await mountIdleAuth(start);

    const terms = findLink(renderer.root, 'Terms of Service');
    act(() => {
      (terms.props.onPress as () => void)();
    });
    expect(mockedPush).toHaveBeenCalledWith({
      pathname: '/(auth)/legal/[document]',
      params: { document: 'terms' },
    });

    const privacy = findLink(renderer.root, 'Privacy Policy');
    act(() => {
      (privacy.props.onPress as () => void)();
    });
    expect(mockedPush).toHaveBeenCalledWith({
      pathname: '/(auth)/legal/[document]',
      params: { document: 'privacy' },
    });
  });

  it('renders the lead-in in one caption and exposes both links directly in order', async () => {
    const start = vi.fn<StartFn>();
    const renderer = await mountIdleAuth(start);

    const caption = legalCaption(renderer.root);
    expect(caption.props.variant).toBe('muted');
    expect(String(caption.props.className)).toBe('text-center');
    expect(caption.props.children).toBe('By continuing, you agree to:');

    // No hidden wrapper and no custom accessibility actions: the caption reads
    // as a paragraph and each link is its own focusable control in reading
    // order, below the caption.
    expect(
      renderer.root.findAll(n => n.props.importantForAccessibility === 'no-hide-descendants')
    ).toHaveLength(0);
    expect(
      renderer.root.findAll(n => n.props.accessibilityElementsHidden !== undefined)
    ).toHaveLength(0);
    expect(renderer.root.findAll(n => n.props.accessibilityActions !== undefined)).toHaveLength(0);

    const links = linkPressables(renderer.root);
    for (const link of links) {
      expect(link.props.importantForAccessibility).toBeUndefined();
      expect(link.props.accessibilityElementsHidden).toBeUndefined();
      expect(link.props.accessibilityActions).toBeUndefined();
    }
    const order = renderer.root.findAll(n => n === caption || links.includes(n));
    expect(order).toEqual([caption, ...links]);

    act(() => {
      renderer.unmount();
    });
  });
});

describe('IdleAuth email validation layout', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    nativeAuth.emailErrorKey = undefined;
    nativeAuth.clearEmailError.mockClear();
    nativeAuth.requestEmailCode.mockReset();
  });

  it('keeps validation in the field before an enabled Continue, then accepts a correction', async () => {
    nativeAuth.emailErrorKey = 'authErrors.invalidRequest';
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const field = renderer.root.findByType('FormField');
    // The hook stores a key; the field receives the catalog message translated
    // at render, so a language switch re-renders the error in that language.
    expect(field.props.error).toBe(i18n.t(nativeAuth.emailErrorKey));
    // The message renders in the field's own flow: no zero-opacity reserve, so
    // no empty hole under the input on the happy path.
    expect(field.props.reserveErrorMessages).toBeUndefined();
    // The legal sentence's wrapper hides its children from the a11y tree; the
    // field contributes none, so every hidden node belongs to the sentence.
    expect(field.findAllByProps({ importantForAccessibility: 'no-hide-descendants' })).toHaveLength(
      0
    );
    const button = findButton(renderer.root, 'Continue with email');
    expect(button.props.disabled).toBe(false);
    // The action follows the field inside the measured block under it, so the
    // tree order still reads field, then action.
    const below = belowFieldBlock(renderer.root);
    const siblings = field.parent?.children ?? [];
    expect(siblings[siblings.indexOf(field) + 1]).toBe(below);
    expect(below.findAllByProps({ accessibilityLabel: 'Continue with email' })).toHaveLength(1);
    act(() => {
      (field.props.onChangeText as (value: string) => void)('user@example.com');
    });
    expect(nativeAuth.clearEmailError).toHaveBeenCalledOnce();
    nativeAuth.emailErrorKey = undefined;
    nativeAuth.requestEmailCode.mockResolvedValue(true);
    await act(async () => {
      await (button.props.onPress as () => Promise<void>)();
    });
    expect(nativeAuth.requestEmailCode).toHaveBeenCalledWith('user@example.com');
    expect(renderer.root.findByType('EmailOtpForm').props.email).toBe('user@example.com');
    nativeAuth.requestEmailCode.mockResolvedValue(false);
    await act(async () => {
      (renderer.root.findByType('EmailOtpForm').props.onResend as () => void)();
      nativeAuth.emailErrorKey = 'authErrors.invalidEmail';
      renderer.update(createElement(IdleAuth, { start: vi.fn<StartFn>() }));
      await Promise.resolve();
    });
    const remounted = renderer.root.findByType('FormField');
    const invalidEmailKey = 'authErrors.invalidEmail' as const;
    expect(remounted.props.error).toBe(i18n.t(invalidEmailKey));
    // The field remounted when the view returned from OTP: it must show the
    // rejected address, not blank out while `emailRef` still holds it.
    expect(remounted.props.defaultValue).toBe('user@example.com');
  });

  it('keeps one indicator inside Continue and no reserved hole while loading', async () => {
    nativeAuth.busy = 'otp-send';
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    // The loading state adds no reserved error slot under the field (the
    // base branch removed the zero-opacity reserve).
    expect(renderer.root.findByType('FormField').props.reserveErrorMessages).toBeUndefined();
    const continueButton = findButton(renderer.root, 'Continue with email');
    expect(continueButton.props.disabled).toBe(true);
    // Button owns the one busy spinner: the screen passes the busy flag and
    // renders no child indicator of its own, so nothing stacks.
    expect(continueButton.props.loading).toBe(true);
    expect(continueButton.findAllByType('ActivityIndicator')).toHaveLength(0);
    expect(renderer.root.findAllByType('ActivityIndicator')).toHaveLength(0);
  });

  it('uses the keyboard submit action for an empty field too', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const field = renderer.root.findByType('FormField');
    expect(field.props.error).toBeUndefined();
    await act(async () => {
      (field.props.onSubmitEditing as () => void)();
      await Promise.resolve();
    });
    expect(nativeAuth.requestEmailCode).toHaveBeenCalledWith('');
    expect(renderer.root.findByType('FormField')).toBeTruthy();
  });

  // The hook stores a catalog key, so flipping the i18n instance under a
  // mounted field must re-read the message in the new language — the reported
  // defect was exactly an inline error that stayed Portuguese after the picker
  // switched the app to English. The German string is read after the flip:
  // the de catalog loads lazily, so a `lng: 'de'` lookup before changeLanguage
  // falls back to English.
  it('re-translates the inline validation error after changeLanguage', async () => {
    nativeAuth.emailErrorKey = 'authErrors.invalidRequest';
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    expect(renderer.root.findByType('FormField').props.error).toBe(
      'Check your email address and try again.'
    );

    await act(async () => {
      await i18n.changeLanguage('de');
    });
    try {
      expect(renderer.root.findByType('FormField').props.error).toBe(
        'Prüfe deine E-Mail-Adresse und versuche es erneut.'
      );
    } finally {
      await i18n.changeLanguage('en');
    }
    expect(renderer.root.findByType('FormField').props.error).toBe(
      'Check your email address and try again.'
    );
  });
});

describe('IdleAuth layout repairs', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    nativeAuth.emailErrorKey = undefined;
    passkeySupport.supported = true;
    providers.appleAvailable = true;
    providers.googleConfigured = true;
  });

  it('leaves no invisible reserved error slot between the field and Continue', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    // The field used to reserve its tallest error in zero-opacity copies under
    // the input; the two-line 'Unable to deliver email...' message reserved a
    // 35pt hole the owner measured as a 50pt input-to-Continue gap.
    expect(renderer.root.findByType('FormField').props.reserveErrorMessages).toBeUndefined();
    // No node hides the consent caption's descendants or its legal links.
    expect(
      renderer.root.findAll(n => n.props.importantForAccessibility === 'no-hide-descendants')
    ).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('reports what each step renders below its field and resets on a step change', async () => {
    const reportBelowField = vi.fn<(height: number) => void>();
    const ref: { current: R | undefined } = { current: undefined };
    await act(async () => {
      ref.current = TestRenderer.create(
        createElement(IdleAuth, {
          start: vi.fn<StartFn>(),
          onBelowFieldHeightChange: reportBelowField,
        })
      );
      await Promise.resolve();
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    renderers.push(renderer);

    // A step change clears the previous step's block before the new one lays out.
    expect(reportBelowField).toHaveBeenCalledWith(0);

    const layout = (height: number, y = 0) => ({
      nativeEvent: { layout: { height, y, width: 336, x: 0 } },
    });
    const field = renderer.root.findByType('FormField');
    const action = belowFieldBlock(renderer.root);
    act(() => {
      // The field block grows by the message under the input (`text-sm` plus
      // its 6pt inner gap), which the input's own frame marks.
      (field.props.containerOnLayout as (event: unknown) => void)(layout(100));
      (field.props.onLayout as (event: unknown) => void)(layout(44, 32));
      (action.props.onLayout as (event: unknown) => void)(layout(142));
    });
    // Everything under the input: 100 − (32 + 44) of message, then the action.
    expect(reportBelowField).toHaveBeenLastCalledWith(166);

    // The code step clears the landing view's height, so that content never
    // sizes the code step; the code step then reports its own.
    nativeAuth.requestEmailCode.mockResolvedValue(true);
    await act(async () => {
      await (
        findButton(renderer.root, 'Continue with email').props.onPress as () => Promise<void>
      )();
    });
    expect(renderer.root.findAllByType('EmailOtpForm')).toHaveLength(1);
    expect(reportBelowField).toHaveBeenCalledWith(0);
  });

  it('keeps the field-to-Continue gutter on the shared screen gap', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const field = renderer.root.findByType('FormField');
    const button = findButton(renderer.root, 'Continue with email');
    // The block under the field is its next sibling in the email form's
    // `gap-3` column, so with no reserved slot the visible input-to-Continue
    // space is still exactly `gap-3` (10.5pt / 21px at 2.02 px per point).
    expect(field.parent?.props.className).toBe('gap-3');
    const below = belowFieldBlock(renderer.root);
    expect(below.parent).toBe(field.parent);
    expect(button.parent).toBe(below);
    const siblings = field.parent?.children ?? [];
    expect(siblings[siblings.indexOf(field) + 1]).toBe(below);

    act(() => {
      renderer.unmount();
    });
  });

  it('renders the legal lead-in with single word spaces and no extra link padding', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    // The line reads as plain prose and names no document the links below
    // already name. The links' own px-1 padding widened every boundary it
    // touched.
    expect(legalSentence(renderer.root)).toBe('By continuing, you agree to:');
    for (const link of linkPressables(renderer.root)) {
      expect(String(link.props.className)).not.toMatch(/(?:^|\s)px-/);
      expect(String(link.props.className)).toContain(LEGAL_LINK_BOX_CLASS);
      expect(link.props.hitSlop).toBeUndefined();
    }

    act(() => {
      renderer.unmount();
    });
  });

  it.each([
    ['zh-Hans', '服务条款'],
    ['zh-Hant', '服務條款'],
    ['ja', '利用規約'],
    ['th', 'ข้อกำหนดในการให้บริการ'],
    ['lo', 'ຂໍ້ກຳນົດການໃຫ້ບໍລິການ'],
    ['km', 'លក្ខខណ្ឌសេវាកម្ម'],
    ['my', 'ဝန်ဆောင်မှု စည်းကမ်းချက်များ'],
  ])('renders a non-duplicated %s legal lead-in above the two links', async (language, terms) => {
    await act(async () => {
      await i18n.changeLanguage(language);
    });
    try {
      const renderer = await mountIdleAuth(vi.fn<StartFn>());

      // The catalog owns the lead-in's whole flow, and neither document name
      // appears in it: the reader sees each name once, on its own link.
      const leadIn = legalSentence(renderer.root);
      expect(leadIn).toBe(i18n.t('login.termsLeadIn'));
      expect(leadIn).not.toContain(terms);
      expect(leadIn).not.toContain(i18n.t('common.privacyPolicy'));
      expect(linkPressables(renderer.root).map(link => link.props.accessibilityLabel)).toEqual([
        i18n.t('common.termsOfService'),
        i18n.t('common.privacyPolicy'),
      ]);

      act(() => {
        renderer.unmount();
      });
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
    }
  });

  it('sizes each legal link as a full 48dp control in the flow without negative margins', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    expect(await compiledNumber(LEGAL_LINK_BOX_CLASS, 'minHeight')).toBe(LEGAL_LINK_MIN_DP);
    expect(await compiledNumber(LEGAL_LINK_BOX_CLASS, 'minWidth')).toBe(LEGAL_LINK_MIN_DP);
    const marginBlock = await compiledNumber(LEGAL_LINK_BOX_CLASS, 'marginBlock');
    expect(marginBlock ?? 0).toBe(0);
    for (const link of linkPressables(renderer.root)) {
      expect(String(link.props.className)).toContain(LEGAL_LINK_BOX_CLASS);
    }

    act(() => {
      renderer.unmount();
    });
  });

  it('lays the legal links in a centered wrapping row clear of adjacent buttons', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());

    const row = legalLinkRow(renderer.root);
    const className = String(row.props.className);
    expect(className).toContain(LEGAL_LINK_ROW_CLASS);
    expect(className).toContain('justify-center');
    // The row centres itself at its intrinsic width instead of stretching and
    // centring its children inside a full-width box: on wide screens the form
    // is a centred max-width block, and an off-start child there leaves the
    // page gutter as a stray content column.
    expect(className).toContain('self-center');
    expect(className).not.toMatch(/(?:^|\s)-m[xy]?-/);

    const rowLinks = linkPressables(row);
    expect(rowLinks.map(link => link.props.accessibilityLabel)).toEqual([
      'Terms of Service',
      'Privacy Policy',
    ]);
    for (const link of rowLinks) {
      // Adjacent wrapping is the row's own gap, never a negative margin or slop.
      expect(link.props.hitSlop).toBeUndefined();
      expect(String(link.props.className)).not.toMatch(/(?:^|\s)-m[xy]?-/);
    }

    // The caption sits above the link row as separate blocks, so long
    // sentences wrap naturally without fragmenting into flex items.
    expect(legalCaption(renderer.root).parent).not.toBe(row);

    act(() => {
      renderer.unmount();
    });
  });

  it('renders the Arabic RTL consent lead-in as one caption above the two Arabic links', async () => {
    await act(async () => {
      await i18n.changeLanguage('ar');
    });
    try {
      const renderer = await mountIdleAuth(vi.fn<StartFn>());

      const leadIn = legalSentence(renderer.root);
      expect(leadIn).toBe(i18n.t('login.termsLeadIn'));
      expect(leadIn).not.toContain('شروط الخدمة');
      expect(leadIn).not.toContain('سياسة الخصوصية');
      const caption = legalCaption(renderer.root);
      expect(caption.props.variant).toBe('muted');
      expect(String(caption.props.className)).toContain('text-center');
      expect(linkPressables(renderer.root).map(link => link.props.accessibilityLabel)).toEqual([
        'شروط الخدمة',
        'سياسة الخصوصية',
      ]);

      act(() => {
        renderer.unmount();
      });
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
    }
  });
});

describe('IdleAuth sign-in hierarchy', () => {
  beforeEach(() => {
    ssoRecovery.value = null;
    nativeAuth.busy = undefined;
    passkeySupport.supported = false;
    providers.appleAvailable = false;
    providers.googleConfigured = false;
  });

  it('keeps More sign-in options in the sign-in controls group above the legal footer', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const column = mainColumn(renderer.root);
    const groups = directViewChildren(column);
    expect(groups).toHaveLength(2);
    const [centered, footer] = groups;
    if (!centered || !footer) {
      throw new Error('expected centered sign-in group and legal footer groups');
    }
    expect(centered.props.className).toBe('grow justify-center');
    const [group] = directViewChildren(centered);
    if (!group) {
      throw new Error('expected the sign-in group');
    }
    expect(group.props.className).toBe('gap-6');
    const controls = directViewChildren(group)[0];
    if (!controls) {
      throw new Error('expected the sign-in controls group');
    }

    const more = findButton(renderer.root, 'More sign-in options');
    const caption = legalCaption(renderer.root);
    const row = legalLinkRow(renderer.root);
    const links = linkPressables(renderer.root);

    expect(controls.findAll(n => n === more)).toHaveLength(1);
    expect(controls.findAll(n => n === caption)).toHaveLength(0);
    expect(controls.findAll(n => n === row)).toHaveLength(0);
    expect(footer.findAll(n => n === caption)).toHaveLength(1);
    expect(footer.findAll(n => n === row)).toHaveLength(1);
    expect(footer.findAll(n => n === more)).toHaveLength(0);

    const ordered = renderer.root.findAll(n => n === more || n === caption || links.includes(n));
    expect(ordered).toEqual([more, caption, ...links]);

    act(() => {
      renderer.unmount();
    });
  });

  it('subdues More sign-in options and both legal links to secondary ink while the Continue CTA leads', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const field = renderer.root.findByType('FormField');

    // Empty email: the inactive Continue recedes onto the muted surface
    // while the active disclosure and legal links stay out of the brand accent.
    const continueButton = findButton(renderer.root, 'Continue with email');
    expect(continueButton.props.variant).toBe('default');
    expect(continueButton.props.className).toBe('bg-muted shadow-none');

    const moreButton = findButton(renderer.root, 'More sign-in options');
    expect(String(moreButton.props.className)).toContain('bg-transparent');
    expect(String(moreButton.props.className)).not.toContain('bg-secondary');
    const moreLabel = moreButton.find(
      n => typeof n.type === 'string' && (n.type as string) === 'Text'
    );
    expect(String(moreLabel.props.className)).toContain('text-ink2');
    expect(String(moreLabel.props.className)).not.toContain('underline');
    expect(String(moreLabel.props.className)).not.toMatch(/(?:^|\s)text-primary(?:\s|$)/);

    for (const label of ['Terms of Service', 'Privacy Policy']) {
      const linkLabel = findLink(renderer.root, label).find(
        n => typeof n.type === 'string' && (n.type as string) === 'Text'
      );
      const className = String(linkLabel.props.className);
      expect(className).toContain('text-ink2');
      expect(className).toContain('underline');
      expect(className).not.toMatch(/(?:^|\s)text-primary(?:\s|$)/);
    }

    // Entering an address promotes Continue in place; the tertiary links keep
    // their subdued ink and underlined treatment instead of competing for the
    // accent.
    act(() => {
      (field.props.onChangeText as (value: string) => void)('user@example.com');
    });
    const promotedContinue = findButton(renderer.root, 'Continue with email');
    expect(promotedContinue.props.variant).toBe('default');
    expect(promotedContinue.props.size).toBe('lg');
    expect(promotedContinue.props.className).toBeUndefined();
    expect(String(moreLabel.props.className)).toContain('text-ink2');
    expect(String(moreLabel.props.className)).not.toMatch(/(?:^|\s)text-primary(?:\s|$)/);

    act(() => {
      renderer.unmount();
    });
  });

  it('grounds the legal footer on tall viewports, leaves it in flow when compact, and underlines both links', async () => {
    const tall = await mountIdleAuth(vi.fn<StartFn>());
    const tallColumn = mainColumn(tall.root);
    expect(tallColumn.props.className).toBe('grow gap-6');
    const tallCentered = directViewChildren(tallColumn)[0];
    if (!tallCentered) {
      throw new Error('expected the centered tall sign-in wrapper');
    }
    expect(tallCentered.props.className).toBe('grow justify-center');
    const tallGroup = directViewChildren(tallCentered)[0];
    if (!tallGroup) {
      throw new Error('expected the tall sign-in group');
    }
    expect(tallGroup.props.className).toBe('gap-6');
    const tallControls = directViewChildren(tallGroup)[0];
    expect(tallControls?.props.className).toBe('gap-4');
    const tallFooter = legalCaption(tall.root).parent;
    expect(tallFooter?.props.className).toBe(
      'gap-1 border-t-[0.5px] border-hair-soft pt-3 mt-auto'
    );
    expect(tallFooter?.parent).toBe(tallColumn);
    for (const link of linkPressables(tall.root)) {
      expect(String(labelText(link).props.className)).toContain('underline');
    }
    const moreLabel = labelText(findButton(tall.root, 'More sign-in options'));
    expect(String(moreLabel.props.className)).not.toContain('underline');

    const compact = await mountIdleAuth(vi.fn<StartFn>(), undefined, { compact: true });
    const compactColumn = compactFooterColumn(compact.root);
    const compactGroup = directViewChildren(compactColumn)[0];
    if (!compactGroup) {
      throw new Error('expected the compact sign-in group');
    }
    const compactControls = directViewChildren(compactGroup)[0];
    expect(compactColumn.props.className).toBe('gap-3');
    expect(compactGroup.props.className).toBe('gap-3');
    expect(compactControls?.props.className).toBe('gap-3');
    expect(String(compactGroup.props.className)).not.toContain('flex-1');
    expect(String(compactGroup.props.className)).not.toContain('grow');
    expect(String(compactGroup.props.className)).not.toContain('justify-center');
    expect(String(compactControls?.props.className)).not.toContain('flex-1');
    expect(String(compactControls?.props.className)).not.toContain('grow');
    expect(String(compactControls?.props.className)).not.toContain('justify-center');
    const compactFooter = legalCaption(compact.root).parent;
    expect(compactFooter?.props.className).toBe('gap-1 border-t-[0.5px] border-hair-soft pt-3');
    expect(compactFooter?.parent).toBe(compactColumn);
    for (const link of linkPressables(compact.root)) {
      expect(String(labelText(link).props.className)).toContain('underline');
    }

    act(() => {
      tall.unmount();
      compact.unmount();
    });
  });

  it('groups the legal footer below the sign-in controls while keeping field-to-Continue spacing intact', async () => {
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const column = mainColumn(renderer.root);
    const [centered, footer] = directViewChildren(column);
    if (!centered || !footer) {
      throw new Error('expected centered sign-in group and legal footer group');
    }
    expect(column.props.className).toBe('grow gap-6');
    expect(centered.props.className).toBe('grow justify-center');
    const [group] = directViewChildren(centered);
    if (!group) {
      throw new Error('expected the sign-in group');
    }
    expect(group.props.className).toBe('gap-6');
    const [controls] = directViewChildren(group);
    if (!controls) {
      throw new Error('expected the sign-in controls group');
    }
    expect(controls.props.className).toBe('gap-4');
    expect(footer.props.className).toBe('gap-1 border-t-[0.5px] border-hair-soft pt-3 mt-auto');

    const field = renderer.root.findByType('FormField');
    const below = belowFieldBlock(renderer.root);
    const continueButton = findButton(renderer.root, 'Continue with email');
    const more = findButton(renderer.root, 'More sign-in options');
    const emailForm = field.parent;
    if (!emailForm) {
      throw new Error('expected the email form group');
    }

    expect(emailForm.props.className).toBe('gap-3');
    expect(emailForm.parent).toBe(controls);
    expect(below.parent).toBe(emailForm);
    expect(continueButton.parent).toBe(below);
    expect(more.parent).toBe(emailForm);
    const siblings = emailForm.children;
    expect(siblings[siblings.indexOf(field) + 1]).toBe(below);
    expect(siblings.indexOf(more)).toBeGreaterThan(siblings.indexOf(below));

    act(() => {
      renderer.unmount();
    });
  });

  it('separates provider actions and the email form with the divider inside the controls column', async () => {
    passkeySupport.supported = true;
    providers.googleConfigured = true;
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const column = mainColumn(renderer.root);
    const centered = directViewChildren(column)[0];
    if (!centered) {
      throw new Error('expected the centered sign-in wrapper');
    }
    const group = directViewChildren(centered)[0];
    if (!group) {
      throw new Error('expected the sign-in group');
    }
    const controls = directViewChildren(group)[0];
    if (!controls) {
      throw new Error('expected the sign-in controls group');
    }
    expect(controls.props.className).toBe('gap-4');

    const sections = directViewChildren(controls);
    expect(sections).toHaveLength(3);
    const [providerGroup, divider, emailForm] = sections;
    if (!providerGroup || !divider || !emailForm) {
      throw new Error('expected provider, divider, and email form sections');
    }
    expect(providerGroup.props.className).toBe('gap-2.5');
    expect(divider.props.className).toBe('flex-row items-center gap-3');
    expect(texts(divider)).toEqual(['or']);
    const ruleClasses = divider
      .findAll(n => typeof n.type === 'string' && (n.type as string) === 'View')
      .map(n => String(n.props.className));
    expect(ruleClasses).toContain('h-px flex-1 bg-border');
    expect(emailForm.props.className).toBe('gap-3');

    const google = findButton(renderer.root, 'Sign in with Google');
    const passkey = findButton(renderer.root, 'Sign in with a passkey');
    expect(providerGroup.findAll(n => n === google)).toHaveLength(1);
    expect(providerGroup.findAll(n => n === passkey)).toHaveLength(1);

    const field = renderer.root.findByType('FormField');
    expect(emailForm.findAll(n => n === field)).toHaveLength(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the email field on the shared Focus surface in both schemes', async () => {
    providers.googleConfigured = true;
    const renderer = await mountIdleAuth(vi.fn<StartFn>());
    const field = renderer.root.findByType('FormField');
    const fieldClasses = String(field.props.className).split(/\s+/);
    expect(fieldClasses).toContain('bg-card');
    expect(fieldClasses).toContain('dark:bg-secondary');
    expect(fieldClasses).not.toContain('bg-background');
    expect(fieldClasses).not.toContain('dark:bg-background');
    expect(field.props.className).not.toContain('dark:bg-[#FFFFFF0A]');

    const google = findButton(renderer.root, 'Sign in with Google');
    expect(google.props.variant).toBe('outline');

    act(() => {
      renderer.unmount();
    });
  });

  it('tightens the section rhythm on a compact viewport while preserving the footer grouping', async () => {
    passkeySupport.supported = true;
    providers.googleConfigured = true;
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, { compact: true });
    const field = renderer.root.findByType('FormField');
    const emailForm = field.parent;
    if (!emailForm) {
      throw new Error('expected the email form group');
    }
    const controls = emailForm.parent;
    if (!controls) {
      throw new Error('expected the sign-in controls group');
    }
    const group = controls.parent;
    if (!group) {
      throw new Error('expected the compact sign-in group');
    }
    const column = group.parent;
    if (!column) {
      throw new Error('expected the sign-in column');
    }

    expect(column.props.className).toBe('gap-3');
    expect(group.props.className).toBe('gap-3');
    expect(controls.props.className).toBe('gap-3');
    expect(String(controls.props.className)).not.toContain('flex-1');
    expect(String(controls.props.className)).not.toContain('grow');
    expect(String(controls.props.className)).not.toContain('justify-center');
    expect(emailForm.props.className).toBe('gap-2');

    const sections = directViewChildren(controls);
    expect(sections).toHaveLength(3);
    const [providerGroup, divider, emailSection] = sections;
    expect(providerGroup?.props.className).toBe('gap-2');
    expect(divider?.props.className).toBe('flex-row items-center gap-3');
    expect(emailSection).toBe(emailForm);

    const footer = directViewChildren(column)[1];
    expect(footer?.props.className).toBe('gap-1 border-t-[0.5px] border-hair-soft pt-3');

    act(() => {
      renderer.unmount();
    });
  });

  it('groups the header directly above the step content on tall viewports and top-down when compact', async () => {
    const header = createElement('View', { className: 'brand-header' }, 'Brand header');
    const tall = await mountIdleAuth(vi.fn<StartFn>(), undefined, { header });
    const tallColumn = mainColumn(tall.root);
    expect(tallColumn.props.className).toBe('grow gap-6');
    const tallChildren = directViewChildren(tallColumn);
    expect(tallChildren).toHaveLength(2);
    expect(tallChildren[0]?.props.className).toBe('grow justify-center');
    expect(tallChildren[1]).toBe(legalCaption(tall.root).parent);
    expect(tallChildren[1]?.props.className).toBe(
      'gap-1 border-t-[0.5px] border-hair-soft pt-3 mt-auto'
    );
    const tallCentered = tallChildren[0];
    if (!tallCentered) {
      throw new Error('expected the centered tall sign-in wrapper');
    }
    const tallGroup = directViewChildren(tallCentered)[0];
    if (!tallGroup) {
      throw new Error('expected the tall sign-in group');
    }
    expect(tallGroup.props.className).toBe('gap-6');
    const tallGroupChildren = directViewChildren(tallGroup);
    expect(tallGroupChildren).toHaveLength(2);
    expect(tallGroupChildren[0]?.props.className).toBe('brand-header');
    expect(tallGroupChildren[1]?.props.className).toBe('gap-4');

    const compact = await mountIdleAuth(vi.fn<StartFn>(), undefined, { compact: true, header });
    const compactColumn = compactFooterColumn(compact.root);
    expect(compactColumn.props.className).toBe('gap-3');
    const compactChildren = directViewChildren(compactColumn);
    expect(compactChildren).toHaveLength(2);
    expect(compactChildren[0]?.props.className).toBe('gap-3');
    expect(compactChildren[1]).toBe(legalCaption(compact.root).parent);
    expect(compactChildren[1]?.props.className).toBe(
      'gap-1 border-t-[0.5px] border-hair-soft pt-3'
    );
    const compactGroup = compactChildren[0];
    if (!compactGroup) {
      throw new Error('expected the compact sign-in group');
    }
    const compactGroupChildren = directViewChildren(compactGroup);
    expect(compactGroupChildren).toHaveLength(2);
    expect(compactGroupChildren[0]?.props.className).toBe('brand-header');
    expect(compactGroupChildren[1]?.props.className).toBe('gap-3');

    act(() => {
      tall.unmount();
      compact.unmount();
    });
  });

  it('keeps the same header mounted above the code step on tall viewports', async () => {
    nativeAuth.requestEmailCode.mockReset().mockResolvedValue(true);
    const header = createElement('View', { className: 'brand-header' }, 'Brand header');
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, { header });
    const headerBefore = viewByClassName(renderer.root, 'brand-header');

    await act(async () => {
      await (
        findButton(renderer.root, 'Continue with email').props.onPress as () => Promise<void>
      )();
    });

    expect(renderer.root.findAllByType('EmailOtpForm')).toHaveLength(1);
    const headerAfter = viewByClassName(renderer.root, 'brand-header');
    expect(headerAfter).toBe(headerBefore);
    const group = headerAfter.parent;
    if (!group) {
      throw new Error('expected the header parent group');
    }
    expect(group.props.className).toBe('gap-6');
    const centered = group.parent;
    if (!centered) {
      throw new Error('expected the centered sign-in wrapper');
    }
    expect(centered.props.className).toBe('grow justify-center');
    const column = centered.parent;
    if (!column) {
      throw new Error('expected the sign-in column');
    }
    expect(column.props.className).toBe('grow gap-6');
    const children = directViewChildren(column);
    expect(children).toHaveLength(1);
    expect(children[0]).toBe(centered);
    const groupChildren = directViewChildren(group);
    expect(groupChildren).toHaveLength(1);
    expect(groupChildren[0]).toBe(headerAfter);
    const otp = renderer.root.findByType('EmailOtpForm');
    expect(group.findAll(node => node === otp)).toHaveLength(1);
    expect(group.children[1]).toBe(otp);
  });

  it('keeps the header mounted above the pending-link step', async () => {
    providers.googleConfigured = true;
    const header = createElement('View', { className: 'brand-header' }, 'Brand header');
    const offer: PendingLinkOffer = {
      token: 'link-token',
      provider: 'github',
      email: 'person@example.com',
      methods: ['google'],
      emailCode: true,
      expiresAt: Date.now() + 15 * 60 * 1000,
    };
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, {
      header,
      pendingLink: offer,
      onPendingLink: vi.fn<(link: PendingLinkOffer) => void>(),
      onClearPendingLink: vi.fn<() => void>(),
    });

    const headerNode = viewByClassName(renderer.root, 'brand-header');
    const group = headerNode.parent;
    if (!group) {
      throw new Error('expected the header parent group');
    }
    expect(group.props.className).toBe('gap-6');
    const centered = group.parent;
    if (!centered) {
      throw new Error('expected the centered sign-in wrapper');
    }
    expect(centered.props.className).toBe('grow justify-center');
    const column = centered.parent;
    if (!column) {
      throw new Error('expected the sign-in column');
    }
    expect(column.props.className).toBe('grow gap-6');
    const children = directViewChildren(group);
    expect(children).toHaveLength(2);
    expect(children[0]).toBe(headerNode);
    expect(children[1]?.props.className).toBe('gap-3');
    const startAgain = findButton(renderer.root, 'Start again');
    expect(children[1]?.findAll(node => node === startAgain)).toHaveLength(1);
  });

  it('keeps the centered tall sign-in anchor fixed across measured height changes', async () => {
    nativeAuth.requestEmailCode.mockReset().mockResolvedValue(true);
    const header = createElement('View', { className: 'brand-header' }, 'Brand header');
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, { header });
    const centeredBefore = directViewChildren(mainColumn(renderer.root))[0];
    if (!centeredBefore) {
      throw new Error('expected the centered tall wrapper');
    }
    expect(centeredBefore.props.className).toBe('grow justify-center');
    // The first layout reports the centered top offset from the flex layout.
    reportGroupLayout(renderer.root, { y: 64, height: 300 });

    await act(async () => {
      await (
        findButton(renderer.root, 'Continue with email').props.onPress as () => Promise<void>
      )();
    });

    const centeredAfterSwitch = directViewChildren(mainColumn(renderer.root))[0];
    expect(centeredAfterSwitch?.props.className).toBe('grow justify-center');
    // The taller code step reports its recentered frame; the wrapper pins the
    // previous centered top instead of following the new one.
    reportGroupLayout(renderer.root, { y: 12, height: 404 });

    const centeredAfter = directViewChildren(mainColumn(renderer.root))[0];
    if (!centeredAfter) {
      throw new Error('expected the anchored tall wrapper');
    }
    expect(centeredAfter.props.className).toBe('grow');
    expect(centeredAfter.props.style).toEqual({ paddingTop: 64 });
    expect(renderer.root.findAllByType('EmailOtpForm')).toHaveLength(1);

    // Later layout reports do not re-center the anchored group.
    reportGroupLayout(renderer.root, { y: 12, height: 404 });
    act(() => {
      (renderer.root.findByType('EmailOtpForm').props.onBack as () => void)();
    });
    const centeredBack = directViewChildren(mainColumn(renderer.root))[0];
    expect(centeredBack?.props.className).toBe('grow');
    expect(centeredBack?.props.style).toEqual({ paddingTop: 64 });
  });

  it('anchors the tall sign-in when async provider availability grows the group', async () => {
    const deferred: { resolve: (available: boolean) => void } = { resolve: () => undefined };
    appleAuth.pending = new Promise<boolean>(resolve => {
      deferred.resolve = resolve;
    });
    const header = createElement('View', { className: 'brand-header' }, 'Brand header');
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, { header });
    reportGroupLayout(renderer.root, { y: 120, height: 240 });

    await act(async () => {
      deferred.resolve(true);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findButton(renderer.root, 'Sign in with Apple')).toBeDefined();
    reportGroupLayout(renderer.root, { y: 90, height: 300 });

    const anchored = directViewChildren(mainColumn(renderer.root))[0];
    expect(anchored?.props.className).toBe('grow');
    expect(anchored?.props.style).toEqual({ paddingTop: 120 });
  });

  it('anchors the tall sign-in when the header prop grows and shrinks', async () => {
    const start = vi.fn<StartFn>();
    const header = createElement('View', { className: 'brand-header' }, 'Brand header');
    const failedHeader = createElement(
      'View',
      { className: 'brand-header' },
      'Brand header',
      createElement('Text', { className: 'error' }, 'Could not complete sign-in')
    );
    const renderer = await mountIdleAuth(start, undefined, { header });
    reportGroupLayout(renderer.root, { y: 100, height: 280 });

    act(() => {
      renderer.update(createElement(IdleAuth, { header: failedHeader, start }));
    });
    reportGroupLayout(renderer.root, { y: 84, height: 312 });

    const anchored = directViewChildren(mainColumn(renderer.root))[0];
    expect(anchored?.props.className).toBe('grow');
    expect(anchored?.props.style).toEqual({ paddingTop: 100 });

    // The shell clears its failure line when the next attempt starts; the
    // shrinking group keeps the same top instead of recentering downward.
    act(() => {
      renderer.update(createElement(IdleAuth, { header, start }));
    });
    reportGroupLayout(renderer.root, { y: 100, height: 280 });
    const afterShrink = directViewChildren(mainColumn(renderer.root))[0];
    expect(afterShrink?.props.className).toBe('grow');
    expect(afterShrink?.props.style).toEqual({ paddingTop: 100 });
  });

  it('keeps the disclosure surface and legal footer divider in RTL and compact layouts', async () => {
    i18nManager.isRTL = true;
    const renderer = await mountIdleAuth(vi.fn<StartFn>(), undefined, { compact: true });

    const more = findButton(renderer.root, 'More sign-in options');
    const moreClasses = String(more.props.className).split(/\s+/);
    expect(moreClasses).toEqual(expect.arrayContaining(['bg-transparent', 'mt-1']));
    expect(moreClasses).not.toContain('border');
    expect(moreClasses).not.toContain('border-neutral-300');
    expect(moreClasses).not.toContain('dark:border-neutral-700');
    expect(moreClasses).not.toContain('mt-2');
    expect(more.findAll(n => Object.is(n.type, 'ChevronLeft'))).toHaveLength(1);
    expect(more.findAll(n => Object.is(n.type, 'ChevronRight'))).toHaveLength(0);

    const footer = legalCaption(renderer.root).parent;
    if (!footer) {
      throw new Error('expected the legal footer group');
    }
    expect(footer.props.className).toBe('gap-1 border-t-[0.5px] border-hair-soft pt-3');
    expect(footer.findAll(n => n === more)).toHaveLength(0);

    for (const link of linkPressables(renderer.root)) {
      expect(String(link.props.className)).toContain(LEGAL_LINK_BOX_CLASS);
      expect(boxDp(String(link.props.className)).height).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
      expect(String(labelText(link).props.className)).toContain('underline');
    }

    act(() => {
      renderer.unmount();
    });
  });
});
