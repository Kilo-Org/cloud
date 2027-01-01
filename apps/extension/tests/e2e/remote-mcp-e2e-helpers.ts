/* eslint-disable import/no-nodejs-modules, max-lines, promise/avoid-new, promise/prefer-await-to-callbacks */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Page } from '@playwright/test';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { REMOTE_MCP_STORAGE_KEY } from '../../src/shared/remote-mcp-storage';
import { safeToolNames } from './kilo-api-fixture';

type StreamableTransportOptions = ConstructorParameters<typeof StreamableHTTPServerTransport>[0];

export interface RecordedRequest {
  readonly authorization: string | undefined;
  readonly method: string;
  readonly path: string;
}

export interface OAuthMcpFixture {
  readonly close: () => Promise<void>;
  readonly requests: RecordedRequest[];
  readonly url: string;
}

export const OAUTH_FIXTURE_ACCESS_TOKEN = 'fixture-oauth-access-token';
export const OAUTH_FIXTURE_CLIENT_ID = 'fixture-oauth-client';

const jsonResponse = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

const readRequestBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: string[] = [];

  for await (const chunk of request) {
    chunks.push(String(chunk));
  }

  return chunks.join('');
};

/*
 * In-test MCP server. This runs in the Node test process (not the browser
 * bundle), so importing the SDK server transport is fine. It exposes one valid
 * object-schema tool (McpServer always emits a type:object schema) that maps to
 * a gateway tool.
 *
 * Note on the non-object-schema case: the SDK client's ToolSchema requires
 * inputSchema.type === 'object', so a tool advertising a non-object inputSchema
 * makes the SDK's listTools reject the WHOLE response (not just that tool). The
 * "non_object_schema" skip branch in remote-mcp-tools.ts is therefore unreachable
 * via this client path and is covered by the unit tests in
 * src/shared/remote-mcp-tools.test.ts instead.
 */
const makeMcpServer = (): McpServer => {
  const server = new McpServer({ name: 'kilo-mcp-fixture', version: '0.0.0' });

  server.registerTool(
    'get_weather',
    {
      description: 'Returns the current weather as JSON.',
      inputSchema: { city: z.string() },
    },
    () => ({
      content: [{ text: JSON.stringify({ city: 'Skopje', tempC: 21 }), type: 'text' as const }],
    })
  );

  return server;
};

const serveMcpRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  body: unknown
): Promise<void> => {
  /*
   * Stateless mode: a fresh server + transport per request. The SDK option and
   * Transport types omit undefined under exactOptionalPropertyTypes, so widen
   * through unknown; sessionIdGenerator: undefined is the documented stateless
   * signal.
   */
  const transport = new StreamableHTTPServerTransport(
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    { sessionIdGenerator: undefined } as unknown as StreamableTransportOptions
  );
  const server = makeMcpServer();

  response.once('close', () => {
    void Promise.allSettled([transport.close(), server.close()]);
  });

  await server.connect(
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    transport as unknown as Parameters<McpServer['connect']>[0]
  );
  await transport.handleRequest(request, response, body);
};

const answerRequestFailure = (response: ServerResponse, error: unknown): void => {
  const status = error instanceof SyntaxError ? 400 : 500;

  if (!response.headersSent) {
    jsonResponse(response, status, {
      error: status === 400 ? 'bad_request' : 'internal_error',
    });
    return;
  }

  if (!response.writableEnded) {
    response.end();
  }
};

const guardHandler =
  (handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>) =>
  (request: IncomingMessage, response: ServerResponse): void => {
    void (async (): Promise<void> => {
      try {
        await handler(request, response);
      } catch (error: unknown) {
        answerRequestFailure(response, error);
      }
    })();
  };

const listen = async (
  httpServer: ReturnType<typeof createServer>,
  errorMessage: string
): Promise<AddressInfo> => {
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();

  if (address === null || typeof address === 'string') {
    throw new Error(errorMessage);
  }

  return address;
};

