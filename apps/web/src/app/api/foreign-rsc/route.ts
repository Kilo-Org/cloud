const HEADERS = {
  'Cache-Control': 'no-store',
  Vary: 'RSC, Sec-Fetch-Site, Referer',
};

export function GET(): Response {
  return new Response(null, { status: 204, headers: HEADERS });
}

export function HEAD(): Response {
  return new Response(null, { status: 204, headers: HEADERS });
}
