import { appleAppSiteAssociationDocument } from '@kilocode/app-shared/universal-links';

const BODY = JSON.stringify(appleAppSiteAssociationDocument());

const HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'public, max-age=3600',
};

export function GET(): Response {
  return new Response(BODY, { status: 200, headers: HEADERS });
}

export function HEAD(): Response {
  return new Response(null, { status: 200, headers: HEADERS });
}
