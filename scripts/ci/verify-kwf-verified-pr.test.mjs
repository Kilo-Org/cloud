import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyKwfVerifiedPr } from './verify-kwf-verified-pr.mjs';

const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const OTHER_SHA = 'c'.repeat(40);
const SCOPES = [
  'package.json#format:check',
  'package.json#typecheck',
  'package.json#lint',
  'apps/web/package.json#test',
];

const baseEnv = {
  eventName: 'pull_request',
  repository: 'Kilo-Org/cloud',
  token: 'test-token',
  prAuthorLogin: 'kilo-kwf-publisher[bot]',
  prHeadRepo: 'Kilo-Org/cloud',
  prBaseRef: 'main',
  prHeadSha: HEAD_SHA,
  prBaseSha: BASE_SHA,
  apiBase: 'https://api.github.test',
};

function trailer({ base = BASE_SHA, patch = '0123456789ab', scopes = SCOPES } = {}) {
  return `Kwf-Verified: v1 base=${base} patch=${patch} scopes=${scopes.join(',')}`;
}

function makeCommit(message, overrides = {}) {
  const { commit: commitOverrides, ...rest } = overrides;
  return {
    sha: HEAD_SHA,
    commit: {
      message,
      verification: { verified: true, reason: 'valid' },
      ...(commitOverrides ?? {}),
    },
    author: { login: 'iscekic' },
    committer: { login: 'iscekic' },
    ...rest,
  };
}

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function makeFetch(commit, overrides = {}) {
  const signature =
    overrides.signature === undefined
      ? {
          isValid: true,
          state: 'VALID',
          signer: { login: 'iscekic' },
        }
      : overrides.signature;
  return async (url, init) => {
    overrides.urls?.push({ url, init });
    if (overrides.status) return jsonResponse({}, overrides.status);
    if (overrides.throwError) throw new Error('network down');
    if (url.endsWith('/graphql')) {
      if (overrides.graphqlErrors) return jsonResponse({ errors: [{ message: 'boom' }] });
      return jsonResponse({ data: { repository: { object: { signature } } } });
    }
    if (url.endsWith(`/repos/Kilo-Org/cloud/commits/${HEAD_SHA}`)) return jsonResponse(commit);
    return jsonResponse({}, 404);
  };
}

test('verifies a GPG-signed Kwf-Verified PR commit and returns its scopes', async () => {
  const urls = [];
  const result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(makeCommit(`feat: change\n\n${trailer()}\n`), { urls }),
  });
  assert.equal(result.verified, true);
  assert.equal(result.reason, 'verified-kwf-commit');
  assert.equal(result.baseSha, BASE_SHA);
  assert.equal(result.patchSha, '0123456789ab');
  assert.deepEqual(result.scopes, SCOPES);
  assert.equal(urls.length, 2);
  assert.equal(urls[0].url, `https://api.github.test/repos/Kilo-Org/cloud/commits/${HEAD_SHA}`);
  assert.equal(urls[0].init.headers.Authorization, 'Bearer test-token');
  assert.equal(urls[1].url, 'https://api.github.test/graphql');
  assert.equal(urls[1].init.method, 'POST');
});

test('accepts a trailer appended after a body paragraph', async () => {
  const result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(makeCommit(`feat: change\n\nBody paragraph.\n\n${trailer()}\n`)),
  });
  assert.equal(result.verified, true);
});

test('never activates on merge_group or push events', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return jsonResponse({});
  };
  for (const eventName of ['merge_group', 'push']) {
    const result = await verifyKwfVerifiedPr({ ...baseEnv, eventName }, { fetchImpl });
    assert.deepEqual(result, { verified: false, scopes: [], reason: 'not-pull-request' });
  }
  assert.equal(called, false);
});

test('fails closed on non-canonical repo, fork PR, missing token, non-publisher author, or invalid SHAs', async () => {
  const fetchImpl = async () => {
    throw new Error('must not call API');
  };
  const cases = [
    [{ repository: 'fork/cloud' }, 'non-canonical-repo'],
    [{ token: '' }, 'missing-token'],
    [{ prAuthorLogin: 'someone' }, 'non-publisher-author'],
    [{ prHeadRepo: 'fork/cloud' }, 'fork-head-repo'],
    [{ prHeadRepo: '' }, 'fork-head-repo'],
    [{ prBaseRef: 'stacked' }, 'non-main-base'],
    [{ prBaseRef: '' }, 'non-main-base'],
    [{ prHeadSha: 'not-a-sha' }, 'invalid-head-sha'],
    [{ prBaseSha: 'not-a-sha' }, 'invalid-base-sha'],
  ];
  for (const [override, reason] of cases) {
    const result = await verifyKwfVerifiedPr({ ...baseEnv, ...override }, { fetchImpl });
    assert.deepEqual(result, { verified: false, scopes: [], reason });
  }
});

