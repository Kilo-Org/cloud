import { GET, HEAD } from '@/app/.well-known/security.txt/route';
import { SECURITY_EMAIL } from '@kilocode/app-shared/support';

const REQUIRED_FIELDS = [
  'Contact',
  'Expires',
  'Preferred-Languages',
  'Canonical',
  'Policy',
] as const;

function parse(text: string): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const separator = line.indexOf(':');
    expect(separator).toBeGreaterThan(0);
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    expect(value.length).toBeGreaterThan(0);
    fields.set(name, [...(fields.get(name) ?? []), value]);
  }
  return fields;
}

describe('/.well-known/security.txt', () => {
  it('GET serves an RFC 9116 document with plain text content type and cache headers', async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    const text = await response.text();
    expect(text.endsWith('\n')).toBe(true);
    expect(text).not.toContain('\r');
    expect(text).not.toContain('\u0000');
  });

  it('HEAD returns the same status and headers with no body', async () => {
    const response = HEAD();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(response.body).toBeNull();
  });

  it('contains valid RFC 9116 fields grounded in SECURITY.md', async () => {
    const fields = parse(await GET().text());

    for (const name of REQUIRED_FIELDS) {
      expect(fields.get(name)?.length ?? 0).toBeGreaterThan(0);
    }

    expect(fields.get('Preferred-Languages')).toHaveLength(1);
    expect(fields.get('Preferred-Languages')?.[0]).toBe('en');
    expect(fields.get('Expires')).toHaveLength(1);

    const contacts = fields.get('Contact') ?? [];
    expect(contacts[0]).toBe('https://github.com/Kilo-Org/cloud/security/advisories/new');
    expect(contacts[1]).toBe(`mailto:${SECURITY_EMAIL}`);
    for (const uri of contacts) {
      expect(uri).toMatch(/^(https:\/\/|mailto:)/);
    }

    expect(fields.get('Canonical')?.[0]).toBe('https://app.kilo.ai/.well-known/security.txt');
    expect(fields.get('Policy')?.[0]).toBe(
      'https://github.com/Kilo-Org/cloud/blob/main/SECURITY.md'
    );

    const expiresRaw = fields.get('Expires')?.[0] ?? '';
    expect(expiresRaw).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const expires = Date.parse(expiresRaw);
    expect(Number.isNaN(expires)).toBe(false);
    const now = Date.now();
    const oneMonth = 30 * 24 * 60 * 60 * 1000;
    const oneYear = 365 * 24 * 60 * 60 * 1000;
    expect(expires).toBeGreaterThan(now + oneMonth);
    expect(expires).toBeLessThanOrEqual(now + oneYear);
  });
});
