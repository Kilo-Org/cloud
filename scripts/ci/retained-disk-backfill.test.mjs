import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BACKFILL_MAX_CANDIDATES,
  BackfillRefusal,
  runBackfill,
  summaryMarkdown,
} from './retained-disk-backfill.mjs';

const OIDC_URL = 'https://oidc.example.test/token';
const OIDC_TOKEN = 'header.oidc.signature';
const STS_TOKEN = 'header.sts.signature';
const CANDIDATE = {
  sandboxId: `sbx-${'a'.repeat(48)}`,
  sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  generation: '22222222-2222-4222-8222-222222222222',
  allocationId: '33333333-3333-4333-8333-333333333333',
  installation: '44444444-4444-4444-8444-444444444444',
};
const DISK = {
  generation: CANDIDATE.generation,
  allocationId: CANDIDATE.allocationId,
  installation: '44444444-4444-4444-8444-444444444444',
  retained: true,
  generationMatches: true,
  allocationMatches: true,
  installationCheck: 'verified',
};
const ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token',
  CLOUD_AGENT_NEXT_URL: 'https://cloud-agent-next.example.test',
  CANDIDATES_JSON: JSON.stringify([CANDIDATE]),
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fixture(overrides = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = input instanceof URL ? input.href : String(input);
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body });
    if (url.startsWith(OIDC_URL)) {
      if (overrides.oidc !== undefined) return overrides.oidc();
      return json({ value: OIDC_TOKEN });
    }
    if (url === 'https://sts.kilo-sts.dev/v1/token') {
      if (overrides.sts !== undefined) return overrides.sts();
      const request = JSON.parse(init.body);
      return json({
        status: 'ok',
        tokens: [
          {
            status: 'issued',
            ...request.tokens[0],
            token: STS_TOKEN,
          },
        ],
      });
    }
    if (url.includes('/internal/operator/retained-disk-backfill/')) {
      if (overrides.api !== undefined) return overrides.api(url, init);
      const mode = url.endsWith('/dry-run') ? 'dry-run' : 'apply';
      return json({
        mode,
        results: [
          {
            index: 0,
            decision: mode === 'dry-run' ? 'eligible' : 'destroyed',
            disk: DISK,
          },
        ],
        counts: {
          total: 1,
          eligible: mode === 'dry-run' ? 1 : 0,
          skipped: 0,
          destroyed: mode === 'apply' ? 1 : 0,
          refused: 0,
          retryable: 0,
        },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  return { calls, fetchImpl };
}

test('dry run and apply mint only their own scope and call their own operator route', async () => {
  for (const mode of ['dry-run', 'apply']) {
    const { calls, fetchImpl } = fixture();
    const summary = await runBackfill({
      mode,
      candidatesJson: ENV.CANDIDATES_JSON,
      env: ENV,
      fetchImpl,
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[0].method, 'GET');
    assert.match(calls[0].url, /audience=https%3A%2F%2Fsts\.kilo-sts\.dev/);
    assert.equal(calls[0].headers.Authorization, 'Bearer oidc-request-token');
    assert.equal(calls[1].url, 'https://sts.kilo-sts.dev/v1/token');
    assert.deepEqual(JSON.parse(calls[1].body), {
      tokens: [
        {
          audience: 'cloud-agent-next',
          scope: `cloud-agent-next:retained-disk-backfill.${mode}`,
        },
      ],
    });
    assert.equal(
      calls[2].url,
      `https://cloud-agent-next.example.test/internal/operator/retained-disk-backfill/${mode}`
    );
    assert.equal(calls[2].headers['x-kilo-service-authorization'], `Bearer ${STS_TOKEN}`);
    assert.deepEqual(JSON.parse(calls[2].body), { candidates: [CANDIDATE] });
    assert.equal(summary.mode, mode);
    assert.equal(summary.results[0].disk.generation, CANDIDATE.generation);
    assert.equal(summary.results[0].decision, mode === 'dry-run' ? 'eligible' : 'destroyed');
    assert.equal(summary.counts.total, 1);
  }
});

test('the summary markdown names every decision without candidate identifiers', () => {
  const markdown = summaryMarkdown({
    mode: 'dry-run',
    counts: { total: 2, eligible: 1, skipped: 1, destroyed: 0, refused: 0, retryable: 0 },
    results: [
      { index: 0, decision: 'eligible', disk: DISK },
      { index: 1, decision: 'skipped', blocker: 'interactive_workspace' },
    ],
  });
  assert.match(markdown, /\| 0 \| eligible \|/);
  assert.match(markdown, /\| 1 \| skipped \| interactive_workspace \|/);
  assert.ok(!markdown.includes(CANDIDATE.sessionId));
  assert.ok(!markdown.includes(CANDIDATE.sandboxId));
});

test('rejects malformed, oversized and duplicate-shaped candidate input before any request', async () => {
  const { calls, fetchImpl } = fixture();
  const invalid = [
    '{}',
    '[]',
    JSON.stringify([CANDIDATE, { ...CANDIDATE, generation: 'bad' }]),
    JSON.stringify({ candidates: [CANDIDATE] }),
    JSON.stringify([{ ...CANDIDATE, extra: 'x' }]),
    JSON.stringify([{ ...CANDIDATE, installation: 'bad' }]),
    JSON.stringify(Array.from({ length: BACKFILL_MAX_CANDIDATES + 1 }, () => CANDIDATE)),
  ];
  for (const candidatesJson of invalid) {
    await assert.rejects(
      runBackfill({ mode: 'dry-run', candidatesJson, env: ENV, fetchImpl }),
      error => error instanceof BackfillRefusal && error.code === 'invalid_candidates'
    );
  }
  assert.equal(calls.length, 0);
});

test('rejects a denied or mismatched STS token without printing secrets', async () => {
  for (const response of [
    json({
      status: 'ok',
      tokens: [
        {
          status: 'denied',
          audience: 'cloud-agent-next',
          scope: 'cloud-agent-next:retained-disk-backfill.dry-run',
        },
      ],
    }),
    json({
      status: 'ok',
      tokens: [
        { status: 'issued', audience: 'cloud-agent-next', scope: 'wrong', token: STS_TOKEN },
      ],
    }),
    json({
      status: 'ok',
      tokens: [
        {
          status: 'issued',
          audience: 'cloud-agent-next',
          scope: 'cloud-agent-next:retained-disk-backfill.dry-run',
          token: 'not-a-jwt',
        },
      ],
    }),
    new Response('raw secret body', { status: 503 }),
  ]) {
    const { fetchImpl } = fixture({ sts: () => response });
    await assert.rejects(
      runBackfill({ mode: 'dry-run', candidatesJson: ENV.CANDIDATES_JSON, env: ENV, fetchImpl }),
      error =>
        error instanceof BackfillRefusal &&
        error.code === 'sts_failed' &&
        !error.message.includes('secret')
    );
  }
});

test('rejects malformed API responses and keeps retryable apply as a non-zero result', async () => {
  const invalidResponses = [
    json({ mode: 'apply', results: [], counts: {} }),
    json({
      mode: 'dry-run',
      results: [{ index: 0, decision: 'destroyed' }],
    }),
    json({
      mode: 'dry-run',
      results: [{ index: 1, decision: 'eligible' }],
    }),
    json({
      mode: 'dry-run',
      results: [{ index: 0, decision: 'eligible', blocker: 'INVALID' }],
    }),
    json({
      mode: 'dry-run',
      results: [
        { index: 0, decision: 'eligible', disk: { ...DISK, installationCheck: 'unknown' } },
      ],
    }),
    new Response('raw response secret', { status: 500 }),
  ];
  for (const response of invalidResponses) {
    const { fetchImpl } = fixture({ api: () => response });
    await assert.rejects(
      runBackfill({ mode: 'dry-run', candidatesJson: ENV.CANDIDATES_JSON, env: ENV, fetchImpl }),
      error =>
        error instanceof BackfillRefusal &&
        ['invalid_response', 'request_refused'].includes(error.code)
    );
  }

  const applyRetry = fixture({
    api: () =>
      json({
        mode: 'apply',
        results: [{ index: 0, decision: 'retryable', blocker: undefined, disk: DISK }],
        counts: { total: 1, eligible: 0, skipped: 0, destroyed: 0, refused: 0, retryable: 1 },
      }),
  });
  const summary = await runBackfill({
    mode: 'apply',
    candidatesJson: ENV.CANDIDATES_JSON,
    env: ENV,
    fetchImpl: applyRetry.fetchImpl,
  });
  assert.equal(summary.counts.retryable, 1);
});