const makeServerCloser = (httpServer: ReturnType<typeof createServer>): (() => Promise<void>) => {
  let closePromise: Promise<void> | null = null;

  return () => {
    closePromise ??= new Promise<void>((resolve, reject) => {
      httpServer.close(error => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
      // An open SSE or keep-alive socket would otherwise hold close() forever.
      httpServer.closeAllConnections();
    });

    return closePromise;
  };
};

export const startMcpFixtureServer = async (
  options: {
    readonly requiredBearerToken?: string;
    readonly requiredHeader?: { readonly name: string; readonly value: string };
  } = {}
): Promise<{ close: () => Promise<void>; url: string }> => {
  const httpServer = createServer(
    guardHandler(async (request, response) => {
      /*
       * Reject requests missing the expected auth header so a successful turn
       * proves the extension forwarded the credential over the plain fetch. Node
       * lowercases header names, so match the custom header case-insensitively.
       */
      const bearerMismatch =
        options.requiredBearerToken !== undefined &&
        request.headers.authorization !== `Bearer ${options.requiredBearerToken}`;
      const headerMismatch =
        options.requiredHeader !== undefined &&
        request.headers[options.requiredHeader.name.toLowerCase()] !== options.requiredHeader.value;

      if (bearerMismatch || headerMismatch) {
        jsonResponse(response, 401, { error: 'unauthorized' });
        return;
      }

      const raw = await readRequestBody(request);
      const body: unknown = raw === '' ? undefined : JSON.parse(raw);

      await serveMcpRequest(request, response, body);
    })
  );

  const address = await listen(httpServer, 'MCP fixture server did not start on a TCP port.');

  return {
    close: makeServerCloser(httpServer),
    url: `http://127.0.0.1:${address.port}/mcp`,
  };
};

/*
 * In-test OAuth authorization-server + MCP resource server. The MCP endpoint
 * demands `Bearer <accessToken>`; without it the fixture answers 401 with the
 * RFC 9728 `resource_metadata` pointer, which is what makes the SDK client walk
 * OAuth discovery. Every request path is recorded so a test can see whether the
 * authorization endpoint (`GET /authorize`) was requested.
 */
export const startOAuthMcpFixtureServer = async (): Promise<OAuthMcpFixture> => {
  const requests: RecordedRequest[] = [];

  // The port is only known after listen(), so every absolute URL is read lazily.
  let baseUrl = '';

  const httpServer = createServer(
    guardHandler(async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const method = request.method ?? 'GET';

      requests.push({
        authorization: request.headers.authorization,
        method,
        path: url.pathname,
      });

      const authorizationServerMetadata = {
        authorization_endpoint: `${baseUrl}/authorize`,
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        issuer: baseUrl,
        registration_endpoint: `${baseUrl}/register`,
        response_types_supported: ['code'],
        token_endpoint: `${baseUrl}/token`,
        token_endpoint_auth_methods_supported: ['none'],
      };

      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        jsonResponse(response, 200, {
          authorization_servers: [baseUrl],
          resource: `${baseUrl}/mcp`,
        });
        return;
      }

      if (
        url.pathname === '/.well-known/oauth-authorization-server' ||
        url.pathname === '/.well-known/openid-configuration'
      ) {
        jsonResponse(response, 200, authorizationServerMetadata);
        return;
      }

      if (url.pathname === '/register' && method === 'POST') {
        const raw = await readRequestBody(request);
        const parsed = z
          .object({ redirect_uris: z.array(z.string()).optional() })
          .loose()
          .safeParse(raw === '' ? {} : JSON.parse(raw));

        jsonResponse(response, 201, {
          client_id: OAUTH_FIXTURE_CLIENT_ID,
          redirect_uris: parsed.success ? (parsed.data.redirect_uris ?? []) : [],
          token_endpoint_auth_method: 'none',
        });
        return;
      }

      // The interactive landing page: recorded above, never completed.
      if (url.pathname === '/authorize') {
        jsonResponse(response, 400, { error: 'access_denied' });
        return;
      }

      if (url.pathname === '/token') {
        jsonResponse(response, 400, { error: 'invalid_grant' });
        return;
      }

      if (url.pathname === '/mcp') {
        if (request.headers.authorization !== `Bearer ${OAUTH_FIXTURE_ACCESS_TOKEN}`) {
          response.writeHead(401, {
            'content-type': 'application/json',
            'www-authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
          });
          response.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        /*
         * The client opens a standalone GET SSE stream first; this server offers
         * none, and 405 is the answer the spec lets a server give for it.
         */
        if (method === 'GET') {
          response.writeHead(405, { allow: 'POST' });
          response.end();
          return;
        }

        const raw = await readRequestBody(request);
        await serveMcpRequest(request, response, raw === '' ? undefined : JSON.parse(raw));
        return;
      }

      jsonResponse(response, 404, { error: 'not_found' });
    })
  );

  const address = await listen(httpServer, 'OAuth MCP fixture server did not start on a TCP port.');

  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    close: makeServerCloser(httpServer),
    requests,
    url: `${baseUrl}/mcp`,
  };
};

