const NO_STORE = 'private, no-store';

export function factoryJsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> }
): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      'Cache-Control': NO_STORE,
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      ...init?.headers,
    },
  });
}

export function factoryErrorResponse(status: number, error: string): Response {
  return factoryJsonResponse({ error }, { status });
}

export function factoryHeadNotAllowed(allow: string): Response {
  return new Response(null, {
    status: 405,
    headers: { 'Cache-Control': NO_STORE, Allow: allow },
  });
}
