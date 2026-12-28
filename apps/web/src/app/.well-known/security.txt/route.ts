/**
 * RFC 9116 security.txt describing how to report a vulnerability, grounded in SECURITY.md.
 * Built as a plain text document with explicit Content-Type and Cache-Control headers.
 */
import { SECURITY_EMAIL } from '@kilocode/app-shared/support';

const SECURITY_TXT = [
  'Contact: https://github.com/Kilo-Org/cloud/security/advisories/new',
  `Contact: mailto:${SECURITY_EMAIL}`,
  'Expires: 2027-12-01T00:00:00Z',
  'Preferred-Languages: en',
  'Canonical: https://app.kilo.ai/.well-known/security.txt',
  'Policy: https://github.com/Kilo-Org/cloud/blob/main/SECURITY.md',
  '',
].join('\n');

const HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'public, max-age=3600',
};

export function GET(): Response {
  return new Response(SECURITY_TXT, { status: 200, headers: HEADERS });
}

export function HEAD(): Response {
  return new Response(null, { status: 200, headers: HEADERS });
}
