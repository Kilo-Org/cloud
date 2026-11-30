import { randomBytes } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import {
  encodeBase64Url,
  FeedListHashSchema,
  FeedReaderBootstrapSchema,
  FeedReaderHeadSchema,
  FeedReaderJwksSchema,
  FeedReaderListSchema,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import { FIXTURE_KEY_HEADER } from './protocol';

function writeJson(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function serve(feed: FeedReaderBinding, path: string, response: ServerResponse) {
  switch (path) {
    case '/head':
      return writeJson(response, FeedReaderHeadSchema.parse(await feed.head()));
    case '/jwks':
      return writeJson(response, FeedReaderJwksSchema.parse(await feed.jwks()));
    case '/bootstrap': {
      const answer = FeedReaderBootstrapSchema.parse(await feed.bootstrap());
      return writeJson(
        response,
        answer.status === 'ok' ? { ...answer, list: encodeBase64Url(answer.list) } : answer
      );
    }
    default: {
      const hash = FeedListHashSchema.safeParse(path.startsWith('/list/') ? path.slice(6) : null);
      if (!hash.success) {
        response.writeHead(404).end();
        return;
      }
      const answer = FeedReaderListSchema.parse(await feed.list(hash.data));
      return writeJson(
        response,
        answer.status === 'ok' ? { ...answer, list: encodeBase64Url(answer.list) } : answer
      );
    }
  }
}

/** Supply a signed test feed, e.g. `createUtsFixture().feed` from worker-uts-auth/testing. */
export async function startFeedReaderFixture(feed: FeedReaderBinding, port = 0) {
  const fixtureKey = randomBytes(32).toString('base64url');
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url === undefined) {
      response.writeHead(404).end();
      return;
    }
    if (request.headers[FIXTURE_KEY_HEADER] !== fixtureKey) {
      response.writeHead(403).end();
      return;
    }
    void serve(feed, request.url, response).catch(() => response.writeHead(503).end());
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(port, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no fixture port');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    fixtureKey,
    close: () => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.close(error => (error ? reject(error) : resolve()));
      server.closeAllConnections();
      return promise;
    },
  };
}
