import { createHash } from 'node:crypto';
import {
  AI_CATALOG_MEDIA_TYPE,
  buildAiCatalog,
  DISCOVERY_CACHE_CONTROL,
  DISCOVERY_CORS_HEADERS,
} from '@kilocode/uts-contracts';
import type { NextRequest } from 'next/server';

const AI_CATALOG_ORIGIN = 'https://mcp.kiloapps.io';

const AI_CATALOG_BODY = JSON.stringify(buildAiCatalog(AI_CATALOG_ORIGIN));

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
    ...DISCOVERY_CORS_HEADERS,
    'Cache-Control': DISCOVERY_CACHE_CONTROL,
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
  return new Response(null, { status: 204, headers: DISCOVERY_CORS_HEADERS });
}
