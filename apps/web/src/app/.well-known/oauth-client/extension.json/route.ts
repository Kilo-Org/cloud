import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import {
  KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
  KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS,
} from '@kilocode/uts-contracts';

// Authorization servers fetch this document cross-origin without cookies or auth headers.
const CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Accept, Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

const CACHE_CONTROL = 'public, max-age=3600';

const EXTENSION_CLIENT_METADATA = {
  client_id: KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
  client_name: 'Kilo Extension',
  client_uri: 'https://kilo.ai',
  redirect_uris: KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS,
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
};

const EXTENSION_CLIENT_METADATA_BODY = JSON.stringify(EXTENSION_CLIENT_METADATA);

const EXTENSION_CLIENT_METADATA_ETAG = `"${createHash('sha256')
  .update(EXTENSION_CLIENT_METADATA_BODY)
  .digest('hex')}"`;

function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  for (const part of trimmed.split(',')) {
    if (part.trim().replace(/^W\//, '') === etag) return true;
  }
  return false;
}

function serveClientMetadata(request: NextRequest, headOnly: boolean): Response {
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    'Cache-Control': CACHE_CONTROL,
    ETag: EXTENSION_CLIENT_METADATA_ETAG,
  };
  if (ifNoneMatchMatches(request.headers.get('if-none-match'), EXTENSION_CLIENT_METADATA_ETAG)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(headOnly ? null : EXTENSION_CLIENT_METADATA_BODY, {
    status: 200,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

export function GET(request: NextRequest): Response {
  return serveClientMetadata(request, false);
}

export function HEAD(request: NextRequest): Response {
  return serveClientMetadata(request, true);
}

export function OPTIONS(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS_HEADERS,
      'Access-Control-Allow-Headers': 'Accept, Content-Type, If-None-Match',
      'Access-Control-Max-Age': '86400',
      'Cache-Control': 'no-store',
    },
  });
}
