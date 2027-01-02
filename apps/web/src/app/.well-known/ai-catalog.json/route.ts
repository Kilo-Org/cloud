import {
  AI_CATALOG_MEDIA_TYPE,
  KILO_MCP_PUBLIC_ORIGIN,
  buildAiCatalog,
} from '@kilocode/uts-contracts';
import { createCatalogResponder } from '@/lib/well-known-catalog';
import type { NextRequest } from 'next/server';

const AI_CATALOG_BODY = JSON.stringify(buildAiCatalog(KILO_MCP_PUBLIC_ORIGIN));

const responder = createCatalogResponder({
  body: AI_CATALOG_BODY,
  mediaType: AI_CATALOG_MEDIA_TYPE,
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
