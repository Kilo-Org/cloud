/**
 * The well-known URL for changing passwords (W3C "A Well-Known URL for Changing Passwords"): a
 * password manager sends the user here to update a credential. Kilo has no password; the account's
 * sign-in methods and passkeys are managed on the connected-accounts page, which asks a signed-out
 * browser to sign in first.
 */
export function GET(): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: '/connected-accounts', 'Cache-Control': 'no-store' },
  });
}

export const HEAD = GET;
