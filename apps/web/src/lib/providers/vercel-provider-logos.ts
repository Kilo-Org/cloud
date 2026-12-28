import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import type { NormalizedProvider } from '@kilocode/db/schema-types';
import { isVercelLogoUrl, providerInitialsUrl } from './vercel-logo-url';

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
  return logos;
}

// Vercel embeds logoUrls in its Next.js Flight data, not the gateway models API.
// Reassemble the text chunks before parsing records: script boundaries can split a URL.
function extractLogos(html: string): Map<string, string> {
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
    const valid = parseLogos(logos);
    if (valid.size) return valid;
  }
  throw new Error('Missing Vercel provider logo metadata');
}

export async function fetchVercelProviderLogos(): Promise<ReadonlyMap<string, string>> {
  try {
    const signal = AbortSignal.timeout(5_000);
    const response = await fetch(catalogUrl, {
      headers: { accept: 'text/html' },
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    if (!response.ok || !response.body) throw new Error('Vercel catalog unavailable');
    const body = await readBoundedBody(response.body, 8 * 1024 * 1024, { signal });
    if (!body.ok) throw new Error(`Cannot read Vercel catalog: ${body.reason}`);
    return extractLogos(new TextDecoder().decode(body.bytes));
  } catch {
    console.warn('[sync-providers] Vercel logos unavailable; keeping previous provider icons');
    return new Map();
  }
}

export function vercelProviderIcon(
  slug: string,
  logoUrl?: string
): NonNullable<NormalizedProvider['icon']> {
  return {
    url: logoUrl ?? providerInitialsUrl(slug),
    className: 'rounded-sm',
    ...(logoUrl && slug === 'quiverai' && { treatment: 'mono' }),
  };
}

/** Carry forward only a trusted logo for the same slug, never a stale provider or policy. */
export function retainPreviousVercelLogos(
  providers: NormalizedProvider[],
  previous: NormalizedProvider[]
) {
  const previousUrls = new Map(previous.map(provider => [provider.slug, provider.icon?.url]));
  for (const provider of providers) {
    const url = previousUrls.get(provider.slug);
    if (url && isVercelLogoUrl(url) && provider.icon?.url === providerInitialsUrl(provider.slug)) {
      provider.icon = vercelProviderIcon(provider.slug, url);
    }
  }
}
