import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc } from 'jsonc-parser';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import worker, { SERVER_INFO, SUPPORTED_PROTOCOL_VERSIONS_ORDERED } from './index';
import {
  AI_CATALOG_MEDIA_TYPE,
  KILO_MCP_PUBLIC_ORIGIN,
  ORGANIZATION_ID_HEADER,
  SERVER_CARD_MEDIA_TYPE,
  buildAiCatalog,
} from '@kilocode/uts-contracts';
import { KILO_MCP_REGISTRY_NAME, SERVER_CARD_SCHEMA_URL, discoveryRoute } from './discovery';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_CTX = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

describe('MCP Server Card (SEP-2127) and AI Catalog discovery', () => {
  it('serves GET /mcp/server-card with SEP-2127 media type, CORS, caching, ETag, and no dynamic primitives', async () => {
    const response = await worker.fetch(
      new Request('https://mcp.kiloapps.io/mcp/server-card', {
        method: 'GET',
        headers: { Accept: SERVER_CARD_MEDIA_TYPE },
      }),
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      TEST_CTX
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(SERVER_CARD_MEDIA_TYPE);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('ETag');
    const etag = response.headers.get('ETag');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const card = (await response.json()) as Record<string, unknown>;
    expect(card).toEqual({
      $schema: SERVER_CARD_SCHEMA_URL,
      name: KILO_MCP_REGISTRY_NAME,
      version: SERVER_INFO.version,
      title: SERVER_INFO.title,
      description: SERVER_INFO.description,
      websiteUrl: SERVER_INFO.websiteUrl,
      repository: {
        url: 'https://github.com/Kilo-Org/cloud',
        source: 'github',
        subfolder: 'services/kilo-mcp',
      },
      icons: [
        {
          src: 'https://app.kilo.ai/favicon/android-chrome-192x192.png',
          mimeType: 'image/png',
          sizes: ['192x192'],
        },
        {
          src: 'https://app.kilo.ai/favicon/favicon.svg',
          mimeType: 'image/svg+xml',
        },
      ],
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://mcp.kiloapps.io/mcp',
          supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS_ORDERED],
          headers: [
            {
              name: ORGANIZATION_ID_HEADER,
              description: 'Optional Kilo organization UUID to scope requests to an organization.',
              isRequired: false,
              isSecret: false,
            },
          ],
        },
      ],
    });
    // SEP-2127 security invariant: static cards never advertise dynamic primitives.
    expect('tools' in card).toBe(false);
    expect('resources' in card).toBe(false);
    expect('prompts' in card).toBe(false);
    expect((card['description'] as string).length).toBeLessThanOrEqual(100);

    // ETag conditional request returns 304 Not Modified with empty body.
    const notModified = await worker.fetch(
      new Request('https://mcp.kiloapps.io/mcp/server-card', {
        method: 'GET',
        headers: { 'If-None-Match': etag! },
      }),
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      TEST_CTX
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('ETag')).toBe(etag);
    expect(await notModified.text()).toBe('');

    // Weak ETag comparison and CORS preflight both succeed.
    const weakMatch = await discoveryRoute(
      new Request('https://mcp.kiloapps.io/mcp/server-card', {
        method: 'GET',
        headers: { 'If-None-Match': `W/${etag}` },
      }),
      SERVER_INFO,
      SUPPORTED_PROTOCOL_VERSIONS_ORDERED
    );
    expect(weakMatch?.status).toBe(304);

    const preflight = await discoveryRoute(
      new Request('https://mcp.kiloapps.io/mcp/server-card', { method: 'OPTIONS' }),
      SERVER_INFO,
      SUPPORTED_PROTOCOL_VERSIONS_ORDERED
    );
    expect(preflight?.status).toBe(204);
    expect(preflight?.headers.get('Access-Control-Allow-Methods')).toContain('GET');

    const head = await discoveryRoute(
      new Request('https://mcp.kiloapps.io/mcp/server-card', { method: 'HEAD' }),
      SERVER_INFO,
      SUPPORTED_PROTOCOL_VERSIONS_ORDERED
    );
    expect(head?.status).toBe(200);
    expect(head?.headers.get('Content-Type')).toBe(SERVER_CARD_MEDIA_TYPE);
    expect(head?.headers.get('ETag')).toBe(etag);
    expect(await head?.text()).toBe('');

    const post = await discoveryRoute(
      new Request('https://mcp.kiloapps.io/mcp/server-card', { method: 'POST' }),
      SERVER_INFO,
      SUPPORTED_PROTOCOL_VERSIONS_ORDERED
    );
    expect(post?.status).toBe(405);
  });

  it('derives the advertised organization header from the shared uts-contracts contract', async () => {
    const sentinelHeader = 'x-sentinel-organization-header';
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      ORGANIZATION_ID_HEADER: sentinelHeader,
    }));
    try {
      const { buildServerCard } = await import('./discovery');
      const card = buildServerCard(
        'https://mcp.kiloapps.io',
        SERVER_INFO,
        SUPPORTED_PROTOCOL_VERSIONS_ORDERED
      );
      expect(card.remotes[0]?.headers?.[0]?.name).toBe(sentinelHeader);
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it('serves GET /.well-known/ai-catalog.json pointing to the hosted Server Card', async () => {
    const response = await worker.fetch(
      new Request('https://mcp.kiloapps.io/.well-known/ai-catalog.json', { method: 'GET' }),
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      TEST_CTX
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(AI_CATALOG_MEDIA_TYPE);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');

    const expectedCatalog = {
      specVersion: '1.0',
      entries: [
        {
          identifier: 'urn:air:kilo.ai:mcp:kilo-mcp',
          type: 'application/mcp-server-card+json',
          url: 'https://mcp.kiloapps.io/mcp/server-card',
        },
      ],
    };
    const catalog = (await response.json()) as {
      specVersion: string;
      entries: Array<{ identifier: string; type: string; url: string }>;
    };
    expect(catalog).toEqual(expectedCatalog);
    expect(AI_CATALOG_MEDIA_TYPE).toBe('application/ai-catalog+json');
    expect(SERVER_CARD_MEDIA_TYPE).toBe('application/mcp-server-card+json');
    expect(buildAiCatalog('https://mcp.kiloapps.io')).toEqual(expectedCatalog);
  });

  it('derives the production hostname and OAuth resource from the shared public origin constant', async () => {
    const sentinelOrigin = 'https://sentinel-mcp.example';
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      KILO_MCP_PUBLIC_ORIGIN: sentinelOrigin,
    }));
    try {
      const { expectedHostnameFromEnv: deriveHost, providerOptions: derivedOptions } =
        await import('./index');
      expect(derivedOptions.resourceMetadata?.resource).toBe(`${sentinelOrigin}/mcp`);
      expect(deriveHost({ WORKER_ENV: 'production', WEB_BASE_URL: 'https://app.kilo.ai' })).toBe(
        'sentinel-mcp.example'
      );
      expect(
        deriveHost({ WORKER_ENV: 'development', WEB_BASE_URL: 'https://app.kilo.ai' })
      ).toBeUndefined();
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });
});

