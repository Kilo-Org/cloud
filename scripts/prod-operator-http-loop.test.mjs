import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import {
  HttpOperatorError,
  parseHttpLoopCli,
  runHttpOperatorLoop,
} from './prod-operator/http-loop.mjs';

function startJsonServer(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        const out = await handler(req, body);
        res.statusCode = out.status ?? 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out.body));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test('parseHttpLoopCli rejects apply on read-only op and mode/lane mismatches', () => {
  assert.throws(
    () =>
      parseHttpLoopCli([
        '--op',
        'health-check',
        '--mode',
        'apply',
        '--lane',
        'write',
        '--reason',
        'test',
      ]),
    err => err instanceof HttpOperatorError && err.code === 'apply_not_allowed'
  );
  assert.throws(
    () =>
      parseHttpLoopCli([
        '--op',
        'health-check',
        '--mode',
        'dry-run',
        '--lane',
        'write',
        '--reason',
        'test',
      ]),
    err => err instanceof HttpOperatorError && err.code === 'mode_lane_mismatch'
  );
  const parsed = parseHttpLoopCli([
    '--op',
    'health-check',
    '--mode',
    'dry-run',
    '--lane',
    'read',
    '--args-json',
    '[]',
    '--reason',
    'default args check',
  ]);
  assert.deepEqual(parsed.args, {});
});

test('runHttpOperatorLoop paginates cursors, mints a fresh STS token per batch, and sums counts', async () => {
  let oidcCalls = 0;
  let stsCalls = 0;
  const seenTokens = [];
  const seenCursors = [];
  const sleeps = [];

  const oidcServer = await startJsonServer(req => {
    assert.equal(req.headers.authorization, 'Bearer gh-oidc-req-token');
    oidcCalls += 1;
    return { body: { value: `oidc-jwt-${oidcCalls}` } };
  });

  const stsServer = await startJsonServer((req, body) => {
    assert.equal(req.url, '/v1/token');
    stsCalls += 1;
    assert.equal(req.headers.authorization, `Bearer oidc-jwt-${stsCalls}`);
    assert.deepEqual(body, { tokens: [{ audience: 'web', scope: 'web:operator.read' }] });
    return {
      body: {
        tokens: [
          {
            status: 'issued',
            audience: 'web',
            scope: 'web:operator.read',
            token: `sts-jwt-${stsCalls}`,
          },
        ],
      },
    };
  });

  const webServer = await startJsonServer((req, body) => {
    assert.equal(req.url, '/api/internal/operator/health-check');
    seenTokens.push(req.headers.authorization);
    seenCursors.push(body.cursor);
    assert.equal(body.mode, 'dry-run');
    if (body.cursor === null) {
      return { body: { nextCursor: 'page-2', counts: { scanned: 50, ok: 1 }, retryAfterMs: 250 } };
    }
    return { body: { nextCursor: null, counts: { scanned: 25, ok: 1 } } };
  });

  try {
    const result = await runHttpOperatorLoop(
      {
        op: 'health-check',
        mode: 'dry-run',
        lane: 'read',
        args: {},
        cursor: null,
        reason: 'E2E loop test',
        stsUrl: stsServer.url,
        appUrl: webServer.url,
        summaryFile: 'unused.json',
      },
      {
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.url}/oidc`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-oidc-req-token',
        },
        sleep: async ms => {
          sleeps.push(ms);
        },
      }
    );

    assert.equal(oidcCalls, 2);
    assert.equal(stsCalls, 2);
    assert.deepEqual(seenTokens, ['Bearer sts-jwt-1', 'Bearer sts-jwt-2']);
    assert.deepEqual(seenCursors, [null, 'page-2']);
    assert.deepEqual(sleeps, [250]);
    assert.deepEqual(result.counts, { scanned: 75, ok: 2 });
    assert.equal(result.batches, 2);
  } finally {
    await Promise.all([oidcServer.close(), stsServer.close(), webServer.close()]);
  }
});
