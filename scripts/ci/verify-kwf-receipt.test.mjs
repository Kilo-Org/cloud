import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyKwfReceipt } from './verify-kwf-receipt.mjs';

const HEAD_SHA = 'a'.repeat(40);
const FIRST_SHA = 'd'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const TRAILER_BASE = 'c'.repeat(40);

const FULL_SCOPES = [
  'package.json#format:check',
  'package.json#typecheck',
  'package.json#lint',
  'package.json#web:dependency-cycle-check',
  'apps/web/package.json#test',
  'apps/web/package.json#build',
  'services/cloud-agent-next/package.json#test:all',
  'services/cloud-agent-next/package.json#check:duplication',
  'services/cloud-agent-next/package.json#build:wrapper',
  'services/webhook-agent-ingest/package.json#test',
];

const baseEnv = {
  eventName: 'pull_request',
  repository: 'Kilo-Org/cloud',
  token: 'test-token',
  prNumber: 1,
  prHeadSha: HEAD_SHA,
  apiBase: 'https://api.github.test',
};

function trailer(scopes = FULL_SCOPES, base = TRAILER_BASE) {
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

function makeFetch(overrides = {}) {
  const pr = overrides.pr ?? {
    user: { login: 'kilo-kwf-publisher[bot]' },
    head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
    base: { ref: 'main', sha: BASE_SHA },
  };
  const commits = overrides.commits ?? [
    makeCommit(FIRST_SHA),
    makeCommit(HEAD_SHA, `feat: change\n\n${trailer()}\n`),
  ];
  const prCompare = overrides.prCompare ?? {
    merge_base_commit: { sha: TRAILER_BASE },
    files: [
      { filename: 'apps/web/src/app/page.tsx' },
      { filename: 'services/cloud-agent-next/src/index.ts' },
    ],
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
    if (url.endsWith('/pulls/1/commits?per_page=100')) return jsonResponse(commits);
    if (url.endsWith('/pulls/1')) return jsonResponse(pr);
    if (url.endsWith(`/compare/${BASE_SHA}...${HEAD_SHA}`)) return jsonResponse(prCompare);
    if (url.endsWith(`/compare/${TRAILER_BASE}...main`)) return jsonResponse(mainCompare);
    return jsonResponse({}, 404);
  };
}

test('reuses a verified KWF receipt covering web, cloud-agent-next, and statics', async () => {
  const result = await verifyKwfReceipt(baseEnv, { fetchImpl: makeFetch() });
  assert.equal(result.reused, true);
  assert.equal(result.reason, 'verified-kwf-receipt');
  assert.equal(result.baseSha, TRAILER_BASE);
  assert.deepEqual(result.scopes, FULL_SCOPES);
});

test('fails closed on merge_group and push events', async () => {
  for (const eventName of ['merge_group', 'push']) {
    const result = await verifyKwfReceipt({ ...baseEnv, eventName }, { fetchImpl: makeFetch() });
    assert.equal(result.reused, false);
    assert.equal(result.reason, 'not-pull-request');
  }
});

test('fails closed on fork head repo and non-bot PR author', async () => {
  const fork = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      pr: {
        user: { login: 'kilo-kwf-publisher[bot]' },
        head: { sha: HEAD_SHA, repo: { full_name: 'fork-owner/cloud' } },
        base: { ref: 'main', sha: BASE_SHA },
      },
    }),
  });
  assert.equal(fork.reused, false);
  assert.equal(fork.reason, 'pr-mismatch');

  const human = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      pr: {
        user: { login: 'iscekic' },
        head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
        base: { ref: 'main', sha: BASE_SHA },
      },
    }),
  });
  assert.equal(human.reused, false);
  assert.equal(human.reason, 'pr-mismatch');
});

test('fails closed on an unsigned commit', async () => {
  const result = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      commits: [
        makeCommit(FIRST_SHA, 'feat: change', {
          commit: { verification: { verified: false, reason: 'unsigned' } },
        }),
        makeCommit(HEAD_SHA, `feat: change\n\n${trailer()}\n`),
      ],
    }),
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'unsigned-or-foreign-commit');
});

test('fails closed on a wrong GraphQL signer', async () => {
  const result = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      graphqlSigners: [{ login: 'iscekic' }, { login: 'someone-else' }],
    }),
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'graphql-signer-mismatch');
});

test('fails closed on missing or duplicate trailers', async () => {
  const missing = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      commits: [makeCommit(FIRST_SHA), makeCommit(HEAD_SHA, 'feat: change\n')],
    }),
  });
  assert.equal(missing.reused, false);
  assert.equal(missing.reason, 'invalid-trailer');

  const duplicate = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      commits: [
        makeCommit(FIRST_SHA),
        makeCommit(HEAD_SHA, `feat: change\n\n${trailer()}\n${trailer()}\n`),
      ],
    }),
  });
  assert.equal(duplicate.reused, false);
  assert.equal(duplicate.reason, 'invalid-trailer');
});

test('fails closed when the merge base differs from the trailer base', async () => {
  const result = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      prCompare: {
        merge_base_commit: { sha: 'e'.repeat(40) },
        files: [{ filename: 'apps/web/src/app/page.tsx' }],
      },
    }),
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'trailer-base-mismatch');
});

test('fails closed when main moved more than 50 commits past the trailer base', async () => {
  const result = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ mainCompare: { status: 'ahead', ahead_by: 51 } }),
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'stale-trailer-base');
});

