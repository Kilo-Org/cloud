import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');

type InboxNode = {
  number: number;
  title: string;
  isDraft: boolean;
  updatedAt: string;
  repository: { name: string; owner: { login: string } };
  author: { login: string };
};

type PullDetail = {
  number: number;
  title: string;
  draft: boolean;
  updated_at: string;
  user: { login: string };
};

function startStub() {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-api-stub-'));
  const logPath = path.join(logDir, 'requests.log');
  const cleanupLogDir = () => fs.rmSync(logDir, { recursive: true, force: true });
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, GITHUB_STUB_PORT: '0', GITHUB_STUB_LOG: logPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise<{ child: typeof child; port: number; logDir: string }>((resolve, reject) => {
    let buffer = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as { event?: string; port?: number };
          if (event.event === 'listen') {
            settled = true;
            if (timer) clearTimeout(timer);
            child.stdout.removeListener('data', onData);
            // Keep draining the pipe so the stub never blocks on a full stdout buffer.
            child.stdout.resume();
            buffer = '';
            child.removeAllListeners('exit');
            resolve({ child, port: event.port as number, logDir });
            return;
          }
        } catch {
          // Wait for the listen line.
        }
      }
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      child.stdout.removeListener('data', onData);
      child.removeAllListeners('exit');
      cleanupLogDir();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill();
      reject(error);
    };
    timer = setTimeout(() => fail(new Error('stub did not start')), 5000);
    child.on('error', fail);
    child.on('exit', code => fail(new Error(`stub exited early with code ${code}`)));
    child.stdout.on('data', onData);
  });
}

test('PrReviewInbox metadata matches the fixture pull detail endpoint', async () => {
  const { child, port, logDir } = await startStub();
  try {
    const base = `http://127.0.0.1:${port}`;
    const inboxRes = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'query PrReviewInbox { search { nodes { number title } } }',
      }),
    });
    expect(inboxRes.status).toBe(200);
    const inbox = (await inboxRes.json()) as { data: { search: { nodes: InboxNode[] } } };
    const nodes = inbox.data.search.nodes;
    expect(nodes).toHaveLength(3);

    const identities = nodes.map(node => ({
      owner: node.repository.owner.login,
      repo: node.repository.name,
      number: node.number,
    }));
    expect(identities).toEqual([
      { owner: 'kilo-stub', repo: 'discussion-mixed', number: 1 },
      { owner: 'kilo-stub', repo: 'discussion-conversation-only', number: 2 },
      { owner: 'kilo-stub', repo: 'discussion-empty', number: 3 },
    ]);

    for (const node of nodes) {
      const detailRes = await fetch(
        `${base}/repos/${node.repository.owner.login}/${node.repository.name}/pulls/${node.number}`
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as PullDetail;
      expect(node.title).toBe(detail.title);
      expect(node.number).toBe(detail.number);
      expect(node.isDraft).toBe(detail.draft);
      expect(node.updatedAt).toBe(detail.updated_at);
      expect(node.author.login).toBe(detail.user.login);
    }
  } finally {
    child.kill();
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('PrReviewThreadCommentsBatch routes batch follow-up queries with aliased results', async () => {
  const { child, port, logDir } = await startStub();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query:
          'query PrReviewThreadCommentsBatch($id0: ID!, $after0: String, $id1: ID!, $after1: String) { t0: node(id: $id0) { ... on PullRequestReviewThread { comments(after: $after0) { pageInfo { hasNextPage endCursor } nodes { id } } } } t1: node(id: $id1) { ... on PullRequestReviewThread { comments(after: $after1) { pageInfo { hasNextPage endCursor } nodes { id } } } } }',
        variables: { id0: 'thread-0', after0: null, id1: 'thread-1', after1: null },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Record<
        string,
        { comments: { pageInfo: { hasNextPage: boolean }; nodes: unknown[] } }
      > | null;
      errors?: unknown;
    };
    expect(body.errors).toBeUndefined();
    expect(Object.keys(body.data ?? {}).sort()).toEqual(['t0', 't1']);
    expect(body.data?.t0?.comments.pageInfo.hasNextPage).toBe(false);
    expect(body.data?.t0?.comments.nodes).toEqual([]);
    expect(body.data?.t1?.comments.pageInfo.hasNextPage).toBe(false);
    expect(body.data?.t1?.comments.nodes).toEqual([]);
  } finally {
    child.kill();
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});
