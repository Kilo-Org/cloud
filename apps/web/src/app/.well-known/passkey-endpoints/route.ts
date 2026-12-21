import { APP_URL } from '@kilocode/web-shared/lib/constants';

// Password managers and browsers fetch this document cross-origin without credentials.
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'public, max-age=300',
  'Access-Control-Allow-Origin': '*',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

/**
 * Passkey endpoints discovery document (`/.well-known/passkey-endpoints`): password managers use
 * it to find where a user enrolls and manages passkeys. Both are the connected-accounts page,
 * which asks a signed-out browser to sign in first. The document is public and identical for
 * every request.
 */
export function GET(): Response {
  const connectedAccounts = new URL('/connected-accounts', APP_URL).toString();
  return new Response(JSON.stringify({ enroll: connectedAccounts, manage: connectedAccounts }), {
    status: 200,
    headers: HEADERS,
  });
}

export function HEAD(): Response {
  return new Response(null, { status: 200, headers: HEADERS });
}
