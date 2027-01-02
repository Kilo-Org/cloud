import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import * as z from 'zod';
import { mcpIdentityKey, normalizePackageIdentifier, normalizeRemoteMcpUrl } from '../mcp-identity';
import { packageVersionSpecHint } from '../package-version-hint';
import type { McpCatalogItem, McpCatalogPage, McpCatalogVariant } from './types';
import { MCP_CATALOG_PAGE_SIZE, normalizeHomepageUrl } from './types';

export const MCP_REGISTRY_BASE_URL = 'https://registry.modelcontextprotocol.io/v0.1';

export const MCP_REGISTRY_SERVER_CACHE_TTL_MS = 5 * 60 * 1000;
export const MCP_REGISTRY_NOT_FOUND_CACHE_TTL_MS = 60 * 1000;
export const MCP_REGISTRY_SERVER_CACHE_MAX_SIZE = 500;

const MAX_REGISTRY_RESPONSE_BYTES = 2 * 1024 * 1024;

const OFFICIAL_META_KEY = 'io.modelcontextprotocol.registry/official';

type ServerCacheEntry = {
  item: McpCatalogItem | null;
  expiresAt: number;
};

const serverCache = new Map<string, ServerCacheEntry>();
const inFlightServers = new Map<string, Promise<McpCatalogItem | null>>();
let serverCacheGeneration = 0;

export function invalidateMcpRegistryServerCache(): void {
  serverCacheGeneration += 1;
  serverCache.clear();
  inFlightServers.clear();
}

function cacheServer(name: string, item: McpCatalogItem | null, ttlMs: number): void {
  if (!serverCache.has(name)) {
    while (serverCache.size >= MCP_REGISTRY_SERVER_CACHE_MAX_SIZE) {
      const oldest = serverCache.keys().next().value;
      if (oldest === undefined) break;
      serverCache.delete(oldest);
    }
  }
  serverCache.set(name, { item, expiresAt: Date.now() + ttlMs });
}

const RegistryPackageSchema = z.object({
  registryType: z.string(),
  identifier: z.string(),
  version: z.string().optional(),
  transport: z.object({ type: z.string() }).optional(),
});

const RegistryRemoteSchema = z.object({
  type: z.string(),
  url: z.string(),
});

const RegistryEntrySchema = z.object({
  server: z.object({
    name: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
    websiteUrl: z.string().optional(),
    repository: z.object({ url: z.string().optional() }).optional(),
    packages: z.array(RegistryPackageSchema).optional(),
    remotes: z.array(RegistryRemoteSchema).optional(),
  }),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const RegistryListSchema = z.object({
  servers: z.array(z.unknown()),
  metadata: z.object({ nextCursor: z.string().optional() }).optional(),
});

type RegistryEntry = z.infer<typeof RegistryEntrySchema>;
type RegistryPackage = z.infer<typeof RegistryPackageSchema>;
type RegistryRemote = z.infer<typeof RegistryRemoteSchema>;

const REMOTE_TRANSPORTS = new Set(['streamable-http', 'sse']);

function adaptPackage(pkg: RegistryPackage): McpCatalogVariant {
  const label = `${pkg.registryType}: ${pkg.identifier}`;
  if (pkg.registryType !== 'npm' && pkg.registryType !== 'pypi') {
    return {
      eligible: false,
      label,
      reason: `${pkg.registryType} packages aren’t supported yet.`,
    };
  }
  if (pkg.transport !== undefined && pkg.transport.type !== 'stdio') {
    return { eligible: false, label, reason: 'The package uses an HTTP transport.' };
  }
  const identifier = normalizePackageIdentifier(pkg.registryType, pkg.identifier);
  if (!identifier.ok) return { eligible: false, label, reason: identifier.reason };
  const target = {
    kind: 'package',
    ecosystem: pkg.registryType,
    identifier: identifier.value,
  } as const;
  return {
    eligible: true,
    label,
    identityKey: mcpIdentityKey(target),
    target,
    versionSpecHint: packageVersionSpecHint(pkg.registryType, pkg.version),
  };
}

function adaptRemote(remote: RegistryRemote): McpCatalogVariant {
  const label = `remote: ${remote.url}`;
  if (!REMOTE_TRANSPORTS.has(remote.type)) {
    return { eligible: false, label, reason: `The ${remote.type} transport isn’t supported.` };
  }
  const normalized = normalizeRemoteMcpUrl(remote.url);
  if (!normalized.ok) return { eligible: false, label, reason: normalized.reason };
  const target = { kind: 'remote', url: normalized.value } as const;
  return {
    eligible: true,
    label,
    identityKey: mcpIdentityKey(target),
    target,
    versionSpecHint: null,
  };
}

function isActive(entry: RegistryEntry): boolean {
  const meta = z
    .object({ status: z.string().optional() })
    .safeParse(entry._meta?.[OFFICIAL_META_KEY]);
  return !meta.success || meta.data.status === undefined || meta.data.status === 'active';
}

function dedupeVariants(variants: McpCatalogVariant[]): McpCatalogVariant[] {
  const seen = new Set<string>();
  return variants.filter(variant => {
    if (!variant.eligible) return true;
    if (seen.has(variant.identityKey)) return false;
    seen.add(variant.identityKey);
    return true;
  });
}

function adaptEntry(entry: RegistryEntry): McpCatalogItem {
  const { server } = entry;
  return {
    source: 'mcp_registry',
    sourceId: server.name,
    name: server.title ?? server.name,
    description: server.description ?? '',
    author: null,
    homepageUrl:
      normalizeHomepageUrl(server.websiteUrl) ?? normalizeHomepageUrl(server.repository?.url),
    variants: dedupeVariants([
      ...(server.remotes ?? []).map(adaptRemote),
      ...(server.packages ?? []).map(adaptPackage),
    ]),
  };
}

export function adaptMcpRegistryList(payload: unknown): McpCatalogPage {
  const list = RegistryListSchema.safeParse(payload);
  if (!list.success) throw new Error('The MCP registry returned an unexpected response.');
  const items: McpCatalogItem[] = [];
  for (const rawEntry of list.data.servers) {
    const entry = RegistryEntrySchema.safeParse(rawEntry);
    if (entry.success && isActive(entry.data)) items.push(adaptEntry(entry.data));
  }
  return { items, nextCursor: list.data.metadata?.nextCursor ?? null };
}

async function readRegistryJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.body === null) {
    throw new Error('The MCP registry returned an unexpected response.');
  }
  const body = await readBoundedBody(response.body, MAX_REGISTRY_RESPONSE_BYTES, { signal });
  if (!body.ok) {
    throw new Error(`The MCP registry response could not be read: ${body.reason}.`);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.bytes));
}

