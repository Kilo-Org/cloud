import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMcpHandler } from './index';
import type { Catalog, ForwardedAuth } from './types';

/**
 * MCP 2025-11-25 wire-schema conformance checks run over a real loopback HTTP
 * server backed by `createMcpHandler`. Catches non-standard top-level keys,
 * broken status codes, missing headers, and invalid JSON-RPC / MCP result shapes
 * on every CI run without requiring network access.
 */

const IconSchema = z.strictObject({
  src: z.string().url(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/svg+xml', 'image/webp']).optional(),
  sizes: z.array(z.string()).optional(),
});

const InitializeResultSchema = z.strictObject({
  protocolVersion: z.string(),
  capabilities: z.object({
    tools: z.object({ listChanged: z.boolean().optional() }).optional(),
    resources: z.object({}).passthrough().optional(),
    prompts: z.object({}).passthrough().optional(),
    completions: z.object({}).passthrough().optional(),
    tasks: z.object({}).passthrough().optional(),
    extensions: z.record(z.string(), z.unknown()).optional(),
  }),
  serverInfo: z.strictObject({
    name: z.string(),
    title: z.string().optional(),
    version: z.string(),
    description: z.string().optional(),
    websiteUrl: z.string().url().optional(),
    icons: z.array(IconSchema).optional(),
  }),
  instructions: z.string().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const ToolAnnotationsSchema = z.strictObject({
  title: z.string().optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});

const ToolSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.object({ type: z.literal('object') }).passthrough(),
  outputSchema: z
    .object({ type: z.literal('object') })
    .passthrough()
    .optional(),
  annotations: ToolAnnotationsSchema.optional(),
  icons: z.array(IconSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const ListToolsResultSchema = z.strictObject({
  tools: z.array(ToolSchema),
  nextCursor: z.string().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const CallToolResultSchema = z.strictObject({
  content: z.array(
    z.strictObject({
      type: z.literal('text'),
      text: z.string(),
    })
  ),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const AUTH: ForwardedAuth = {
  authorization: 'Bearer conformance-token',
  kiloUserId: 'conformance-user',
  clientId: 'conformance-client',
  adminEnabled: false,
};

const CATALOG: Catalog = {
  'organizations.list': {
    path: 'organizations.list',
    kind: 'query',
    summary: 'List organizations for the authenticated user.',
    inputSchema: {},
    tags: ['organizations'],
    searchBlob: 'organizations.list List organizations',
  },
};

async function withLoopbackServer<T>(run: (url: string) => Promise<T>): Promise<T> {
  const handler = createMcpHandler({
    catalog: CATALOG,
    webBaseUrl: 'https://app.kilo.ai',
    fetchImpl: async () => Response.json({ result: { data: [{ id: 'org-1', name: 'Acme' }] } }),
  });

  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const address = server.address();
      if (!address || typeof address === 'string') {
        res.statusCode = 500;
        res.end();
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else if (value !== undefined) {
          headers.set(key, value);
        }
      }
      const method = req.method ?? 'GET';
      const response = await handler(
        new Request(`http://127.0.0.1:${address.port}${req.url ?? '/'}`, {
          method,
          headers,
          ...(method !== 'GET' && method !== 'HEAD' && chunks.length > 0
            ? { body: Buffer.concat(chunks) }
            : {}),
        }),
        AUTH
      );
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await response.arrayBuffer()));
    })().catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
    return await run(`http://127.0.0.1:${address.port}/mcp`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('MCP 2025-11-25 HTTP wire-schema conformance', () => {
  it('passes initialize, initialized notification, ping, tools/list, and tools/call strict schemas over real HTTP', async () => {
    await withLoopbackServer(async mcpUrl => {
      const post = (body: unknown, extraHeaders: Record<string, string> = {}) =>
        fetch(mcpUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-11-25',
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        });

      const initRes = await post({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'conformance-client', version: '1.0.0' },
        },
      });
      expect(initRes.status).toBe(200);
      const initBody = (await initRes.json()) as { result: unknown };
      const parsedInit = InitializeResultSchema.parse(initBody.result);
      expect(parsedInit.protocolVersion).toBe('2025-11-25');

      const notifyRes = await post({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      expect(notifyRes.status).toBe(202);

      const pingRes = await post({ jsonrpc: '2.0', id: 2, method: 'ping' });
      expect(pingRes.status).toBe(200);
      expect(await pingRes.json()).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

      const listRes = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { result: unknown };
      const parsedTools = ListToolsResultSchema.parse(listBody.result);
      expect(parsedTools.tools.length).toBeGreaterThanOrEqual(2);

      const searchRes = await post({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'organizations' } },
      });
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as { result: unknown };
      const parsedSearch = CallToolResultSchema.parse(searchBody.result);
      expect(parsedSearch.isError).toBeUndefined();
      expect(parsedSearch.structuredContent).toBeDefined();

      const badArgsRes = await post({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'missing.procedure' } },
      });
      expect(badArgsRes.status).toBe(200);
      const badArgsBody = (await badArgsRes.json()) as { result: unknown };
      const parsedError = CallToolResultSchema.parse(badArgsBody.result);
      expect(parsedError.isError).toBe(true);
    });
  });

  const runOfficial = process.env['KILO_MCP_RUN_OFFICIAL_CONFORMANCE'] === '1';
  it.skipIf(!runOfficial)(
    'passes official @modelcontextprotocol/conformance (2026-07-28 & 2025-11-25)',
    async () => {
      await withLoopbackServer(async mcpUrl => {
        // Every server-agnostic official conformance scenario for 2026-07-28 and 2025-11-25
        // (scenarios like `server-stateless` require synthetic SDK fixture tools such as
        // `test_missing_capability` and `test_logging_tool` that production servers do not expose).
        const scenarios: Array<[string, string]> = [
          ['2026-07-28', 'tools-list'],
          ['2026-07-28', 'resources-list'],
          ['2026-07-28', 'sep-2164-resource-not-found'],
          ['2026-07-28', 'prompts-list'],
          ['2026-07-28', 'dns-rebinding-protection'],
          ['2026-07-28', 'caching'],
          ['2026-07-28', 'http-header-validation'],
          ['2025-11-25', 'server-initialize'],
          ['2025-11-25', 'ping'],
          ['2025-11-25', 'tools-list'],
          ['2025-11-25', 'resources-list'],
          ['2025-11-25', 'prompts-list'],
          ['2025-11-25', 'dns-rebinding-protection'],
        ];
        const req = createRequire(import.meta.url);
        const conformancePkgPath = req.resolve('@modelcontextprotocol/conformance/package.json');
        const conformancePkg = JSON.parse(readFileSync(conformancePkgPath, 'utf8')) as {
          bin?: string | Record<string, string>;
        };
        const binRel =
          typeof conformancePkg.bin === 'string'
            ? conformancePkg.bin
            : Object.values(conformancePkg.bin ?? {})[0];
        if (!binRel) {
          throw new Error(
            `@modelcontextprotocol/conformance declares no bin entry in ${conformancePkgPath}`
          );
        }
        const conformanceBin = resolve(dirname(conformancePkgPath), binRel);
        const runScenario = ([specVersion, scenario]: [string, string]) =>
          new Promise<{ specVersion: string; scenario: string; code: number }>(
            (resolvePromise, reject) => {
              const child = spawn(
                process.execPath,
                [
                  conformanceBin,
                  'server',
                  '--url',
                  mcpUrl,
                  '--spec-version',
                  specVersion,
                  '--scenario',
                  scenario,
                ],
                { stdio: 'inherit' }
              );
              child.on('error', reject);
              child.on('exit', exitCode =>
                resolvePromise({ specVersion, scenario, code: exitCode ?? 1 })
              );
            }
          );
        for (let i = 0; i < scenarios.length; i += 4) {
          const results = await Promise.all(scenarios.slice(i, i + 4).map(runScenario));
          for (const outcome of results) {
            expect(outcome.code, `conformance ${outcome.specVersion}/${outcome.scenario}`).toBe(0);
          }
        }
      });
    },
    180_000
  );
});
