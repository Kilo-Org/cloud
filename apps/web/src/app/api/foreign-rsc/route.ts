import { FOREIGN_RSC_RESPONSE_HEADERS } from '../../../../foreign-rsc-rewrite.mjs';

export function GET(): Response {
  return new Response(null, { status: 204, headers: FOREIGN_RSC_RESPONSE_HEADERS });
}

export function HEAD(): Response {
  return new Response(null, { status: 204, headers: FOREIGN_RSC_RESPONSE_HEADERS });
}
