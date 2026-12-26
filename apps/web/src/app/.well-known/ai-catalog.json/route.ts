import { createHash } from 'node:crypto';
import {
  AI_CATALOG_MEDIA_TYPE,
  KILO_MCP_PUBLIC_ORIGIN,
  buildAiCatalog,
} from '@kilocode/uts-contracts';
import type { NextRequest } from 'next/server';

const CACHE_CONTROL = 'public, max-age=3600';

const CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
};

const AI_CATALOG_BODY = JSON.stringify(buildAiCatalog(KILO_MCP_PUBLIC_ORIGIN));

const AI_CATALOG_ETAG = `"${createHash('sha256').update(AI_CATALOG_BODY).digest('hex').slice(0, 32)}"`;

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
    ETag: AI_CATALOG_ETAG,
  };
  if (ifNoneMatchMatches(request.headers.get('if-none-match'), AI_CATALOG_ETAG)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(headOnly ? null : AI_CATALOG_BODY, {
    status: 200,
    headers: { ...headers, 'Content-Type': AI_CATALOG_MEDIA_TYPE },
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
