import { i18n } from '@/i18n';
import { type DeviceAuthError } from '@/lib/auth/device-auth-state';
import { type MobileBrowserSignInHint } from '@/lib/auth/uts-login';
import { SCREEN_BODY_CLASS, SCREEN_GUTTER_CLASS } from '@/lib/layout';
import { MIN_BOTTOM_CHROME_HEIGHT } from '@/lib/toast-offset';
import { cn } from '@/lib/utils';

/** The tallest window height that still uses the tightened sign-in layout. */
export const COMPACT_LOGIN_VIEWPORT_HEIGHT = 680;

type LoginScreenLayout = {
  headerPaddingTop: number;
  heroGapClassName: string;
  heroLogoClassName: string;
  scrollContentClassName: string;
};

/**
 * Compact heights (360x640 and 375x667) tighten the header, hero and scroll
 * rhythm so the sign-in stack stays above the fold, while keeping the page
 * gutter, top alignment and bottom chrome clearance intact.
 */
export function resolveLoginScreenLayout({
  windowHeight,
  topInset,
}: {
  windowHeight: number;
  topInset: number;
}): LoginScreenLayout {
  const compact = windowHeight <= COMPACT_LOGIN_VIEWPORT_HEIGHT;
  return {
    headerPaddingTop: topInset + (compact ? 4 : 8),
    heroGapClassName: compact ? 'gap-1' : 'gap-2',
    heroLogoClassName: compact ? 'size-10 shrink-0' : 'size-12 shrink-0',
    scrollContentClassName: compact
      ? cn(SCREEN_GUTTER_CLASS, 'flex-grow items-center gap-3 pt-1 pb-4')
      : cn(SCREEN_BODY_CLASS, 'flex-grow items-center pb-8'),
  };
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
 * The SSO hint for a recovery address: its lower-cased domain, when the address has one. The
 * issuer only pre-fills the company form; it still verifies the domain's connection. This module
 * stays free of the browser handoff and its native modules, so the screen's tests mount it whole.
 */
export function ssoSignInHint(email: string | undefined): MobileBrowserSignInHint {
  const address = email?.trim().toLowerCase() ?? '';
  const at = address.lastIndexOf('@');
  const domain = at > 0 ? address.slice(at + 1) : '';
  return domain === '' ? { kind: 'sso' } : { kind: 'sso', domain };
}
