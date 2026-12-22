import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  assertMinimumCount,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { isVercelLogoUrl } from '@/lib/providers/vercel-logo-url';

const catalogUrl = 'https://vercel.com/ai-gateway/models';

function parseLogos(raw: unknown): Map<string, string> {
  const logos = new Map<string, string>();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [slug, url] of Object.entries(raw)) {
      if (/^[a-z0-9][a-z0-9._-]*$/i.test(slug) && typeof url === 'string' && isVercelLogoUrl(url)) {
        logos.set(slug, url);
      }
    }
  }
  // A truncated or changed page must not replace the last usable map.
  assertMinimumCount(catalogUrl, logos.size, 50);
  return logos;
}

// Vercel embeds logoUrls in its Next.js Flight data, not the gateway models API.
// Reassemble the text chunks before parsing records: script boundaries can split a URL.
function extractLogos(html: string): unknown {
  const chunks: string[] = [];
  for (const match of html.matchAll(/self\.__next_f\.push\((\[1,.*?\])\)<\/script>/g)) {
    const chunk: unknown = JSON.parse(match[1]);
    if (Array.isArray(chunk) && typeof chunk[1] === 'string') chunks.push(chunk[1]);
  }
  for (const line of chunks.join('').split('\n')) {
    if (!line.includes('"logoUrls":')) continue;
    let logos: unknown;
    JSON.parse(line.slice(line.indexOf(':') + 1), (key, value: unknown) => {
      if (key === 'logoUrls') logos = value;
      return value;
    });
    if (logos) return Object.fromEntries(parseLogos(logos));
  }
  throw new Error('Missing Vercel provider logo metadata');
}

export const vercelProviderLogosSource: MetadataSource<ReadonlyMap<string, string>> = {
  url: catalogUrl,
  headers: () => ({ accept: 'text/html' }),
  timeoutMs: 10_000,
  async readBody(response, signal) {
    if (!response.body) throw new Error('Empty Vercel catalog');
    const body = await readBoundedBody(response.body, 8 * 1024 * 1024, { signal });
    if (!body.ok) throw new Error(`Cannot read Vercel catalog: ${body.reason}`);
    return extractLogos(new TextDecoder().decode(body.bytes));
  },
  parse: parseLogos,
};
