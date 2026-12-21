import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  escapeMarkdown,
  HttpOperatorError,
  parseHttpLoopCli,
  runHttpOperatorLoop,
  writeSummary,
  writeSummaryJson,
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
        res.end(out.raw ?? JSON.stringify(out.body));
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

test('parseHttpLoopCli validates op, mode/lane, args, urls, flags, and reason', () => {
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
  assert.throws(
    () =>
      parseHttpLoopCli([
        '--op',
        'health-check',
        '--mode',
        'dry-run',
        '--lane',
        'read',
        '--reason',
        '--summary-file',
        'x.json',
      ]),
    err => err instanceof HttpOperatorError && err.code === 'missing_flag_value'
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
    '--job-deadline-ms',
    '1900000000000',
  ]);
  assert.deepEqual(parsed.args, {});
  assert.equal(parsed.jobDeadlineMs, 1900000000000);
  for (const badUrl of [
    'https://sts.kilo-sts.dev/extra',
    ['https://', 'u', ':', 'p', '@sts.kilo-sts.dev'].join(''),
    'http://sts.kilo-sts.dev',
    'https://sts.kilo-sts.dev?a=1',
  ]) {
    assert.throws(
      () =>
        parseHttpLoopCli([
          '--op',
          'health-check',
          '--mode',
          'dry-run',
          '--lane',
          'read',
          '--sts-url',
          badUrl,
          '--reason',
          'bad url',
        ]),
      err => err instanceof HttpOperatorError && err.code === 'invalid_sts_url'
    );
  }
  const withDashCursor = parseHttpLoopCli([
    '--op',
    'health-check',
    '--mode',
    'dry-run',
    '--lane',
    'read',
    '--cursor',
    '--opaque-cursor',
    '--reason',
    'resume',
  ]);
  assert.equal(withDashCursor.cursor, '--opaque-cursor');

  const backfillApply = parseHttpLoopCli([
    '--op',
    'backfill-workos-display-names',
    '--mode',
    'apply',
    '--lane',
    'write',
    '--args-json',
    '{"organizationId":"30f1620a-4aad-4456-bf4d-550f335e6f55"}',
    '--reason',
    'Backfill Anaconda display names',
  ]);
  assert.deepEqual(backfillApply.args, {
    organizationId: '30f1620a-4aad-4456-bf4d-550f335e6f55',
  });
  assert.throws(
    () =>
      parseHttpLoopCli([
        '--op',
        'backfill-workos-display-names',
        '--mode',
        'apply',
        '--lane',
        'read',
        '--reason',
        'wrong lane',
      ]),
    err => err instanceof HttpOperatorError && err.code === 'mode_lane_mismatch'
  );
});

test('runHttpOperatorLoop rejects programmatic apply on read-only op', async () => {
  await assert.rejects(
    () =>
      runHttpOperatorLoop({
        op: 'health-check',
        mode: 'apply',
        lane: 'write',
        args: {},
        cursor: null,
        reason: 'direct call',
        stsUrl: 'http://127.0.0.1:1',
        appUrl: 'http://127.0.0.1:1',
        summaryFile: 'unused.json',
      }),
    err => err instanceof HttpOperatorError && err.code === 'apply_not_allowed'
  );
});

test('runHttpOperatorLoop rejects cursor cycles (A->B->A) and preserves progress on failure', async () => {
  const oidcServer = await startJsonServer(() => ({ body: { value: 'oidc-jwt' } }));
  const stsServer = await startJsonServer(() => ({
    body: {
      tokens: [{ status: 'issued', audience: 'web', scope: 'web:operator.read', token: 'sts-jwt' }],
    },
  }));
  let call = 0;
  const webServer = await startJsonServer(() => {
    call += 1;
    if (call === 1) return { body: { nextCursor: 'cur-a', counts: { ok: 2 } } };
    if (call === 2) return { body: { nextCursor: 'cur-b', counts: { ok: 3 } } };
    return { body: { nextCursor: 'cur-a', counts: { ok: 1 } } };
  });

  try {
    const progress = { batches: 0, lastCursor: null, counts: {} };
    await assert.rejects(
      () =>
        runHttpOperatorLoop(
          {
            op: 'health-check',
            mode: 'dry-run',
            lane: 'read',
            args: {},
            cursor: null,
            reason: 'cycle test',
            stsUrl: stsServer.url,
            appUrl: webServer.url,
            summaryFile: 'unused.json',
          },
          {
            env: {
              ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.url}/oidc`,
              ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-oidc-req-token',
            },
            progress,
          }
        ),
      err => err instanceof HttpOperatorError && err.code === 'stalled_cursor'
    );
    assert.equal(progress.batches, 2);
    assert.equal(progress.lastCursor, 'cur-b');
    assert.deepEqual(progress.counts, { ok: 5 });
  } finally {
    await Promise.all([oidcServer.close(), stsServer.close(), webServer.close()]);
  }
});

test('runHttpOperatorLoop fails closed with checkpoint before exceeding cursor history limit', async () => {
  const oidcServer = await startJsonServer(() => ({ body: { value: 'oidc-jwt' } }));
  const stsServer = await startJsonServer(() => ({
    body: {
      tokens: [{ status: 'issued', audience: 'web', scope: 'web:operator.read', token: 'sts-jwt' }],
    },
  }));
  let call = 0;
  const webServer = await startJsonServer(() => {
    call += 1;
    return { body: { nextCursor: `cur-${call}`, counts: { ok: 1 } } };
  });

  try {
    const progress = { batches: 0, lastCursor: null, counts: {} };
    await assert.rejects(
      () =>
        runHttpOperatorLoop(
          {
            op: 'health-check',
            mode: 'dry-run',
            lane: 'read',
            args: {},
            cursor: null,
            reason: 'cursor cap test',
            stsUrl: stsServer.url,
            appUrl: webServer.url,
            summaryFile: 'unused.json',
          },
          {
            env: {
              ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.url}/oidc`,
              ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-oidc-req-token',
            },
            maxTrackedCursors: 2,
            progress,
          }
        ),
      err => err instanceof HttpOperatorError && err.code === 'cursor_history_limit_reached'
    );
    assert.equal(progress.batches, 2);
    assert.equal(progress.lastCursor, 'cur-2');
    assert.deepEqual(progress.counts, { ok: 2 });
  } finally {
    await Promise.all([oidcServer.close(), stsServer.close(), webServer.close()]);
  }
});

