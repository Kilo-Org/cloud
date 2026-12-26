import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');

function startStub() {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-api-stub-'));
  const logPath = path.join(logDir, 'requests.log');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, GITHUB_STUB_PORT: '0', GITHUB_STUB_LOG: logPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('stub did not start'));
    }, 5000);
    child.on('error', reject);
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`stub exited early with code ${code}`));
    });
    child.stdout.on('data', chunk => {
      buffer += chunk.toString();
      for (const line of buffer.split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event.event === 'listen') {
            clearTimeout(timer);
            child.removeAllListeners('exit');
            resolve({ child, port: event.port, logDir });
            return;
          }
        } catch {
          // Wait for the listen line.
        }
      }
    });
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
    assert.equal(inboxRes.status, 200);
    const inbox = await inboxRes.json();
    const nodes = inbox.data.search.nodes;
    assert.equal(nodes.length, 3);

    const identities = nodes.map(node => ({
      owner: node.repository.owner.login,
      repo: node.repository.name,
      number: node.number,
    }));
    assert.deepEqual(identities, [
      { owner: 'kilo-stub', repo: 'discussion-mixed', number: 1 },
      { owner: 'kilo-stub', repo: 'discussion-conversation-only', number: 2 },
      { owner: 'kilo-stub', repo: 'discussion-empty', number: 3 },
    ]);

    for (const node of nodes) {
      const detailRes = await fetch(
        `${base}/repos/${node.repository.owner.login}/${node.repository.name}/pulls/${node.number}`
      );
      assert.equal(detailRes.status, 200);
      const detail = await detailRes.json();
      assert.equal(node.title, detail.title);
      assert.equal(node.number, detail.number);
      assert.equal(node.isDraft, detail.draft);
      assert.equal(node.updatedAt, detail.updated_at);
      assert.equal(node.author.login, detail.user.login);
    }
  } finally {
    child.kill();
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});
