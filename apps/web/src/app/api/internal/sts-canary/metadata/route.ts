import { NextResponse } from 'next/server';
import { STS_URL, USAGE_INGEST_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { stsCanaryConfiguration } from '@/lib/sts-canary';

/**
 * RFC 9728 §3.1 protected-resource metadata for the STS canary route, served at
 * `/.well-known/oauth-protected-resource/api/internal/sts-canary` through the exact rewrite in
 * `next.config.mjs`. It describes that resource alone: `web:sts.canary` tokens from this
 * deployment's STS issuer, sent in the `Authorization` header. Invalid configuration answers 503
 * and never another resource's document.
 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  // The document exists only when the canary route itself would run: a production deployment
  // configured with the staging STS_URL must not advertise a resource that answers 503.
  const config = stsCanaryConfiguration(process.env, APP_URL, STS_URL, USAGE_INGEST_URL);
  if (config === null) {
    return NextResponse.json(
      {
        error:
          'sts canary metadata is not configured: an HTTPS APP_URL, a known HTTPS STS_URL, and the matching USAGE_INGEST_URL are required',
      },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    );
  }
  return NextResponse.json(config.document, {
    headers: { 'cache-control': 'public, max-age=300' },
  });
}