test('HTTP operator workflow and default STS URL match services/sts canonical production issuer', () => {
  const wrangler = readFileSync(new URL('../services/sts/wrangler.jsonc', import.meta.url), 'utf8');
  const issuerMatch = wrangler.match(/"STS_ISSUER":\s*"([^"]+)"/);
  assert.ok(issuerMatch, 'STS_ISSUER must exist in services/sts/wrangler.jsonc');
  const canonicalIssuer = issuerMatch[1];

  const parsed = parseHttpLoopCli([
    '--op',
    'health-check',
    '--mode',
    'dry-run',
    '--lane',
    'read',
    '--reason',
    'issuer check',
  ]);
  assert.equal(parsed.stsUrl, canonicalIssuer);

  const workflow = readFileSync(
    new URL('../.github/workflows/prod-operator-script.yml', import.meta.url),
    'utf8'
  );
  const matches = [...workflow.matchAll(/--sts-url\s+(\S+)/g)].map(m => m[1]);
  assert.equal(matches.length, 2);
  for (const url of matches) {
    assert.equal(url, canonicalIssuer);
  }
});

test('runHttpOperatorLoop persists checkpoints per batch and stops before job deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-loop-checkpoint-'));
  const summaryFile = join(dir, 'summary.json');
  const oidcServer = await startJsonServer(() => ({ body: { value: 'oidc-jwt' } }));
  const stsServer = await startJsonServer(() => ({
    body: {
      tokens: [{ status: 'issued', audience: 'web', scope: 'web:operator.read', token: 'sts-jwt' }],
    },
  }));
  let clock = 1_000;
  let call = 0;
  const webServer = await startJsonServer(() => {
    call += 1;
    clock += 600;
    return { body: { nextCursor: `cur-${call}`, counts: { scanned: 10 } } };
  });

  try {
    const progress = { batches: 0, lastCursor: null, counts: {} };
    const config = {
      op: 'health-check',
      mode: 'dry-run',
      lane: 'read',
      args: {},
      cursor: null,
      reason: 'checkpoint test',
      jobDeadlineMs: 1_500,
      stsUrl: stsServer.url,
      appUrl: webServer.url,
      summaryFile,
    };

    await assert.rejects(
      () =>
        runHttpOperatorLoop(config, {
          env: {
            ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.url}/oidc`,
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-oidc-req-token',
          },
          now: () => clock,
          progress,
          onProgress: snap =>
            writeSummaryJson(summaryFile, {
              status: 'in_progress',
              op: config.op,
              mode: config.mode,
              lane: config.lane,
              reason: config.reason,
              ...snap,
            }),
        }),
      err => err instanceof HttpOperatorError && err.code === 'job_deadline_reached'
    );

    const persisted = JSON.parse(readFileSync(summaryFile, 'utf8'));
    assert.equal(persisted.status, 'in_progress');
    assert.equal(persisted.batches, 1);
    assert.equal(persisted.lastCursor, 'cur-1');
    assert.deepEqual(persisted.counts, { scanned: 10 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await Promise.all([oidcServer.close(), stsServer.close(), webServer.close()]);
  }
});

test('runHttpOperatorLoop handles null-prototype count keys, count cap, overflow, and invalid JSON', async () => {
  const oidcServer = await startJsonServer(() => ({ body: { value: 'oidc-jwt' } }));
  const stsServer = await startJsonServer(() => ({
    body: {
      tokens: [{ status: 'issued', audience: 'web', scope: 'web:operator.read', token: 'sts-jwt' }],
    },
  }));
  let mode = 'proto';
  const webServer = await startJsonServer(() => {
    if (mode === 'proto') {
      return { body: { nextCursor: null, counts: { toString: 2, constructor: 3 } } };
    }
    if (mode === 'cap') {
      const counts = {};
      for (let i = 0; i < 65; i += 1) counts[`k_${i}`] = 1;
      return { body: { nextCursor: null, counts } };
    }
    if (mode === 'overflow') {
      return {
        body: {
          nextCursor: `c-${Math.random()}`,
          counts: { ok: Number.MAX_SAFE_INTEGER },
        },
      };
    }
    return { raw: 'not-json' };
  });

  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.url}/oidc`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-oidc-req-token',
  };
  const baseConfig = {
    op: 'health-check',
    mode: 'dry-run',
    lane: 'read',
    args: {},
    cursor: null,
    reason: 'guards test',
    stsUrl: stsServer.url,
    appUrl: webServer.url,
    summaryFile: 'unused.json',
  };

  try {
    const protoResult = await runHttpOperatorLoop(baseConfig, { env });
    assert.deepEqual(protoResult.counts, { toString: 2, constructor: 3 });

    mode = 'cap';
    await assert.rejects(
      () => runHttpOperatorLoop(baseConfig, { env }),
      err => err instanceof HttpOperatorError && err.code === 'invalid_counts'
    );

    mode = 'overflow';
    await assert.rejects(
      () => runHttpOperatorLoop(baseConfig, { env }),
      err => err instanceof HttpOperatorError && err.code === 'count_overflow'
    );
    mode = 'bad_json';
    await assert.rejects(
      () => runHttpOperatorLoop(baseConfig, { env }),
      err => err instanceof HttpOperatorError && err.code === 'invalid_batch_response'
    );
  } finally {
    await Promise.all([oidcServer.close(), stsServer.close(), webServer.close()]);
  }
});

test('writeSummary preserves full 500-char reason in JSON and escapes Markdown in step summary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-loop-reason-'));
  const summaryFile = join(dir, 'summary.json');
  const stepSummaryFile = join(dir, 'step-summary.md');
  const longReason = `${'a'.repeat(460)} dry-run=12345 *bold* [link](x)`;
  assert.equal(longReason.length <= 500, true);
  assert.equal(longReason.length > 300, true);

  try {
    writeSummary(
      summaryFile,
      {
        status: 'completed',
        op: 'health-check',
        mode: 'dry-run',
        lane: 'read',
        reason: longReason,
        batches: 1,
        lastCursor: null,
        counts: { ok: 1 },
      },
      { GITHUB_STEP_SUMMARY: stepSummaryFile }
    );

    const json = JSON.parse(readFileSync(summaryFile, 'utf8'));
    assert.equal(json.reason, longReason);

    const md = readFileSync(stepSummaryFile, 'utf8');
    assert.ok(md.includes(escapeMarkdown(longReason)));
    assert.ok(md.includes('\\*bold\\*'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('runHttpOperatorLoop surfaces HTTP status and safe snake_case remoteError while dropping unsafe error strings', async () => {
  const oidcServer = await startJsonServer(() => ({ body: { value: 'oidc-jwt' } }));
  const stsServer = await startJsonServer(() => ({
    body: {
      tokens: [{ status: 'issued', audience: 'web', scope: 'web:operator.read', token: 'sts-jwt' }],
    },
  }));
  let mode = 'safe';
  const webServer = await startJsonServer(() =>
    mode === 'safe'
      ? { status: 404, body: { error: 'directory_not_found' } }
      : { status: 500, body: { error: 'leaked user@example.com details' } }
  );

  try {
    const baseConfig = {
      op: 'backfill-workos-display-names',
      mode: 'dry-run',
      lane: 'read',
      args: { organizationId: '30f1620a-4aad-4456-bf4d-550f335e6f55' },
      cursor: null,
      reason: 'Diagnostic error test',
      stsUrl: stsServer.url,
      appUrl: webServer.url,
      summaryFile: 'unused.json',
    };
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.url}/oidc`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-oidc-req-token',
    };

    await assert.rejects(
      runHttpOperatorLoop(baseConfig, { env }),
      err =>
        err instanceof HttpOperatorError &&
        err.code === 'operator_http_error' &&
        err.httpStatus === 404 &&
        err.remoteError === 'directory_not_found'
    );

    mode = 'unsafe';
    await assert.rejects(
      runHttpOperatorLoop(baseConfig, { env }),
      err =>
        err instanceof HttpOperatorError &&
        err.code === 'operator_http_error' &&
        err.httpStatus === 500 &&
        err.remoteError === null
    );
  } finally {
    await Promise.all([oidcServer.close(), stsServer.close(), webServer.close()]);
  }
});
