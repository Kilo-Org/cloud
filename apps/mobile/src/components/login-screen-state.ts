import { i18n } from '@/i18n';
import { LANGUAGE_ENDONYMS, type SupportedLanguage } from '@/i18n/languages';
import { type DeviceAuthError } from '@/lib/auth/device-auth-state';
import { type MobileBrowserSignInHint } from '@/lib/auth/uts-login';
import { MIN_BOTTOM_CHROME_HEIGHT } from '@/lib/toast-offset';

/**
 * Viewports this tall or shorter (for example a 360x640 phone) are compact:
 * the sign-in screen tightens its header and body spacing so the primary
 * controls stay above the fold.
 */
const COMPACT_VIEWPORT_HEIGHT_DP = 700;

/** Whether a viewport height should use the sign-in screen's compact spacing. */
export function isCompactViewportHeight(viewportHeight: number): boolean {
  return viewportHeight <= COMPACT_VIEWPORT_HEIGHT_DP;
}

/** Header padding above the language pill, reduced on compact viewports. */
export function resolveLoginHeaderPaddingTop({
  topInset,
  viewportHeight,
}: {
  topInset: number;
  viewportHeight: number;
}): number {
  return topInset + (isCompactViewportHeight(viewportHeight) ? 4 : 8);
}

/** The active language's name in that language, falling back to English. */
export function resolveLanguageEndonym(language: string | undefined): string {
  if (language !== undefined && Object.hasOwn(LANGUAGE_ENDONYMS, language)) {
    return LANGUAGE_ENDONYMS[language as SupportedLanguage];
  }
  return LANGUAGE_ENDONYMS.en;
}

/**
 * Bottom padding that keeps the login content clear of the device's bottom
 * chrome.
 *
 * The keyboard is not part of this padding: the scroll view owns the IME inset
 * itself (`KeyboardAwareScrollView`), so reserving the keyboard height here as
 * well would clear the form twice.
 *
 * The reported inset is not a reliable floor for the chrome the platform draws
 * over the app, so it is floored at `MIN_BOTTOM_CHROME_HEIGHT` — the same rule,
 * and the same constant, the bottom-center toast uses (`lib/toast-offset.ts`).
 * Android reports `navigationBars()` only and reports `0` whenever the window
 * does not inset for the bar: in landscape the gesture bar sits on the side, so
 * the inset is `0` while the home indicator still overlaps the bottom edge. The
 * login form's last control — the OTP screen's Back button, or "More sign-in
 * options" on the landing view — was then captured with its lower half under
 * that indicator (2026-09-22 device finding). A platform that reports a larger
 * inset still wins, because the inset is floored, never replaced.
 */
export function resolveBottomChromePadding({ bottomInset }: { bottomInset: number }): number {
  return Math.max(bottomInset, MIN_BOTTOM_CHROME_HEIGHT);
}

/** One form gap between stacked login controls (`gap-3`), in points. */
const FORM_GAP = 12;

/** The floor `Button` size `lg` keeps for its box regardless of the label. */
const PRIMARY_ACTION_MIN_HEIGHT = 44;

/**
 * The space the login scroller keeps between a focused field and the keyboard:
 * the block under the field (the refusal and the primary action, whose height
 * the form reports because a refusal wraps) and one form gap on each side of
 * it. Before the form has reported a height, the action's own box stands in,
 * sized for the system text scale because the action grows with its label. Only
 * content below the field counts, so a long provider block above it never lifts
 * the field.
 */
export function resolveFieldActionReserve({
  fontScale,
  belowFieldHeight,
}: {
  fontScale: number;
  belowFieldHeight: number;
}): number {
  const below = Math.max(
    Math.ceil(PRIMARY_ACTION_MIN_HEIGHT * fontScale),
    Math.ceil(belowFieldHeight)
  );
  return below + FORM_GAP * 2;
}

/**
 * The banner text for a terminal device-auth error, in the active language.
 * Denied and expired are translated here from the status so a language switch
 * re-renders them; keyed descriptors translate at render the same way.
 */
export function errorMessage(status: string, error: DeviceAuthError | undefined): string {
  switch (status) {
    case 'expired': {
      return i18n.t('login.signInCodeExpired');
    }
    case 'denied': {
      return i18n.t('login.accessDenied');
    }
    default: {
      if (!error) {
        return i18n.t('authErrors.default');
      }
      return i18n.t(error.key);
    }
  }
}

/**
 * The browser hint for a typed address. SSO carries the lower-cased domain and the full address;
 * an ordinary sign-in carries the address alone so the page pre-fills it. The issuer only
 * pre-fills its forms; it still verifies the domain's connection and the account. This module
 * stays free of the browser handoff and its native modules, so the screen's tests mount it whole.
 */
export function browserSignInHint(
  mode: 'signin' | 'sso' | undefined,
  email: string | undefined
): MobileBrowserSignInHint | undefined {
  const address = email?.trim().toLowerCase() ?? '';
  const at = address.lastIndexOf('@');
  const domain = at > 0 ? address.slice(at + 1) : '';
  const loginHint = domain === '' ? undefined : address;
  if (mode === 'sso') {
    return loginHint === undefined ? { kind: 'sso' } : { kind: 'sso', domain, loginHint };
  }
  return loginHint === undefined ? undefined : { kind: 'email', loginHint };
}
