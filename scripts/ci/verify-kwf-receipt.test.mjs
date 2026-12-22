import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyKwfReceipt } from './verify-kwf-receipt.mjs';

const HEAD_SHA = 'a'.repeat(40);
const FIRST_SHA = 'd'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const TRAILER_BASE = 'c'.repeat(40);

const WEB_SCOPES = [
  'package.json#format:check',
  'package.json#typecheck',
  'package.json#lint',
  'package.json#web:dependency-cycle-check',
  'apps/web/package.json#test',
  'apps/web/package.json#build',
];

const baseEnv = {
  eventName: 'pull_request',
  repository: 'Kilo-Org/cloud',
  token: 'test-token',
  prNumber: 1,
  prHeadSha: HEAD_SHA,
  apiBase: 'https://api.github.test',
};

function trailer(scopes = WEB_SCOPES, base = TRAILER_BASE) {
  return `Kwf-Verified: v1 base=${base} patch=0123456789abcdef scopes=${scopes.join(',')}`;
}

function makeCommit(sha, message = 'feat: change', overrides = {}) {
  const { commit: commitOverrides, ...rest } = overrides;
  return {
    sha,
    commit: {
      message,
      author: { email: 'igor@kilocode.ai' },
      committer: { email: 'igor@kilocode.ai' },
      verification: { verified: true, reason: 'valid' },
      ...(commitOverrides ?? {}),
    },
    author: { login: 'iscekic' },
    ...rest,
  };
}

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function makeAffected(overrides = {}) {
  return () => ({
    base: TRAILER_BASE,
    base_valid: true,
    full: false,
    full_checks: [],
    dirs: ['apps/web'],
    test_only_dirs: [],
    ...overrides,
  });
}

function makeFetch(overrides = {}) {
  const filesPages = overrides.filesPages ?? [[{ filename: 'apps/web/src/app/page.tsx' }]];
  const totalFiles = filesPages.reduce((sum, page) => sum + page.length, 0);
  const pr = overrides.pr ?? {
    user: { login: 'kilo-kwf-publisher[bot]' },
    head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
    base: { ref: 'main', sha: BASE_SHA },
    changed_files: totalFiles,
  };
  const commits = overrides.commits ?? [
    makeCommit(FIRST_SHA),
    makeCommit(HEAD_SHA, `feat: change\n\n${trailer()}\n`),
  ];
  const prCompare = overrides.prCompare ?? {
    status: 'ahead',
    merge_base_commit: { sha: TRAILER_BASE },
  };
  const mainCompare = overrides.mainCompare ?? { status: 'ahead', ahead_by: 3 };
  const graphqlSigners = overrides.graphqlSigners;

  return async url => {
    if (overrides.status) return jsonResponse({}, overrides.status);
    if (url.endsWith('/graphql')) {
      const repository = {};
      const count = Array.isArray(commits) ? commits.length : 0;
      for (let index = 0; index < count; index += 1) {
        const signer = graphqlSigners ? graphqlSigners[index] : { login: 'iscekic' };
        repository[`c${index}`] = {
          signature: { isValid: signer !== null, signer },
        };
      }
      return jsonResponse({ data: { repository } });
    }
    const filesMatch = url.match(/\/pulls\/1\/files\?per_page=100&page=(\d+)$/);
    if (filesMatch) {
      const pageIndex = Number(filesMatch[1]) - 1;
      return jsonResponse(filesPages[pageIndex] ?? []);
    }
    if (url.endsWith('/pulls/1/commits?per_page=100')) return jsonResponse(commits);
    if (url.endsWith('/pulls/1')) return jsonResponse(pr);
    if (url.endsWith(`/compare/${BASE_SHA}...${HEAD_SHA}`)) return jsonResponse(prCompare);
    if (url.endsWith(`/compare/${TRAILER_BASE}...main`)) return jsonResponse(mainCompare);
    return jsonResponse({}, 404);
  };
}

test('reuses a verified KWF receipt covering affected web workspace and statics', async () => {
  const result = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch(),
    detectAffected: makeAffected(),
  });
  assert.equal(result.reused, true);
  assert.equal(result.reason, 'verified-kwf-receipt');
  assert.equal(result.baseSha, TRAILER_BASE);
  assert.deepEqual(result.scopes, WEB_SCOPES);
});

