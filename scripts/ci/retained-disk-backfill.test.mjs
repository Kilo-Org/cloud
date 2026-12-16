import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  BACKFILL_CANDIDATES_PRIVATE_KEY_ENV,
  BACKFILL_ENCRYPTED_CANDIDATES_ENV,
  BACKFILL_MAX_CANDIDATES,
  BACKFILL_PILOT_APPLY_MAX_CANDIDATES,
  BACKFILL_PUBLIC_KEY_PATH,
  BackfillRefusal,
  decryptCandidates,
  encryptCandidates,
  runBackfill,
  summaryExitCode,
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
  installation: CANDIDATE.installation,
  retained: true,
  generationMatches: true,
  allocationMatches: true,
  createdForAllocationMatches: true,
  installationCheck: 'verified',
};
const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function encrypted(candidates = [CANDIDATE], key = publicKey) {
  return encryptCandidates(JSON.stringify(candidates), key);
}

function envFor(candidates = [CANDIDATE], overrides = {}) {
  return {
    ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token',
    CLOUD_AGENT_NEXT_URL: 'https://cloud-agent-next.example.test',
    [BACKFILL_ENCRYPTED_CANDIDATES_ENV]: encrypted(candidates),
    [BACKFILL_CANDIDATES_PRIVATE_KEY_ENV]: privateKey,
    ...overrides,
  };
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fixture(overrides = {}) {
  const candidates = overrides.candidates ?? [CANDIDATE];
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
      const results = candidates.map((_, index) => ({
        index,
        decision: mode === 'dry-run' ? 'eligible' : 'destroyed',
        disk: DISK,
      }));
      return json({
        mode,
        results,
        counts: {
          total: results.length,
          eligible: mode === 'dry-run' ? results.length : 0,
          skipped: 0,
          destroyed: mode === 'apply' ? results.length : 0,
          accepted: 0,
          refused: 0,
          retryable: 0,
        },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  return { calls, fetchImpl, env: envFor(candidates, overrides.env), candidates };
}

test('dry run and apply mint only their own scope and call their own operator route', async () => {
  for (const mode of ['dry-run', 'apply']) {
    const { calls, fetchImpl, env } = fixture();
    const summary = await runBackfill({
      mode,
      encryptedCandidates: env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
      env,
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
    assert.deepEqual(summary.results[0].disk, {
      retained: true,
      generationMatches: true,
      allocationMatches: true,
      createdForAllocationMatches: true,
      installationCheck: 'verified',
    });
    assert.equal(summary.results[0].decision, mode === 'dry-run' ? 'eligible' : 'destroyed');
    assert.equal(summary.counts.total, 1);
    const serialized = JSON.stringify(summary);
    for (const value of Object.values(CANDIDATE)) assert.ok(!serialized.includes(value));
  }
});

test('the summary markdown names only indexes, decisions, blockers and match flags', () => {
  const markdown = summaryMarkdown({
    mode: 'dry-run',
    counts: {
      total: 2,
      eligible: 1,
      skipped: 1,
      destroyed: 0,
      accepted: 0,
      refused: 0,
      retryable: 0,
    },
    results: [
      {
        index: 0,
        decision: 'eligible',
        disk: {
          retained: true,
          generationMatches: true,
          allocationMatches: true,
          createdForAllocationMatches: true,
          installationCheck: 'verified',
        },
      },
      { index: 1, decision: 'skipped', blocker: 'interactive_workspace' },
    ],
  });
  assert.match(markdown, /\| 0 \| eligible \|/);
  assert.match(markdown, /\| 1 \| skipped \| interactive_workspace \|/);
  for (const value of Object.values(CANDIDATE)) assert.ok(!markdown.includes(value));
});

test('encryption round-trips validated candidates and the committed public key encrypts them', () => {
  const ciphertext = encrypted();
  assert.ok(!ciphertext.includes(CANDIDATE.sandboxId));
  assert.ok(!ciphertext.includes(CANDIDATE.sessionId));
  assert.deepEqual(decryptCandidates(ciphertext, privateKey), [CANDIDATE]);

  const committedKey = readFileSync(BACKFILL_PUBLIC_KEY_PATH, 'utf8');
  const committedCiphertext = encryptCandidates(JSON.stringify([CANDIDATE]), committedKey);
  assert.ok(!committedCiphertext.includes(CANDIDATE.allocationId));
  assert.ok(committedCiphertext.length > 0);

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
    assert.throws(
      () => encryptCandidates(candidatesJson, publicKey),
      error => error instanceof BackfillRefusal && error.code === 'invalid_candidates'
    );
  }
});

test('rejects malformed or wrongly decrypted envelopes and missing keys before any request', async () => {
  const { calls, fetchImpl, env } = fixture();
  for (const encryptedCandidates of [
    '',
    'not-base64',
    'e30=',
    Buffer.from('{}').toString('base64'),
  ]) {
    await assert.rejects(
      runBackfill({ mode: 'dry-run', encryptedCandidates, env, fetchImpl }),
      error =>
        error instanceof BackfillRefusal &&
        ['invalid_encrypted_candidates', 'invalid_candidates_json'].includes(error.code)
    );
  }
  const wrongKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
  await assert.rejects(
    runBackfill({
      mode: 'dry-run',
      encryptedCandidates: env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
      env: { ...env, [BACKFILL_CANDIDATES_PRIVATE_KEY_ENV]: wrongKey },
      fetchImpl,
    }),
    error => error instanceof BackfillRefusal && error.code === 'decryption_failed'
  );
  await assert.rejects(
    runBackfill({
      mode: 'dry-run',
      encryptedCandidates: env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
      env: { ...env, [BACKFILL_CANDIDATES_PRIVATE_KEY_ENV]: '' },
      fetchImpl,
    }),
    error => error instanceof BackfillRefusal && error.code === 'candidates_key_unavailable'
  );
  assert.equal(calls.length, 0);
});

test('masks every decrypted candidate value in Actions before the first request', async () => {
  const { calls, fetchImpl, env } = fixture();
  const events = [];
  const summary = await runBackfill({
    mode: 'dry-run',
    encryptedCandidates: env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
    env: { ...env, GITHUB_ACTIONS: 'true' },
    fetchImpl: async (...args) => {
      events.push('fetch');
      return fetchImpl(...args);
    },
    maskWrite: line => events.push(line),
  });
  const masks = events.filter(event => event.startsWith('::add-mask::'));
  for (const value of Object.values(CANDIDATE)) {
    assert.ok(masks.includes(`::add-mask::${value}`), `masked ${value}`);
  }
  assert.equal(events.indexOf('fetch') > events.lastIndexOf(masks.at(-1)), true);
  assert.equal(calls.length, 3);
  assert.ok(!JSON.stringify(summary).includes(CANDIDATE.sessionId));
});

test('apply enforces the five-volume pilot limit unless expansion is explicit', async () => {
  const candidates = Array.from(
    { length: BACKFILL_PILOT_APPLY_MAX_CANDIDATES + 1 },
    (_, index) => ({
      ...CANDIDATE,
      sandboxId: `sbx-${index.toString(16).padStart(48, '0')}`,
      sessionId: `workspace_${index.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`,
    })
  );
  const fixtureResult = fixture({ candidates });
  await assert.rejects(
    runBackfill({
      mode: 'apply',
      encryptedCandidates: fixtureResult.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
      env: fixtureResult.env,
      fetchImpl: fixtureResult.fetchImpl,
    }),
    error => error instanceof BackfillRefusal && error.code === 'pilot_limit_exceeded'
  );
  assert.equal(fixtureResult.calls.length, 0);

  const expanded = await runBackfill({
    mode: 'apply',
    encryptedCandidates: fixtureResult.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
    env: fixtureResult.env,
    fetchImpl: fixtureResult.fetchImpl,
    allowExpansion: true,
  });
  assert.equal(expanded.counts.total, candidates.length);
  assert.equal(expanded.counts.destroyed, candidates.length);
  assert.equal(fixtureResult.calls.length, 3);
});

test('treats an accepted EC2 teardown as non-failing and a retryable call as failure', async () => {
  const accepted = fixture({
    api: () =>
      json({
        mode: 'apply',
        results: [{ index: 0, decision: 'accepted', disk: DISK }],
        counts: {
          total: 1,
          eligible: 0,
          skipped: 0,
          destroyed: 0,
          accepted: 1,
          refused: 0,
          retryable: 0,
        },
      }),
  });
  const acceptedSummary = await runBackfill({
    mode: 'apply',
    encryptedCandidates: accepted.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
    env: accepted.env,
    fetchImpl: accepted.fetchImpl,
  });
  assert.equal(acceptedSummary.counts.accepted, 1);
  assert.equal(acceptedSummary.counts.retryable, 0);
  assert.equal(summaryExitCode(acceptedSummary), 0);
  assert.match(summaryMarkdown(acceptedSummary), /\| 0 \| accepted \|/);

  const retryable = fixture({
    api: () =>
      json({
        mode: 'apply',
        results: [{ index: 0, decision: 'retryable', disk: DISK }],
        counts: {
          total: 1,
          eligible: 0,
          skipped: 0,
          destroyed: 0,
          accepted: 0,
          refused: 0,
          retryable: 1,
        },
      }),
  });
  const retryableSummary = await runBackfill({
    mode: 'apply',
    encryptedCandidates: retryable.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
    env: retryable.env,
    fetchImpl: retryable.fetchImpl,
  });
  assert.equal(retryableSummary.counts.retryable, 1);
  assert.equal(summaryExitCode(retryableSummary), 1);

  const callFailure = fixture({
    api: () =>
      json({
        mode: 'dry-run',
        results: [{ index: 0, decision: 'skipped', blocker: 'sandbox_call_failed' }],
        counts: {
          total: 1,
          eligible: 0,
          skipped: 1,
          destroyed: 0,
          accepted: 0,
          refused: 0,
          retryable: 0,
        },
      }),
  });
  const callFailureSummary = await runBackfill({
    mode: 'dry-run',
    encryptedCandidates: callFailure.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
    env: callFailure.env,
    fetchImpl: callFailure.fetchImpl,
  });
  assert.equal(summaryExitCode(callFailureSummary), 1);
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
    const { fetchImpl, env } = fixture({ sts: () => response });
    await assert.rejects(
      runBackfill({
        mode: 'dry-run',
        encryptedCandidates: env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
        env,
        fetchImpl,
      }),
      error =>
        error instanceof BackfillRefusal &&
        error.code === 'sts_failed' &&
        !error.message.includes('secret')
    );
  }
});

test('the workflow accepts only the encrypted envelope and uses the protected environment secret', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/retained-disk-backfill.yml', import.meta.url),
    'utf8'
  );
  assert.match(workflow, /encrypted_candidates:/);
  assert.doesNotMatch(workflow, /candidates_json/);
  assert.doesNotMatch(workflow, /CANDIDATES_JSON/);
  assert.match(workflow, /BACKFILL_ENCRYPTED_CANDIDATES: \$\{\{ inputs\.encrypted_candidates \}\}/);
  assert.match(
    workflow,
    /BACKFILL_CANDIDATES_PRIVATE_KEY: \$\{\{ secrets\.RETAINED_DISK_BACKFILL_CANDIDATES_PRIVATE_KEY \}\}/
  );
});

test('preserves sanitized row outcomes from partial 502 and 503 responses and exits nonzero', async () => {
  const secondSessionId = 'workspace_55555555-5555-4555-8555-555555555555';
  const thirdSessionId = 'workspace_66666666-6666-4666-8666-666666666666';
  const candidates = [
    CANDIDATE,
    {
      ...CANDIDATE,
      sandboxId: `sbx-${'b'.repeat(48)}`,
      sessionId: secondSessionId,
    },
    {
      ...CANDIDATE,
      sandboxId: `sbx-${'c'.repeat(48)}`,
      sessionId: thirdSessionId,
    },
  ];
  const partial = fixture({
    candidates: candidates.slice(0, 2),
    api: () =>
      json(
        {
          mode: 'apply',
          results: [
            { index: 0, decision: 'accepted', disk: DISK },
            { index: 1, decision: 'retryable', blocker: 'sandbox_call_failed' },
          ],
          counts: {
            total: 2,
            eligible: 0,
            skipped: 0,
            destroyed: 0,
            accepted: 1,
            refused: 0,
            retryable: 1,
          },
        },
        502
      ),
  });
  const partialSummary = await runBackfill({
    mode: 'apply',
    encryptedCandidates: partial.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
    env: partial.env,
    fetchImpl: partial.fetchImpl,
  });
  assert.deepEqual(partialSummary.results, [
    {
      index: 0,
      decision: 'accepted',
      disk: {
        retained: true,
        generationMatches: true,
        allocationMatches: true,
        createdForAllocationMatches: true,
        installationCheck: 'verified',
      },
    },
    { index: 1, decision: 'retryable', blocker: 'sandbox_call_failed' },
  ]);
  assert.equal(partialSummary.counts.accepted, 1);
  assert.equal(summaryExitCode(partialSummary), 1);

  const lookup = fixture({
    candidates,
    api: () =>
      json(
        {
          mode: 'apply',
          results: [
            { index: 0, decision: 'accepted', disk: DISK },
            { index: 1, decision: 'retryable', blocker: 'evidence_unavailable' },
            { index: 2, decision: 'skipped', blocker: 'not_attempted' },
          ],
          counts: {
            total: 3,
            eligible: 0,
            skipped: 1,
            destroyed: 0,
            accepted: 1,
            refused: 0,
            retryable: 1,
          },
        },
        503
      ),
  });
  const lookupSummary = await runBackfill({
    mode: 'apply',
    encryptedCandidates: lookup.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
    env: lookup.env,
    fetchImpl: lookup.fetchImpl,
  });
  assert.deepEqual(lookupSummary.results, [
    {
      index: 0,
      decision: 'accepted',
      disk: {
        retained: true,
        generationMatches: true,
        allocationMatches: true,
        createdForAllocationMatches: true,
        installationCheck: 'verified',
      },
    },
    { index: 1, decision: 'retryable', blocker: 'evidence_unavailable' },
    { index: 2, decision: 'skipped', blocker: 'not_attempted' },
  ]);
  assert.equal(summaryExitCode(lookupSummary), 1);
  assert.ok(!JSON.stringify(lookupSummary).includes(secondSessionId));
  assert.ok(!JSON.stringify(lookupSummary).includes(thirdSessionId));

  const bare = fixture({ api: () => json({ error: 'evidence_unavailable' }, 503) });
  await assert.rejects(
    runBackfill({
      mode: 'dry-run',
      encryptedCandidates: bare.env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
      env: bare.env,
      fetchImpl: bare.fetchImpl,
    }),
    error => error instanceof BackfillRefusal && error.code === 'request_refused'
  );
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
    json({
      mode: 'dry-run',
      results: [
        { index: 0, decision: 'eligible', disk: { ...DISK, createdForAllocationMatches: 'yes' } },
      ],
    }),
    new Response('raw response secret', { status: 500 }),
  ];
  for (const response of invalidResponses) {
    const { fetchImpl, env } = fixture({ api: () => response });
    await assert.rejects(
      runBackfill({
        mode: 'dry-run',
        encryptedCandidates: env[BACKFILL_ENCRYPTED_CANDIDATES_ENV],
        env,
        fetchImpl,
      }),
      error =>
        error instanceof BackfillRefusal &&
        ['invalid_response', 'request_refused'].includes(error.code)
    );
  }
});
