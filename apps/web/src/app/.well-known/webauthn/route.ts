import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { isConfirmedVercelProduction } from '@kilocode/web-shared/lib/sts-deployment';
import { type NextRequest, NextResponse } from 'next/server';
import { webAuthnRelatedOrigins } from '@/lib/auth/webauthn-related-origins';

// Related-origin callers fetch this document cross-origin without credentials.
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'cross-origin-resource-policy': 'cross-origin',
};

const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  'access-control-allow-headers': 'Accept',
  'access-control-max-age': '86400',
  'cache-control': 'no-store',
};

/**
 * WebAuthn related origins for the app's passkey relying party (`webauthn-related-origins.ts`).
 * The browser fetches this without cookies or a referrer and requires a 200 with the
 * `application/json` content type, so every other answer is a refusal.
 */
export function GET(request: NextRequest): NextResponse {
  const document = isConfirmedVercelProduction(process.env)
    ? webAuthnRelatedOrigins({
        appUrl: APP_URL,
        requestHost: request.headers.get('host'),
      })
    : null;
  if (!document) {
    return new NextResponse(null, {
      status: 404,
      headers: { ...CORS_HEADERS, 'cache-control': 'no-store' },
    });
  }
  return NextResponse.json(document, {
    headers: { ...CORS_HEADERS, 'cache-control': 'public, max-age=300' },
  });
}

export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: PREFLIGHT_HEADERS });
}