describe('Official MCP Registry manifest (services/kilo-mcp/server.json)', () => {
  it('conforms to the registry server.json schema and stays in lockstep with SERVER_INFO and wrangler.jsonc', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT_DIR, 'server.json'), 'utf8')) as {
      $schema: string;
      name: string;
      title: string;
      description: string;
      version: string;
      websiteUrl: string;
      repository: { url: string; source: string; subfolder: string };
      icons: Array<{ src: string; mimeType: string; sizes?: string[] }>;
      remotes: Array<{ type: string; url: string }>;
    };
    const wrangler = parseJsonc(readFileSync(join(ROOT_DIR, 'wrangler.jsonc'), 'utf8')) as {
      routes: Array<{ pattern: string }>;
    };
    const productionDomain = wrangler.routes[0]?.pattern;
    expect(productionDomain).toBe(new URL(KILO_MCP_PUBLIC_ORIGIN).hostname);

    expect(manifest.$schema).toBe(
      'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
    );
    expect(manifest.name).toBe(KILO_MCP_REGISTRY_NAME);
    expect(manifest.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(manifest.version).toBe(SERVER_INFO.version);
    expect(manifest.title).toBe(SERVER_INFO.title);
    expect(manifest.description).toBe(SERVER_INFO.description);
    expect(manifest.description.length).toBeLessThanOrEqual(100);
    expect(manifest.websiteUrl).toBe(SERVER_INFO.websiteUrl);
    expect(manifest.icons).toEqual(
      SERVER_INFO.icons.map(icon => ({
        src: icon.src,
        mimeType: icon.mimeType,
        ...('sizes' in icon ? { sizes: [...icon.sizes] } : {}),
      }))
    );
    expect(manifest.remotes).toEqual([
      {
        type: 'streamable-http',
        url: `${KILO_MCP_PUBLIC_ORIGIN}/mcp`,
      },
    ]);
  });
});
