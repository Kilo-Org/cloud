#!/usr/bin/env bun
/**
 * QA-only mock of the GitHub endpoints the review summary publisher uses.
 *
 * It is deliberately outside the repository: the real publisher reaches it only
 * through `KILO_GITHUB_REVIEW_API_BASE`, which the wrapper accepts for loopback
 * origins in its own test harness. The running product never reads that
 * variable, so this server cannot be selected by a route or a deployment.
 *
 * Endpoints:
 *   GET  /repos/:owner/:repo/issues/:number/comments?per_page=&page=
 *   POST /repos/:owner/:repo/issues/:number/comments
 *   GET  /repos/:owner/:repo/issues/comments/:id
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export type MockComment = {
  id: number;
  body: string;
  user: { id: number };
  updated_at: string;
  html_url: string;
};

export type MockGitHub = {
  url: string;
  port: number;
  comments: MockComment[];
  requests: string[];
  close: () => Promise<void>;
};

type MockInput = {
  /** The trusted bot user id the fixture target names. */
  botUserId: number;
  /** 0 selects a free loopback port. */
  port: number;
};

export async function startMockGitHub(input: Partial<MockInput> = {}): Promise<MockGitHub> {
  const botUserId = input.botUserId ?? 9001;
  const comments: MockComment[] = [];
  const requests: string[] = [];
  let nextId = 101;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(`${req.method ?? 'GET'} ${url.pathname}${url.search}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    const issueComments = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (issueComments !== null && req.method === 'GET') {
      send(200, comments);
      return;
    }
    if (issueComments !== null && req.method === 'POST') {
      let raw = '';
      req.on('data', chunk => {
        raw += String(chunk);
      });
      req.on('end', () => {
        let body: unknown;
        try {
          body = (JSON.parse(raw) as { body?: unknown }).body;
        } catch {
          send(422, { message: 'invalid json' });
          return;
        }
        if (typeof body !== 'string' || body.trim().length === 0) {
          send(422, { message: 'body required' });
          return;
        }
        const id = nextId;
        nextId += 1;
        const comment: MockComment = {
          id,
          body,
          user: { id: botUserId },
          updated_at: new Date().toISOString(),
          html_url: `https://example.invalid/issues/comments/${id}`,
        };
        comments.push(comment);
        send(201, comment);
      });
      return;
    }

    const comment = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/(\d+)$/.exec(url.pathname);
    if (comment !== null && req.method === 'GET') {
      const found = comments.find(entry => entry.id === Number(comment[3]));
      if (found === undefined) {
        send(404, { message: 'not found' });
        return;
      }
      send(200, found);
      return;
    }

    send(404, { message: `unexpected ${req.method ?? 'GET'} ${url.pathname}` });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(input.port ?? 0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock did not bind');
  const port = address.port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    comments,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(error => (error === undefined ? resolve() : reject(error)))
      ),
  };
}

if (import.meta.main) {
  const port = Number(process.env.MOCK_GITHUB_PORT ?? 4791);
  const botUserId = Number(process.env.MOCK_GITHUB_BOT_USER_ID ?? 9001);
  const mock = await startMockGitHub({ port, botUserId });
  process.stdout.write(`MOCK_GITHUB_URL=${mock.url}\n`);
  const stop = async () => {
    // Print a small, countable summary on shutdown. The body is synthetic.
    process.stdout.write(
      `MOCK_GITHUB_STOPPED comments=${mock.comments.length} requests=${mock.requests.length}\n`
    );
    await mock.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}
