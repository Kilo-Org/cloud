import { NextResponse } from 'next/server';
import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog-urls';

type MarketplaceCatalog = keyof typeof MARKETPLACE_CATALOG_URLS;

const CATALOG_LABELS: Record<MarketplaceCatalog, string> = {
  agents: 'agents',
  mcps: 'MCPs',
  modes: 'modes',
  plugins: 'plugins',
  skills: 'skills',
};

const YAML_HEADERS = {
  'Content-Type': 'application/x-yaml',
} as const;

const CACHED_YAML_HEADERS = {
  ...YAML_HEADERS,
  'Cache-Control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=3600',
} as const;

const UNCACHED_YAML_HEADERS = {
  ...YAML_HEADERS,
  'Cache-Control': 'no-store',
} as const;

export async function proxyMarketplaceCatalog(catalog: MarketplaceCatalog) {
  const label = CATALOG_LABELS[catalog];

  try {
    const response = await fetch(MARKETPLACE_CATALOG_URLS[catalog], {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error(
        `Failed to fetch ${label} from GitHub: ${response.status} ${response.statusText}`
      );
      return new NextResponse('items: []\n', {
        status: response.status,
        headers: UNCACHED_YAML_HEADERS,
      });
    }

    const yamlContent = await response.text();

    return new NextResponse(yamlContent, {
      headers: CACHED_YAML_HEADERS,
    });
  } catch (error) {
    console.error(`Error fetching ${label} marketplace data:`, error);

    return new NextResponse('items: []\n', {
      status: 500,
      headers: UNCACHED_YAML_HEADERS,
    });
  }
}
