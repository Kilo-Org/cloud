import { NextResponse } from 'next/server';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { resolveStsCanaryDiscovery } from '@/lib/sts-canary-metadata';

/**
 * RFC 9728 §3.1 protected-resource metadata for the STS canary route, served at
 * `/.well-known/oauth-protected-resource/api/internal/sts-canary` through the exact rewrite in
 * `next.config.mjs`. It describes that resource alone: `web:sts.canary` tokens from this
 * deployment's STS issuer, sent in the `Authorization` header. Invalid configuration answers 503
 * and never another resource's document.
 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  const discovery = resolveStsCanaryDiscovery(APP_URL, STS_URL);
  if (discovery === null) {
    return NextResponse.json(
      {
        error:
          'sts canary metadata is not configured: an HTTPS APP_URL and a known HTTPS STS_URL are required',
      },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    );
  }
  return NextResponse.json(discovery.document, {
    headers: { 'cache-control': 'public, max-age=300' },
  });
}