test('fails closed on uncovered changed paths and filter-gated subpaths (wiring, rust, mermaid, sts-lease, sdk)', async () => {
  for (const filename of [
    'services/unmapped-svc/src/index.ts',
    'services/cloud-agent-next/deploy/aws/template.json',
  ]) {
    const result = await verifyKwfReceipt(baseEnv, {
      fetchImpl: makeFetch({
        prCompare: {
          merge_base_commit: { sha: TRAILER_BASE },
          files: [{ filename: 'apps/web/src/app/page.tsx' }, { filename }],
        },
      }),
    });
    assert.equal(result.reused, false, filename);
    assert.equal(result.reason, 'uncovered-changed-path', filename);
  }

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
  ]) {
    const gated = await verifyKwfReceipt(baseEnv, {
      fetchImpl: makeFetch({
        prCompare: {
          merge_base_commit: { sha: TRAILER_BASE },
          files: [{ filename }],
        },
      }),
    });
    assert.equal(gated.reused, false, filename);
    assert.equal(gated.reason, expectedReason, filename);
  }
});

test('fails closed on source-tree markdown, missing build/UTS scopes, and boundary caps', async () => {
  // Markdown inside apps/web is NOT docs-only and requires apps/web scopes.
  const webMd = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      commits: [
        makeCommit(
          HEAD_SHA,
          `feat: x\n\n${trailer(['apps/mobile/package.json#test', 'package.json#format:check', 'package.json#typecheck', 'package.json#lint'])}\n`
        ),
      ],
      prCompare: {
        merge_base_commit: { sha: TRAILER_BASE },
        files: [
          { filename: 'apps/mobile/src/components/Button.tsx' },
          { filename: 'apps/web/src/components/template.md' },
        ],
      },
    }),
  });
  assert.equal(webMd.reused, false);
  assert.equal(webMd.reason, 'missing-required-scope');

  // services/uts requires both test:postgres and test.
  const utsOnlyPg = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      commits: [
        makeCommit(
          HEAD_SHA,
          `feat: x\n\n${trailer(['services/uts/package.json#test:postgres', 'package.json#format:check', 'package.json#typecheck', 'package.json#lint'])}\n`
        ),
      ],
      prCompare: {
        merge_base_commit: { sha: TRAILER_BASE },
        files: [{ filename: 'services/uts/src/worker.ts' }],
      },
    }),
  });
  assert.equal(utsOnlyPg.reused, false);
  assert.equal(utsOnlyPg.reason, 'missing-required-scope');

  // Docs-only diff returns no-required-scopes; >=300 files returns too-many-files; diverged main fails.
  const docsOnly = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      prCompare: {
        merge_base_commit: { sha: TRAILER_BASE },
        files: [{ filename: 'docs/guide.md' }, { filename: 'README.md' }],
      },
    }),
  });
  assert.equal(docsOnly.reused, false);
  assert.equal(docsOnly.reason, 'no-required-scopes');

  const tooMany = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      prCompare: {
        merge_base_commit: { sha: TRAILER_BASE },
        files: Array.from({ length: 300 }, (_, i) => ({ filename: `apps/web/src/f${i}.ts` })),
      },
    }),
  });
  assert.equal(tooMany.reused, false);
  assert.equal(tooMany.reason, 'too-many-files');

  const diverged = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ mainCompare: { status: 'diverged', ahead_by: 1 } }),
  });
  assert.equal(diverged.reused, false);
  assert.equal(diverged.reason, 'stale-trailer-base');

  // Rename previous_filename checked for uncovered paths, and paginated compare fails closed.
  const renamed = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      prCompare: {
        merge_base_commit: { sha: TRAILER_BASE },
        files: [
          {
            filename: 'apps/web/src/a.ts',
            previous_filename: 'services/unmapped-svc/src/a.ts',
          },
        ],
      },
    }),
  });
  assert.equal(renamed.reused, false);
  assert.equal(renamed.reason, 'uncovered-changed-path');

  const paginated = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      pr: {
        user: { login: 'kilo-kwf-publisher[bot]' },
        head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
        base: { ref: 'main', sha: BASE_SHA },
        changed_files: 120,
      },
    }),
  });
  assert.equal(paginated.reused, false);
  assert.equal(paginated.reason, 'too-many-files');

  // Truncated 100-commit page whose last commit != head fails closed.
  const truncated = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ commits: [makeCommit(FIRST_SHA)] }),
  });
  assert.equal(truncated.reused, false);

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
    }
  );
  assert.equal(ghe.reused, true);
  assert.ok(urls.includes('https://ghe.example.test/api/graphql'));
});

test('fails closed when a required scope is missing from the trailer', async () => {
  const result = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({
      commits: [
        makeCommit(FIRST_SHA),
        makeCommit(
          HEAD_SHA,
          `feat: change\n\n${trailer(FULL_SCOPES.filter(scope => scope !== 'apps/web/package.json#test'))}\n`
        ),
      ],
    }),
  });
  assert.equal(result.reused, false);
  assert.equal(result.reason, 'missing-required-scope');
});

test('fails closed on API 500 responses and thrown fetch errors', async () => {
  const http500 = await verifyKwfReceipt(baseEnv, {
    fetchImpl: makeFetch({ status: 500 }),
  });
  assert.equal(http500.reused, false);
  assert.equal(http500.reason, 'api-error');

  const thrown = await verifyKwfReceipt(baseEnv, {
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(thrown.reused, false);
  assert.equal(thrown.reason, 'api-error');
});
