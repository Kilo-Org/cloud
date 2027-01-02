import { AI_CATALOG_MEDIA_TYPE } from '@kilocode/uts-contracts';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { createCatalogResponder } from '@/lib/well-known-catalog';
import type { NextRequest } from 'next/server';

const API_CATALOG_MEDIA_TYPE =
  'application/linkset+json; profile="https://www.rfc-editor.org/rfc/rfc9727"';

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

const responder = createCatalogResponder({
  body: API_CATALOG_BODY,
  mediaType: API_CATALOG_MEDIA_TYPE,
  extraCorsHeaders: {
    'Cross-Origin-Resource-Policy': 'cross-origin',
  },
});

export function GET(request: NextRequest): Response {
  return responder.GET(request);
}

export function HEAD(request: NextRequest): Response {
  return responder.HEAD(request);
}

export function OPTIONS(): Response {
  return responder.OPTIONS();
}