test('fails closed on API failures', async () => {
  for (const overrides of [{ status: 500 }, { throwError: true }]) {
    const result = await verifyKwfVerifiedPr(baseEnv, {
      fetchImpl: makeFetch(makeCommit('unused'), overrides),
    });
    assert.deepEqual(result, { verified: false, scopes: [], reason: 'api-error' });
  }
});

test('rejects a spoofed Git author when the GraphQL cryptographic signer is untrusted', async () => {
  const commit = makeCommit(`feat: change\n\n${trailer()}\n`, {
    author: { login: 'iscekic' },
    committer: { login: 'attacker' },
  });
  const result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(commit, {
      signature: { isValid: true, state: 'VALID', signer: { login: 'attacker' } },
    }),
  });
  assert.deepEqual(result, { verified: false, scopes: [], reason: 'unverified-signer' });
});

test('fails closed on commit SHA mismatch, unverified signature, or invalid GraphQL signer state', async () => {
  let result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(makeCommit(`feat: change\n\n${trailer()}\n`, { sha: OTHER_SHA })),
  });
  assert.deepEqual(result, { verified: false, scopes: [], reason: 'commit-sha-mismatch' });

  result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(
      makeCommit(`feat: change\n\n${trailer()}\n`, {
        commit: { verification: { verified: false } },
      })
    ),
  });
  assert.deepEqual(result, { verified: false, scopes: [], reason: 'unverified-signature' });

  result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(
      makeCommit(`feat: change\n\n${trailer()}\n`, {
        commit: { verification: { verified: true, reason: 'unverified_email' } },
      })
    ),
  });
  assert.deepEqual(result, { verified: false, scopes: [], reason: 'unverified-signature' });

  result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(makeCommit(`feat: change\n\n${trailer()}\n`), {
      signature: { isValid: true, state: 'INVALID', signer: { login: 'iscekic' } },
    }),
  });
  assert.deepEqual(result, { verified: false, scopes: [], reason: 'unverified-signer' });

  result = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(makeCommit(`feat: change\n\n${trailer()}\n`), {
      signature: { isValid: false, state: 'VALID', signer: { login: 'iscekic' } },
    }),
  });
  assert.deepEqual(result, { verified: false, scopes: [], reason: 'unverified-signer' });
});

test('fails closed on missing, duplicated, body-quoted, or malformed trailers', async () => {
  const cases = [
    [makeCommit('feat: change'), 'missing-trailer'],
    [makeCommit(`feat: change\n\n${trailer()}\n${trailer()}\n`), 'invalid-trailer'],
    [
      makeCommit(`feat: change\n\n${trailer()}\n\nQuoted receipt from the body.\n`),
      'missing-trailer',
    ],
    [makeCommit(`feat: change\n\nLooks good:\n${trailer()}\n`), 'invalid-trailer'],
    [
      makeCommit(`feat: change\n\nKwf-Verified: v1 base=${BASE_SHA} patch=0123456789ab scopes=\n`),
      'invalid-trailer',
    ],
    [makeCommit(`feat: change\n\n${trailer({ patch: 'abcdef12345' })}\n`), 'invalid-trailer'],
    [
      makeCommit(`feat: change\n\n${trailer({ scopes: ['package.json#lint', 'a,,b'] })}\n`),
      'invalid-trailer',
    ],
    [
      makeCommit(
        `feat: change\n\nKwf-Verified: v1 base=${BASE_SHA} patch=0123456789ab scopes=a%20b\n`
      ),
      'invalid-trailer',
    ],
  ];
  for (const [commit, reason] of cases) {
    const result = await verifyKwfVerifiedPr(baseEnv, { fetchImpl: makeFetch(commit) });
    assert.deepEqual(result, { verified: false, scopes: [], reason });
  }
});

test('rejects a stale trailer base that differs from the HEAD^1 base SHA', async () => {
  const stale = await verifyKwfVerifiedPr(
    { ...baseEnv, prBaseSha: OTHER_SHA },
    { fetchImpl: makeFetch(makeCommit(`feat: change\n\n${trailer({ base: BASE_SHA })}\n`)) }
  );
  assert.deepEqual(stale, { verified: false, scopes: [], reason: 'base-mismatch' });
});
