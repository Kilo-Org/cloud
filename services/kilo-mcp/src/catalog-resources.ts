/**
 * MCP Resource Templates (`kilo://catalog/{area}`, `kilo://catalog/endpoint/{path}`)
 * and Argument Completions (`completion/complete`) backed directly by the
 * connection's active bundled catalog (zero upstream calls).
 *
 * Security invariant: every listing, read, and completion strictly respects
 * `activeCatalog` and `includeGuarded` (`auth.adminEnabled === true`), so
 * non-admin and scoped UTS connections never learn about hidden endpoints.
 */
import { z } from 'zod';
import { isGuardedRow } from './search';
import type { Catalog, CatalogRow } from './types';

export const CATALOG_AREA_TEMPLATE_URI = 'kilo://catalog/{area}';
export const CATALOG_ENDPOINT_TEMPLATE_URI = 'kilo://catalog/endpoint/{path}';

const AREA_URI_PREFIX = 'kilo://catalog/';
const ENDPOINT_URI_PREFIX = 'kilo://catalog/endpoint/';
const MAX_COMPLETION_VALUES = 100;

export type ResourceTemplateEntry = {
  uriTemplate: string;
  name: string;
  title: string;
  description: string;
  mimeType: 'application/json';
};

export const completionCompleteParamsSchema = z
  .object({
    ref: z.discriminatedUnion('type', [
      z.object({ type: z.literal('ref/resource'), uri: z.string().trim().min(1) }).passthrough(),
      z.object({ type: z.literal('ref/prompt'), name: z.string().trim().min(1) }).passthrough(),
    ]),
    argument: z
      .object({
        name: z.string().trim().min(1),
        value: z.string(),
      })
      .passthrough(),
  })
  .passthrough();

export type CompletionResult = {
  completion: {
    values: string[];
    total: number;
    hasMore: boolean;
  };
};

/** Resource templates exposed on general/UTS catalog connections. */
export function listCatalogResourceTemplates(): ResourceTemplateEntry[] {
  return [
    {
      uriTemplate: CATALOG_AREA_TEMPLATE_URI,
      name: 'kilo-catalog-area',
      title: 'Kilo API Catalog Area',
      description:
        'List Kilo API catalog endpoints and summaries in an area (first path segment, e.g. "models" or "organizations").',
      mimeType: 'application/json',
    },
    {
      uriTemplate: CATALOG_ENDPOINT_TEMPLATE_URI,
      name: 'kilo-catalog-endpoint',
      title: 'Kilo API Endpoint Schema',
      description:
        'Read the metadata and JSON Schema input specification for one Kilo API catalog endpoint.',
      mimeType: 'application/json',
    },
  ];
}

function visibleRows(catalog: Catalog, includeGuarded: boolean): CatalogRow[] {
  const rows: CatalogRow[] = [];
  for (const row of Object.values(catalog)) {
    if (!includeGuarded && isGuardedRow(row)) continue;
    rows.push(row);
  }
  return rows;
}

type CatalogView = {
  areas: readonly string[];
  paths: readonly string[];
  endpointsByArea: ReadonlyMap<string, readonly CatalogRow[]>;
};

const catalogViewCache = new WeakMap<Catalog, { public?: CatalogView; guarded?: CatalogView }>();

function viewFor(catalog: Catalog, includeGuarded: boolean): CatalogView {
  let cached = catalogViewCache.get(catalog);
  if (!cached) {
    cached = {};
    catalogViewCache.set(catalog, cached);
  }
  const cacheKey = includeGuarded ? 'guarded' : 'public';
  const existing = cached[cacheKey];
  if (existing) return existing;

  const rows = visibleRows(catalog, includeGuarded);
  const areas = new Set<string>();
  const endpointsByArea = new Map<string, CatalogRow[]>();
  const addEndpoint = (area: string, row: CatalogRow) => {
    let endpoints = endpointsByArea.get(area);
    if (!endpoints) {
      endpoints = [];
      endpointsByArea.set(area, endpoints);
    }
    endpoints.push(row);
  };

  for (const row of rows) {
    const path = row.path;
    const dot = path.indexOf('.');
    areas.add(dot > 0 ? path.slice(0, dot) : path);
    addEndpoint(path, row);
    for (let index = path.indexOf('.'); index > 0; index = path.indexOf('.', index + 1)) {
      addEndpoint(path.slice(0, index), row);
    }
  }

  for (const endpoints of endpointsByArea.values()) {
    endpoints.sort((a, b) => a.path.localeCompare(b.path));
  }

  const view: CatalogView = {
    areas: [...areas].sort(),
    paths: rows.map(row => row.path).sort(),
    endpointsByArea,
  };
  cached[cacheKey] = view;
  return view;
}

