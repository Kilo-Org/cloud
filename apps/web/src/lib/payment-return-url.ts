import 'server-only';
import { cookies } from 'next/headers';
import {
  PAYMENT_RETURN_URL_COOKIE_NAME,
  paymentReturnUrlCookieOptions,
} from './payment-return-url-cookie';

/**
 * Validates that a return URL resolves to the application origin and returns
 * its pathname, search, and hash form, or null when the value is not a
 * same-origin path.
 */
export function getSafeReturnUrlPath(url: string): string | null {
  const hasNonPathCharacter =
    url.includes('\\') ||
    [...url].some(char => {
      const code = char.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    });
  if (!url.startsWith('/') || hasNonPathCharacter) {
    return null;
  }

  try {
    const base = new URL('http://localhost');
    const parsed = new URL(url, base);

    if (parsed.origin !== base.origin || parsed.username || parsed.password) {
      return null;
    }

    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) {
      return null;
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

/**
 * Sets a secure HTTP-only cookie with the return URL for post-payment redirect.
 * The URL is validated to ensure it's a safe internal path.
 */
export async function setPaymentReturnUrl(returnUrl: string): Promise<boolean> {
  const safeReturnUrl = getSafeReturnUrlPath(returnUrl);
  if (safeReturnUrl === null) {
    console.warn('[PAYMENT-RETURN-URL] Invalid return URL rejected:', returnUrl);
    return false;
  }

  const cookieStore = await cookies();

  cookieStore.set(PAYMENT_RETURN_URL_COOKIE_NAME, safeReturnUrl, paymentReturnUrlCookieOptions());

  return true;
}

function validateReturnUrlCookie(value: string): string | null {
  const safeReturnUrl = getSafeReturnUrlPath(value);
  if (safeReturnUrl === null) {
    console.warn('[PAYMENT-RETURN-URL] Invalid return URL in cookie:', value);
  }
  return safeReturnUrl;
}

/**
 * Reads the payment return URL cookie without clearing it.
 * Returns null if no valid return URL is found.
 */
export async function readPaymentReturnUrl(): Promise<string | null> {
  const cookieStore = await cookies();
  const returnUrlCookie = cookieStore.get(PAYMENT_RETURN_URL_COOKIE_NAME);

  if (!returnUrlCookie?.value) {
    return null;
  }

  return validateReturnUrlCookie(returnUrlCookie.value);
}

/**
 * Retrieves and clears the payment return URL cookie.
 * Returns null if no valid return URL is found.
 */
export async function getAndClearPaymentReturnUrl(): Promise<string | null> {
  const cookieStore = await cookies();
  const returnUrlCookie = cookieStore.get(PAYMENT_RETURN_URL_COOKIE_NAME);

  if (!returnUrlCookie?.value) {
    return null;
  }

  // Clear the cookie immediately
  cookieStore.delete(PAYMENT_RETURN_URL_COOKIE_NAME);

  // Validate and normalize the URL before returning it
  return validateReturnUrlCookie(returnUrlCookie.value);
}

/**
 * Clears the payment return URL cookie without retrieving it.
 */
export async function clearPaymentReturnUrl(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(PAYMENT_RETURN_URL_COOKIE_NAME);
}
