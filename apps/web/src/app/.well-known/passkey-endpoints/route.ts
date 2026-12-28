import { APP_URL } from '@kilocode/web-shared/lib/constants';

// Password managers fetch this document cross-origin without credentials.
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'cross-origin-resource-policy': 'cross-origin',
};

const RESPONSE_HEADERS = {
  ...CORS_HEADERS,
  'cache-control': 'public, max-age=300',
  'content-type': 'application/json',
};

const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  'access-control-allow-headers': 'Accept',
  'access-control-max-age': '86400',
  'cache-control': 'no-store',
};

/**
 * W3C Passkey Endpoints discovery document. Password managers use it to find where users enroll
 * and manage passkeys. Both URLs resolve against the configured app origin rather than the
 * request host.
 */
export function GET(): Response {
  const connectedAccounts = new URL('/connected-accounts', APP_URL).toString();
  return new Response(JSON.stringify({ enroll: connectedAccounts, manage: connectedAccounts }), {
    status: 200,
    headers: RESPONSE_HEADERS,
  });
}

export function HEAD(): Response {
  return new Response(null, { status: 200, headers: RESPONSE_HEADERS });
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });
}