async function fetchRegistryJson(url: URL): Promise<unknown> {
  const signal = AbortSignal.timeout(10_000);
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    next: { revalidate: 300 },
    signal,
  });
  if (!response.ok) {
    throw new Error(`The MCP registry responded with ${response.status}.`);
  }
  return readRegistryJson(response, signal);
}

export async function searchMcpRegistry(params: {
  query: string;
  cursor: string | null;
}): Promise<McpCatalogPage> {
  const url = new URL(`${MCP_REGISTRY_BASE_URL}/servers`);
  url.searchParams.set('version', 'latest');
  url.searchParams.set('limit', String(MCP_CATALOG_PAGE_SIZE));
  if (params.query.trim() !== '') url.searchParams.set('search', params.query.trim());
  if (params.cursor !== null) url.searchParams.set('cursor', params.cursor);
  return adaptMcpRegistryList(await fetchRegistryJson(url));
}

export async function getMcpRegistryServer(name: string): Promise<McpCatalogItem | null> {
  const cached = serverCache.get(name);
  if (cached !== undefined) {
    if (Date.now() < cached.expiresAt) {
      serverCache.delete(name);
      serverCache.set(name, cached);
      return cached.item;
    }
    serverCache.delete(name);
  }

  const existing = inFlightServers.get(name);
  if (existing !== undefined) return existing;

  const url = new URL(
    `${MCP_REGISTRY_BASE_URL}/servers/${encodeURIComponent(name)}/versions/latest`
  );
  const requestGeneration = serverCacheGeneration;
  const run = (async (): Promise<McpCatalogItem | null> => {
    try {
      const signal = AbortSignal.timeout(10_000);
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal,
      });
      if (response.status === 404) {
        if (requestGeneration === serverCacheGeneration) {
          cacheServer(name, null, MCP_REGISTRY_NOT_FOUND_CACHE_TTL_MS);
        }
        return null;
      }
      if (!response.ok) {
        throw new Error(`The MCP registry responded with ${response.status}.`);
      }
      const entry = RegistryEntrySchema.safeParse(await readRegistryJson(response, signal));
      if (!entry.success || !isActive(entry.data)) return null;
      const item = adaptEntry(entry.data);
      if (requestGeneration === serverCacheGeneration) {
        cacheServer(name, item, MCP_REGISTRY_SERVER_CACHE_TTL_MS);
      }
      return item;
    } catch (error) {
      if (requestGeneration === serverCacheGeneration) {
        serverCache.delete(name);
      }
      throw error;
    }
  })();
  const request = run.finally(() => {
    if (requestGeneration === serverCacheGeneration && inFlightServers.get(name) === request) {
      inFlightServers.delete(name);
    }
  });
  inFlightServers.set(name, request);
  return request;
}