/** Distinct sorted area names (first dot-segment) visible in `catalog`. */
export function listCatalogAreas(catalog: Catalog, includeGuarded: boolean): string[] {
  return [...viewFor(catalog, includeGuarded).areas];
}

/**
 * Read a `kilo://catalog/{area}` or `kilo://catalog/endpoint/{path}` resource,
 * returning `null` when the URI does not match or the target is hidden/unknown.
 */
export function readCatalogResource(
  uri: string,
  catalog: Catalog,
  includeGuarded: boolean
): { uri: string; mimeType: 'application/json'; text: string } | null {
  if (!uri.startsWith(AREA_URI_PREFIX)) return null;

  if (uri.startsWith(ENDPOINT_URI_PREFIX)) {
    const rawPath = uri.slice(ENDPOINT_URI_PREFIX.length);
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      return null;
    }
    if (!path || !Object.prototype.hasOwnProperty.call(catalog, path)) return null;
    const row = catalog[path];
    if (!row || (!includeGuarded && isGuardedRow(row))) return null;
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify({
        path: row.path,
        kind: row.kind,
        summary: row.summary,
        tags: row.tags,
        inputSchema: row.inputSchema,
        ...(isGuardedRow(row) ? { requiresApproval: true } : {}),
      }),
    };
  }

  const rawArea = uri.slice(AREA_URI_PREFIX.length);
  if (!rawArea || rawArea.includes('/')) return null;
  let area: string;
  try {
    area = decodeURIComponent(rawArea);
  } catch {
    return null;
  }
  const matchingRows = viewFor(catalog, includeGuarded).endpointsByArea.get(area);
  if (!matchingRows || matchingRows.length === 0) return null;
  const endpoints = matchingRows.map(row => ({
    path: row.path,
    kind: row.kind,
    summary: row.summary,
    tags: row.tags,
    ...(isGuardedRow(row) ? { requiresApproval: true } : {}),
  }));
  return {
    uri,
    mimeType: 'application/json',
    text: JSON.stringify({ area, count: endpoints.length, endpoints }),
  };
}

/** Rank and cap candidate completions (prefix matches before substring matches). */
export function filterCompletions(candidates: readonly string[], query: string): CompletionResult {
  const needle = query.trim().toLowerCase();
  const prefixMatches: string[] = [];
  const substringMatches: string[] = [];
  for (const item of candidates) {
    const lower = item.toLowerCase();
    if (!needle || lower.startsWith(needle)) {
      prefixMatches.push(item);
    } else if (lower.includes(needle)) {
      substringMatches.push(item);
    }
  }
  const ordered = [...prefixMatches, ...substringMatches];
  const values = ordered.slice(0, MAX_COMPLETION_VALUES);
  return {
    completion: {
      values,
      total: ordered.length,
      hasMore: ordered.length > values.length,
    },
  };
}

/** Complete an argument for `kilo://catalog/{area}` or `kilo://catalog/endpoint/{path}`. */
export function completeCatalogResourceArgument(options: {
  uriTemplate: string;
  argumentName: string;
  value: string;
  catalog: Catalog;
  includeGuarded: boolean;
}): CompletionResult | null {
  const { uriTemplate, argumentName, value, catalog, includeGuarded } = options;
  if (uriTemplate === CATALOG_AREA_TEMPLATE_URI && argumentName === 'area') {
    return filterCompletions(viewFor(catalog, includeGuarded).areas, value);
  }
  if (uriTemplate === CATALOG_ENDPOINT_TEMPLATE_URI && argumentName === 'path') {
    return filterCompletions(viewFor(catalog, includeGuarded).paths, value);
  }
  return null;
}
