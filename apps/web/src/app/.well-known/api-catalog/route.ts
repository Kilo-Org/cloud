import { createHash } from 'node:crypto';
import { AI_CATALOG_MEDIA_TYPE } from '@kilocode/uts-contracts';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type { NextRequest } from 'next/server';

const CACHE_CONTROL = 'public, max-age=3600';
const API_CATALOG_MEDIA_TYPE =
  'application/linkset+json; profile="https://www.rfc-editor.org/rfc/rfc9727"';

const CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

const API_CATALOG_BODY = JSON.stringify({
  linkset: [
    {
      anchor: APP_URL,
      'service-desc': [
        {
          href: `${APP_URL}/api/openapi.json`,
          type: 'application/json',
        },
        {
          href: `${APP_URL}/.well-known/ai-catalog.json`,
          type: AI_CATALOG_MEDIA_TYPE,
        },
      ],
      'service-doc': [
        {
          href: `${APP_URL}/api/docs`,
          type: 'text/html',
        },
      ],
    },
  ],
});

const API_CATALOG_ETAG = `"${createHash('sha256').update(API_CATALOG_BODY).digest('hex').slice(0, 32)}"`;

function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  for (const part of trimmed.split(',')) {
    if (part.trim().replace(/^W\//, '') === etag) return true;
  }
  return false;
}

function serveCatalog(request: NextRequest, headOnly: boolean): Response {
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    'Cache-Control': CACHE_CONTROL,
    ETag: API_CATALOG_ETAG,
  };
  if (ifNoneMatchMatches(request.headers.get('if-none-match'), API_CATALOG_ETAG)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(headOnly ? null : API_CATALOG_BODY, {
    status: 200,
    headers: { ...headers, 'Content-Type': API_CATALOG_MEDIA_TYPE },
  });
}

export function GET(request: NextRequest): Response {
  return serveCatalog(request, false);
}

export function HEAD(request: NextRequest): Response {
  return serveCatalog(request, true);
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
