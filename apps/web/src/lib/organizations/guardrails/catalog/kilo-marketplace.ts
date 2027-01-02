import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { load } from 'js-yaml';
import * as z from 'zod';
import { mcpIdentityKey, normalizeRemoteMcpUrl } from '../mcp-identity';
import { parseLauncherCommand } from '../mcp-launcher';
import type { McpCatalogItem, McpCatalogVariant } from './types';
import { normalizeHomepageUrl } from './types';

export const KILO_MCP_MARKETPLACE_URL =
  'https://raw.githubusercontent.com/Kilo-Org/kilo-marketplace/main/mcps/marketplace.yaml';

const PLACEHOLDER_PATTERN = /\{\{[^}]*\}\}/g;
const PLACEHOLDER_TOKEN = '__PLACEHOLDER__';
const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_MARKETPLACE_RESPONSE_BYTES = 4 * 1024 * 1024;

type MarketplaceCacheEntry = {
  items: McpCatalogItem[];
  expiresAt: number;
};

let cacheEntry: MarketplaceCacheEntry | null = null;
let inFlight: Promise<McpCatalogItem[]> | null = null;
let cacheGeneration = 0;

export function invalidateKiloMarketplaceCache(): void {
  cacheGeneration += 1;
  cacheEntry = null;
  inFlight = null;
}

const MarketplaceItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  author: z.string().optional(),
  url: z.string().optional(),
  content: z.array(z.object({ name: z.string(), content: z.string() })),
});

const MarketplaceFileSchema = z.object({ items: z.array(z.unknown()) });

const VariantContentSchema = z.object({
  url: z.string().optional(),
  command: z.union([z.string(), z.array(z.string())]).optional(),
  args: z.array(z.string()).optional(),
});

function adaptVariant(name: string, content: string): McpCatalogVariant {
  const label = name;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content.replace(PLACEHOLDER_PATTERN, PLACEHOLDER_TOKEN));
  } catch {
    return { eligible: false, label, reason: 'The configuration can’t be read.' };
  }
  const parsed = VariantContentSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { eligible: false, label, reason: 'The configuration can’t be read.' };
  }
  const { url, command, args } = parsed.data;

  if (url !== undefined) {
    if (url.includes(PLACEHOLDER_TOKEN)) {
      return {
        eligible: false,
        label,
        reason: 'The URL depends on your account. Add it with Custom instead.',
      };
    }
    const normalized = normalizeRemoteMcpUrl(url);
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

  if (command === undefined) {
    return { eligible: false, label, reason: 'The configuration has no command or URL.' };
  }
  const argv = Array.isArray(command) ? command : [command, ...(args ?? [])];
  const launched = parseLauncherCommand(argv);
  if (!launched.eligible) return { eligible: false, label, reason: launched.reason };
  const target = {
    kind: 'package',
    ecosystem: launched.ecosystem,
    identifier: launched.identifier,
  } as const;
  return {
    eligible: true,
    label,
    identityKey: mcpIdentityKey(target),
    target,
    versionSpecHint: launched.versionSpecHint,
  };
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

export function adaptKiloMarketplaceYaml(yamlText: string): McpCatalogItem[] {
  let parsed: unknown;
  try {
    parsed = load(yamlText);
  } catch {
    throw new Error('The Kilo marketplace file has an unexpected shape.');
  }
  const file = MarketplaceFileSchema.safeParse(parsed);
  if (!file.success) throw new Error('The Kilo marketplace file has an unexpected shape.');
  const items: McpCatalogItem[] = [];
  for (const rawItem of file.data.items) {
    const item = MarketplaceItemSchema.safeParse(rawItem);
    if (!item.success) continue;
    items.push({
      source: 'kilo_marketplace',
      sourceId: item.data.id,
      name: item.data.name,
      description: item.data.description,
      author: item.data.author ?? null,
      homepageUrl: normalizeHomepageUrl(item.data.url),
      variants: dedupeVariants(
        item.data.content.map(variant => adaptVariant(variant.name, variant.content))
      ),
    });
  }
  return items;
}

async function fetchMarketplaceResponse(signal: AbortSignal): Promise<Response> {
  const response = await fetch(KILO_MCP_MARKETPLACE_URL, {
    next: { revalidate: 3600 },
    signal,
  });
  return response;
}

export function fetchKiloMarketplaceMcps(): Promise<McpCatalogItem[]> {
  if (cacheEntry !== null && Date.now() < cacheEntry.expiresAt) {
    return Promise.resolve(cacheEntry.items);
  }
  if (inFlight !== null) return inFlight;

  cacheEntry = null;
  const requestGeneration = cacheGeneration;
  const signal = AbortSignal.timeout(10_000);
  const responsePromise = fetchMarketplaceResponse(signal);
  const request = (async () => {
    try {
      const response = await responsePromise;
      if (!response.ok) {
        throw new Error(`The Kilo marketplace responded with ${response.status}.`);
      }
      if (response.body === null) {
        throw new Error('The Kilo marketplace file has an unexpected shape.');
      }
      const body = await readBoundedBody(response.body, MAX_MARKETPLACE_RESPONSE_BYTES, { signal });
      if (!body.ok) {
        throw new Error(`The Kilo marketplace response could not be read: ${body.reason}.`);
      }
      const yamlText = new TextDecoder('utf-8', { fatal: true }).decode(body.bytes);
      const items = adaptKiloMarketplaceYaml(yamlText);
      if (requestGeneration === cacheGeneration) {
        cacheEntry = { items, expiresAt: Date.now() + CACHE_TTL_MS };
      }
      return items;
    } catch (error) {
      if (requestGeneration === cacheGeneration) {
        cacheEntry = null;
      }
      throw error;
    } finally {
      if (requestGeneration === cacheGeneration) inFlight = null;
    }
  })();
  inFlight = request;
  return request;
}