test('paginates /pulls/{n}/files across multiple pages cleanly when count matches', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `apps/web/src/f${i}.ts` }));
  const page2 = [{ filename: 'apps/web/src/last.ts' }];
  const result = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ filesPages: [page1, page2] }),
    detectAffected: makeAffected(),
  });
  assert.equal(result.reused, true);
});

test('fails closed on merge_group, push, forks, non-bot author, unsigned commits, and wrong GraphQL signer', async () => {
  for (const eventName of ['merge_group', 'push']) {
    const out = await verifyKwfReceipt(
      { ...baseEnv, eventName },
      {
        fetchImpl: async () => {
          throw new Error('must not fetch');
        },
        detectAffected: makeAffected(),
      }
    );
    assert.equal(out.reused, false);
    assert.equal(out.reason, 'not-pull-request');
  }

  const fork = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      pr: {
        user: { login: 'kilo-kwf-publisher[bot]' },
        head: { sha: HEAD_SHA, repo: { full_name: 'attacker/cloud' } },
        base: { ref: 'main', sha: BASE_SHA },
        changed_files: 1,
      },
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(fork.reason, 'fork-head-repo');

  const human = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      pr: {
        user: { login: 'iscekic' },
        head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
        base: { ref: 'main', sha: BASE_SHA },
        changed_files: 1,
      },
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(human.reason, 'non-publisher-author');

  const unsigned = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      commits: [
        makeCommit(FIRST_SHA, 'feat: unsigned', {
          commit: { verification: { verified: false, reason: 'unsigned' } },
        }),
        makeCommit(HEAD_SHA, `feat: change\n\n${trailer()}\n`),
      ],
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(unsigned.reason, 'unverified-commit');

  const wrongSigner = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ graphqlSigners: [{ login: 'iscekic' }, { login: 'other-user' }] }),
    detectAffected: makeAffected(),
  });
  assert.equal(wrongSigner.reason, 'unverified-graphql-signer');
});

test('fails closed on missing/duplicate trailers, base mismatch, diverged/stale main, and invalid compare status', async () => {
  for (const message of ['feat: no trailer', `feat: dup\n\n${trailer()}\n${trailer()}\n`]) {
    const out = await verifyKwfReceipt(baseEnv, {
      fetchImpl: makeFetch({ commits: [makeCommit(HEAD_SHA, message)] }),
      detectAffected: makeAffected(),
    });
    assert.equal(out.reason, 'invalid-trailer-count');
  }

  const mismatch = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      prCompare: { status: 'ahead', merge_base_commit: { sha: 'e'.repeat(40) } },
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(mismatch.reason, 'trailer-base-mismatch');

  const badStatus = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      prCompare: { status: 'diverged', merge_base_commit: { sha: TRAILER_BASE } },
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(badStatus.reason, 'invalid-pr-compare-status');

  for (const mainCompare of [
    { status: 'ahead', ahead_by: 51 },
    { status: 'diverged', ahead_by: 1 },
  ]) {
    const stale = await verifyKwfReceipt(baseEnv, {
      fetchImpl: makeFetch({ mainCompare }),
      detectAffected: makeAffected(),
    });
    assert.equal(stale.reason, 'stale-trailer-base');
  }
});

test('fails closed on missing/mismatched changed_files, >=300 files, missing filenames, and truncated commits', async () => {
  const missingCount = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      pr: {
        user: { login: 'kilo-kwf-publisher[bot]' },
        head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
        base: { ref: 'main', sha: BASE_SHA },
      },
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(missingCount.reason, 'too-many-files');

  const mismatchCount = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      pr: {
        user: { login: 'kilo-kwf-publisher[bot]' },
        head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
        base: { ref: 'main', sha: BASE_SHA },
        changed_files: 5,
      },
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(mismatchCount.reason, 'too-many-files');

  const missingFilename = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ filesPages: [[{ status: 'modified' }]] }),
    detectAffected: makeAffected(),
  });
  assert.equal(missingFilename.reason, 'api-error');

  const truncatedCommits = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ commits: [makeCommit(FIRST_SHA)] }),
    detectAffected: makeAffected(),
  });
  assert.equal(truncatedCommits.reason, 'commit-list-head-mismatch');
});

