import { load } from 'js-yaml';
import { NextResponse } from 'next/server';

export const MARKETPLACE_CATALOG_KINDS = ['agents', 'mcps', 'modes', 'plugins', 'skills'] as const;

export type MarketplaceCatalogKind = (typeof MARKETPLACE_CATALOG_KINDS)[number];

const MARKETPLACE_RAW_BASE_URL =
  'https://raw.githubusercontent.com/Kilo-Org/kilo-marketplace/main';

/**
 * Fixed allowlist of upstream catalog locations. Callers select a catalog by
 * kind and can never supply an arbitrary URL or credentials.
 */
export const MARKETPLACE_CATALOG_URLS: Readonly<Record<MarketplaceCatalogKind, string>> = {
  agents: `${MARKETPLACE_RAW_BASE_URL}/agents/marketplace.yaml`,
  mcps: `${MARKETPLACE_RAW_BASE_URL}/mcps/marketplace.yaml`,
  modes: `${MARKETPLACE_RAW_BASE_URL}/modes/marketplace.yaml`,
  plugins: `${MARKETPLACE_RAW_BASE_URL}/plugins/marketplace.yaml`,
  skills: `${MARKETPLACE_RAW_BASE_URL}/skills/marketplace.yaml`,
};

export const MARKETPLACE_CATALOG_TIMEOUT_MS = 10_000;
export const MARKETPLACE_CATALOG_FALLBACK_YAML = 'items: []\n';
export const MARKETPLACE_CATALOG_CACHE_CONTROL = 'public, max-age=3600, s-maxage=3600';
export const MARKETPLACE_CATALOG_SKILLS_CACHE_CONTROL =
  'public, max-age=3600, s-maxage=3600, stale-while-revalidate=3600';

const YAML_CONTENT_TYPE = 'application/x-yaml';

export type MarketplaceCatalogFetchInit = {
  next?: { revalidate: number };
  signal?: AbortSignal;
};

export class MarketplaceCatalogError extends Error {
  readonly upstreamStatus?: number;

  constructor(message: string, options?: { upstreamStatus?: number; cause?: unknown }) {
    super(message);
    this.name = 'MarketplaceCatalogError';
    this.upstreamStatus = options?.upstreamStatus;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export async function fetchMarketplaceCatalogYaml(
  kind: MarketplaceCatalogKind,
  init?: MarketplaceCatalogFetchInit
): Promise<string> {
  const url = MARKETPLACE_CATALOG_URLS[kind];
  let response: Response;
  try {
    response = init === undefined ? await fetch(url) : await fetch(url, init);
  } catch (error) {
    throw new MarketplaceCatalogError(`Failed to fetch the ${kind} marketplace catalog`, {
      cause: error,
    });
  }
  if (!response.ok) {
    throw new MarketplaceCatalogError(
      `Failed to fetch the ${kind} marketplace catalog: ${response.status} ${response.statusText}`,
      { upstreamStatus: response.status }
    );
  }
  return response.text();
}

export function parseMarketplaceCatalogYaml(
  kind: MarketplaceCatalogKind,
  yaml: string
): { items: unknown[]; yaml: string } {
  let parsed: unknown;
  try {
    parsed = load(yaml);
  } catch (error) {
    throw new MarketplaceCatalogError(`Malformed ${kind} marketplace catalog YAML`, {
      cause: error,
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MarketplaceCatalogError(`Unexpected ${kind} marketplace catalog shape`);
  }
  const { items } = parsed as { items?: unknown };
  if (!Array.isArray(items)) {
    throw new MarketplaceCatalogError(`Unexpected ${kind} marketplace catalog shape`);
  }
  return { items, yaml };
}

export type MarketplaceCatalogRestOptions = {
  fetchInit?: MarketplaceCatalogFetchInit;
  successCacheControl?: string;
  errorCacheControl?: string;
};

/**
 * Shared REST handler body for the marketplace catalog routes. Successful
 * responses pass through the upstream YAML with the route's cache headers;
 * failures preserve the route's empty-YAML fallback and status semantics.
 */
export async function marketplaceCatalogRestResponse(
  kind: MarketplaceCatalogKind,
  options: MarketplaceCatalogRestOptions = {}
): Promise<NextResponse> {
  try {
    const yaml = await fetchMarketplaceCatalogYaml(kind, options.fetchInit);
    return new NextResponse(yaml, {
      headers: {
        'Content-Type': YAML_CONTENT_TYPE,
        'Cache-Control': options.successCacheControl ?? MARKETPLACE_CATALOG_CACHE_CONTROL,
      },
    });
  } catch (error) {
    const upstreamStatus =
      error instanceof MarketplaceCatalogError ? error.upstreamStatus : undefined;
    if (upstreamStatus !== undefined) {
      console.error(
        `Failed to fetch ${kind} from GitHub: ${upstreamStatus} ${
          error instanceof Error ? error.message : ''
        }`
      );
    } else {
      console.error(`Error fetching ${kind} marketplace data:`, error);
    }
    const headers: Record<string, string> = { 'Content-Type': YAML_CONTENT_TYPE };
    if (options.errorCacheControl !== undefined) {
      headers['Cache-Control'] = options.errorCacheControl;
    }
    return new NextResponse(MARKETPLACE_CATALOG_FALLBACK_YAML, {
      status: upstreamStatus ?? 500,
      headers,
    });
  }
}
