export const PAYMENT_RETURN_URL_COOKIE_NAME = 'payment-return-url';
export const PAYMENT_RETURN_URL_COOKIE_MAX_AGE = 60 * 30; // 30 minutes

export function paymentReturnUrlCookieOptions(maxAge = PAYMENT_RETURN_URL_COOKIE_MAX_AGE) {
  const isDev = process.env.NODE_ENV === 'development';
  return {
    httpOnly: true,
    secure: !isDev,
    sameSite: isDev ? ('lax' as const) : ('none' as const),
    maxAge,
    path: '/',
  };
}
