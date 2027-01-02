import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';

const CACHE_CONTROL = 'public, max-age=3600';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
} as const;

export function createCatalogResponder({
  body,
  mediaType,
  extraCorsHeaders = {},
}: {
  body: string;
  mediaType: string;
  extraCorsHeaders?: Readonly<Record<string, string>>;
}) {
  const corsHeaders = { ...CORS_HEADERS, ...extraCorsHeaders };
  const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;

  function respond(request: NextRequest, headOnly: boolean): Response {
    const headers = { ...corsHeaders, 'Cache-Control': CACHE_CONTROL, ETag: etag };
    const ifNoneMatch = request.headers.get('if-none-match')?.trim();
    const matches =
      ifNoneMatch === '*' ||
      (ifNoneMatch?.split(',').some(part => part.trim().replace(/^W\//, '') === etag) ?? false);
    if (matches) return new Response(null, { status: 304, headers });
    return new Response(headOnly ? null : body, {
      status: 200,
      headers: { ...headers, 'Content-Type': mediaType },
    });
  }

  return {
    GET: (request: NextRequest) => respond(request, false),
    HEAD: (request: NextRequest) => respond(request, true),
    OPTIONS: () => new Response(null, { status: 204, headers: corsHeaders }),
  };
}
