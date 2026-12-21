import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createServer, type Server } from 'node:http';
import type { CloudAgentNextClient as CloudAgentNextClientClass } from './cloud-agent-client';
import type { PrepareSessionInput } from './cloud-agent-client';

/**
 * One keyed `prepareSession` through the real `@trpc/client` and the real
 * outbound transport, against a local HTTP server that plays the Worker's
 * operation-ledger surface. The server records the operationKey of every
 * delivered request, so the test can show that a connect replay delivers one
 * create, and that a post-send abort delivers none.
 */
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) => process.env[name] ?? '',
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const OPERATION_KEY = '11111111-1111-4111-8111-111111111111';
const PREPARE_INPUT: PrepareSessionInput = {
  githubRepo: 'o/r',
  prompt: 'Build the thing',
  mode: 'code',
  model: 'kilo/test-model',
  autoInitiate: true,
  operationKey: OPERATION_KEY,
};

describe('keyed prepareSession through the real tRPC transport', () => {
  let server: Server;
  let baseUrl: string;
  let requests: Array<{ operationKey?: string }>;
  let stallResponse: boolean;
  let onRequestDelivered: (() => void) | undefined;
  let CloudAgentNextClient: typeof CloudAgentNextClientClass;
  const envBefore = {
    url: process.env.CLOUD_AGENT_NEXT_API_URL,
    secret: process.env.INTERNAL_API_SECRET,
    fault: process.env.WORKER_CONNECT_RETRY_FAULT,
    vercelEnv: process.env.VERCEL_ENV,
  };

  beforeAll(async () => {
    ({ CloudAgentNextClient } = await import('./cloud-agent-client'));
    server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => {
        body += chunk;
      });
      request.on('end', () => {
        let input: { operationKey?: string } = {};
        try {
          input = JSON.parse(body) as { operationKey?: string };
        } catch {
          // A malformed body is still a delivered request.
        }
        requests.push(input);
        onRequestDelivered?.();
        if (stallResponse) return;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            result: {
              data: { cloudAgentSessionId: 'workspace-test', kiloSessionId: 'kilo-test' },
            },
          })
        );
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no server port');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (envBefore.url === undefined) delete process.env.CLOUD_AGENT_NEXT_API_URL;
    else process.env.CLOUD_AGENT_NEXT_API_URL = envBefore.url;
    if (envBefore.secret === undefined) delete process.env.INTERNAL_API_SECRET;
    else process.env.INTERNAL_API_SECRET = envBefore.secret;
    if (envBefore.fault === undefined) delete process.env.WORKER_CONNECT_RETRY_FAULT;
    else process.env.WORKER_CONNECT_RETRY_FAULT = envBefore.fault;
    if (envBefore.vercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = envBefore.vercelEnv;
  });

  beforeEach(() => {
    requests = [];
    stallResponse = false;
    onRequestDelivered = undefined;
    process.env.CLOUD_AGENT_NEXT_API_URL = baseUrl;
    process.env.INTERNAL_API_SECRET = 'internal-secret-for-test';
    delete process.env.WORKER_CONNECT_RETRY_FAULT;
    // The test stack labels itself development, but the fault case is for a
    // local process only; the deployed guards stay strict.
    delete process.env.VERCEL_ENV;
  });

  afterEach(() => {
    server.closeAllConnections();
  });

  function client() {
    return new CloudAgentNextClient('control-token');
  }

  it('delivers exactly one create for one keyed prepareSession when the first connect fails', async () => {
    process.env.WORKER_CONNECT_RETRY_FAULT = 'first-attempt';
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const result = await client().prepareSession(PREPARE_INPUT, {
        replayDeadlineAt: Date.now() + 15_000,
      });

      expect(result).toEqual({
        cloudAgentSessionId: 'workspace-test',
        kiloSessionId: 'kilo-test',
      });
      // The ledger saw one intent for this key; the failed connect delivered
      // no request of its own.
      expect(requests.map(request => request.operationKey)).toEqual([OPERATION_KEY]);
      const dispatch = log.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .find(line => line?.type === 'worker_connect_retry' && line.event === 'dispatch');
      expect(dispatch).toMatchObject({ procedure: 'prepareSession', attempt: 2 });
    } finally {
      log.mockRestore();
    }
  }, 10_000);

  it('does not replay after a post-send abort: the ledger still sees one request', async () => {
    stallResponse = true;
    const delivered = Promise.withResolvers<void>();
    onRequestDelivered = () => delivered.resolve();
    const caller = new AbortController();

    const pending = client()
      .prepareSession(PREPARE_INPUT, {
        signal: caller.signal,
        replayDeadlineAt: Date.now() + 15_000,
      })
      .catch((error: unknown) => error);

    await delivered.promise;
    caller.abort(new Error('client closed the request'));

    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect(requests.map(request => request.operationKey)).toEqual([OPERATION_KEY]);
  }, 10_000);
});