test('fails closed on all filter-gated paths, missing filter definitions, cross-workspace readers, and full affected runs', async () => {
  for (const [filename, expectedReason] of [
    ['services/uts/wrangler.jsonc', 'filter-gated-path:wiring'],
    ['pnpm-lock.yaml', 'filter-gated-path:wiring'],
    ['apps/mobile/modules/kilo-ssh/rust/src/lib.rs', 'filter-gated-path:mobile_ssh_rust'],
    ['apps/mobile/modules/kilo-ssh/rust-toolchain.toml', 'filter-gated-path:mobile_ssh_rust'],
    [
      'apps/mobile/src/components/agents/markdown-mermaid.ts',
      'filter-gated-path:mobile_diagram_host',
    ],
    ['packages/sts-contracts/src/index.ts', 'filter-gated-path:sts_db_lease'],
    ['apps/extension/wxt.config.ts', 'filter-gated-path:test_scripts'],
    ['packages/harness-sdk/src/index.ts', 'filter-gated-path:harness_sdk'],
    ['apps/web/.env', 'filter-gated-path:ai_gateway'],
    ['services/cloud-agent-next/src/index.ts', 'filter-gated-path:cloud_agent_next'],
  ]) {
    const gated = await verifyKwfReceipt(baseEnv, {
      fetchImpl: makeFetch({ filesPages: [[{ filename }]] }),
      detectAffected: makeAffected(),
    });
    assert.equal(gated.reused, false, filename);
    assert.equal(gated.reason, expectedReason, filename);
  }

  const missingFilter = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch(),
    detectAffected: makeAffected(),
    filtersLoader: () => ({}),
  });
  assert.equal(missingFilter.reason, 'missing-filter-definition');

  // Cross-workspace consumer (e.g. services/sts reading apps/web/src/production-secret-names.ts) fails closed.
  const crossConsumer = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch(),
    detectAffected: makeAffected({ dirs: ['apps/web', 'services/sts'] }),
  });
  assert.equal(crossConsumer.reused, false);
  assert.equal(crossConsumer.reason, 'uncovered-affected-workspace:services/sts');

  const fullAffected = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch(),
    detectAffected: makeAffected({ full: true }),
  });
  assert.equal(fullAffected.reason, 'affected-full-or-invalid');
});

test('enforces static scopes for .jsx/.cjs/.cts/.jsonc and workspace markdown, rejects docs-only, and derives GHE GraphQL URL', async () => {
  // .jsx file still requires STATIC_SCOPES (typecheck/lint/format).
  const jsxMissingLint = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      filesPages: [[{ filename: 'apps/web/src/components/Legacy.jsx' }]],
      commits: [
        makeCommit(
          HEAD_SHA,
          `feat: jsx\n\n${trailer(WEB_SCOPES.filter(s => s !== 'package.json#lint'))}\n`
        ),
      ],
    }),
    detectAffected: makeAffected(),
  });
  assert.equal(jsxMissingLint.reason, 'missing-required-scope');

  // Docs-only fails closed (no-required-scopes).
  const docsOnly = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      filesPages: [[{ filename: 'docs/guide.md' }, { filename: 'README.md' }]],
    }),
    detectAffected: makeAffected({ dirs: [] }),
  });
  assert.equal(docsOnly.reason, 'no-required-scopes');

  // GHE /api/v3 derives /api/graphql cleanly.
  const urls = [];
  const inner = makeFetch();
  const ghe = await verifyKwfReceipt(
    { ...baseEnv, apiBase: 'https://ghe.example.test/api/v3' },
    {
      fetchImpl: async (url, init) => {
        urls.push(url);
        return inner(url, init);
      },
      detectAffected: makeAffected(),
    }
  );
  assert.equal(ghe.reused, true);
  assert.ok(urls.includes('https://ghe.example.test/api/graphql'));

  // API 500 & thrown fetch fail closed.
  const http500 = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ status: 500 }),
    detectAffected: makeAffected(),
  });
  assert.equal(http500.reason, 'api-error');
});