// Serialize the stored remote MCP servers (or "null") so callers can inspect them.
export const readStoredServersJson = (page: Page): Promise<string> =>
  page.evaluate(
    storageKey =>
      new Promise<string>((resolve, reject) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                local?: {
                  get: (keys: string[], callback: (items: Record<string, unknown>) => void) => void;
                };
              };
            };
          }
        ).chrome;

        const runtime = chromeApi?.runtime;
        const storage = chromeApi?.storage?.local;

        if (runtime === undefined || storage === undefined) {
          reject(new Error('Extension runtime storage is unavailable.'));
          return;
        }

        // The WXT `local:` prefix is dropped by chrome.storage; the bare key is stored.
        const bareKey = storageKey.replace(/^local:/u, '');

        storage.get([bareKey, `${bareKey}:user-1`], items => {
          const message = runtime.lastError?.message;

          if (message !== undefined && message !== '') {
            reject(new Error(message));
            return;
          }

          resolve(JSON.stringify(items[`${bareKey}:user-1`] ?? items[bareKey] ?? null));
        });
      }),
    REMOTE_MCP_STORAGE_KEY
  );

export const writeStoredServers = (page: Page, store: unknown): Promise<void> =>
  page.evaluate(
    ({ storageKey, value }) =>
      new Promise<void>((resolve, reject) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                local?: {
                  set: (items: Record<string, unknown>, callback: () => void) => void;
                };
              };
            };
          }
        ).chrome;

        const runtime = chromeApi?.runtime;
        const storage = chromeApi?.storage?.local;

        if (runtime === undefined || storage === undefined) {
          reject(new Error('Extension runtime storage is unavailable.'));
          return;
        }

        const bareKey = storageKey.replace(/^local:/u, '');

        storage.set({ [bareKey]: value, [`${bareKey}:user-1`]: value }, () => {
          const message = runtime.lastError?.message;

          if (message !== undefined && message !== '') {
            reject(new Error(message));
            return;
          }

          resolve();
        });
      }),
    { storageKey: REMOTE_MCP_STORAGE_KEY, value: store }
  );

// Display name "Fixture MCP" -> slug "fixture-mcp" -> gateway tool name below.
export const MAPPED_TOOL_NAME = 'mcp_fixture-mcp_get_weather';

// A two-turn Kilo API script: call the mapped MCP tool, then answer.
export const turnMockConfig = {
  firstCompletionEvents: [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                function: {
                  arguments: JSON.stringify({ city: 'Skopje' }),
                  name: MAPPED_TOOL_NAME,
                },
                id: 'call_mcp_1',
                index: 0,
                type: 'function',
              },
            ],
          },
        },
      ],
    },
  ],
  secondCompletionEvents: [{ choices: [{ delta: { content: 'The weather in Skopje is 21C.' } }] }],
  // Both turns offer the safe tools plus the mapped MCP tool.
  toolNamesByCall: [
    [...safeToolNames, MAPPED_TOOL_NAME],
    [...safeToolNames, MAPPED_TOOL_NAME],
  ],
};
