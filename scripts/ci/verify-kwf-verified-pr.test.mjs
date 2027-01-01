import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  const compare = overrides.compare ?? {
    status: 'ahead',
    ahead_by: 1,
    files: overrides.files ?? [{ filename: 'apps/web/src/components/foo.tsx' }],
  };
  return async (url, init) => {
    overrides.urls?.push({ url, init });
    if (overrides.status) return jsonResponse({}, overrides.status);
    if (overrides.throwError) throw new Error('network down');
    if (url.endsWith('/graphql')) {
      if (overrides.graphqlErrors) return jsonResponse({ errors: [{ message: 'boom' }] });
      return jsonResponse({ data: { repository: { object: { signature } } } });
    }
    if (url.endsWith(`/repos/Kilo-Org/cloud/commits/${HEAD_SHA}`)) return jsonResponse(commit);
    if (url.endsWith(`/repos/Kilo-Org/cloud/compare/${BASE_SHA}...${HEAD_SHA}`)) {
      if (overrides.compareThrow) throw new Error('compare down');
      if (overrides.compareStatus) return jsonResponse({}, overrides.compareStatus);
      return jsonResponse(compare);
    }
    return jsonResponse({}, 404);
  };
}

test('keeps a zero-repository static-import trust boundary', () => {
  for (const script of ['verify-kwf-receipt.mjs', 'verify-kwf-verified-pr.mjs']) {
    const source = readFileSync(new URL(`./${script}`, import.meta.url), 'utf8');
    const staticSpecifiers = [
      ...source.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g),
      ...source.matchAll(/(?:^|\n)\s*export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g),
    ].map(match => match[1]);
    for (const specifier of staticSpecifiers) {
      assert.ok(
        specifier.startsWith('node:') || specifier === './sensitive-paths.mjs',
        `${script}: unexpected static import ${specifier}`
      );
    }
    assert.match(source, /await import\(['"]\.\/match-path-filters\.mjs['"]\)/);
  }
  const leaf = readFileSync(new URL('./sensitive-paths.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(
    leaf,
    /(?:^|\n)\s*import\b|\bimport\s*\(|\brequire\s*\(|\bexport\s+[^'"]*?\s+from\b/
  );
});

test('does not flag design-token helper paths but still fails closed on auth design tokens', async () => {
  const commit = makeCommit(`feat: change\n\n${trailer()}\n`);
  for (const filename of [
    'apps/extension/tests/e2e/design-tokens.test.ts',
    'apps/extension/entrypoints/sidepanel/design-token-drift.test.ts',
  ]) {
    const result = await verifyKwfVerifiedPr(baseEnv, {
      fetchImpl: makeFetch(commit, { files: [{ filename }] }),
    });
    assert.equal(result.verified, true, filename);
  }
  const authDesignTokens = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(commit, {
      files: [{ filename: 'apps/web/src/lib/auth/design-tokens.ts' }],
    }),
  });
  assert.deepEqual(authDesignTokens, { verified: false, scopes: [], reason: 'sensitive-path' });
});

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
  assert.equal(urls.length, 3);
  assert.equal(urls[0].url, `https://api.github.test/repos/Kilo-Org/cloud/commits/${HEAD_SHA}`);
  assert.equal(urls[0].init.headers.Authorization, 'Bearer test-token');
  assert.equal(urls[1].url, 'https://api.github.test/graphql');
  assert.equal(urls[1].init.method, 'POST');
  assert.equal(
    urls[2].url,
    `https://api.github.test/repos/Kilo-Org/cloud/compare/${BASE_SHA}...${HEAD_SHA}`
  );
});

test('fails closed on sensitive paths in PR files even with a valid signed trailer', async () => {
  const files = [
    ['apps/web/src/lib/auth/index.ts'],
    ['apps/web/src/routers/billing/router.ts'],
    ['apps/web/src/lib/payments/stripe.ts'],
    ['packages/db/src/migrations/001.sql'],
    ['services/sts/src/foo.ts'],
    ['services/uts/src/foo.ts'],
    ['.github/workflows/ci.yml'],
    ['config/env/github.yaml'],
    ['apps/web/src/lib/workos.ts'],
    ['apps/web/src/lib/organizations/workos-authority.ts'],
    ['apps/web/src/app/admin/components/OrganizationAdmin/OrganizationWorkOSCard.tsx'],
    ['apps/web/src/components/profile/PasskeysCard.tsx'],
    ['apps/mobile/src/components/passkeys-screen.tsx'],
    ['apps/web/src/lib/OAuth2Client.ts'],
    ['apps/web/src/lib/WebAuthnHelper.ts'],
    ['apps/web/src/components/organizations/SSOSignupCard.tsx'],
    ['apps/web/src/components/profile/ResetAPITokenDialog.tsx'],
    ['apps/web/src/middleware/withAuthenticatedAdminApiRoutes.ts'],
    ['apps/web/src/routers/step-up-router.ts'],
    ['apps/web/src/hooks/usePasskeySignIn.ts'],
    ['apps/web/src/lib/service-fees/refunds.ts'],
    ['apps/mobile/src/components/login-screen.tsx'],
    ['services/scim-sync/src/index.ts'],
    ['packages/web-shared/src/lib/uts-bff/web-authority-hold.ts'],
    ['packages/web-shared/src/lib/admin/step-up-guard.ts'],
    ['packages/db/src/schema-types.ts'],
    ['packages/scim-contracts/src/index.ts'],
    ['packages/encryption/src/index.ts'],
    ['apps/web/src/lib/webauthn.ts'],
    ['apps/web/src/lib/invoices.ts'],
    ['apps/web/src/lib/checkout.ts'],
    ['apps/web/src/lib/migrate.ts'],
    ['apps/web/src/lib/kms.ts'],
    ['apps/web/src/lib/encryption.ts'],
    ['apps/web/src/routers/admin/uts-signing-keys-router.ts'],
    ['apps/web/src/lib/integrations/platforms/github/signing-key.ts'],
    ['apps/web/src/lib/user/deletion-queue/deletion-crypto.ts'],
    ['apps/web/src/lib/api-key.ts'],
    ['apps/web/src/lib/jwt.ts'],
    ['apps/web/src/lib/password.ts'],
    ['apps/web/src/lib/signup.ts'],
    ['apps/web/src/lib/stepUp.ts'],
    ['apps/web/src/lib/sign-in.ts'],
    ['apps/web/src/lib/auth/design-tokens.ts'],
    ['apps/web/.env'],
    ['.env.local.example'],
    ['apps/mobile/.env'],
    ['apps/web/vercel.json'],
    ['services/auto-routing/wrangler.jsonc'],
    ['services/o11y/.dev.vars.example'],
    ['services/kilo-mcp/src/db/sqlite-schema.ts'],
    ['services/kiloclaw/src/db/sqlite-schema.ts'],
    ['scripts/foo.mjs'],
    ['.npmrc'],
    ['apps/ai-gateway/src/app.ts'],
    ['apps/web/jest.config.ts'],
    ['packages/worker-utils/src/index.ts'],
    ['apps/web/src/components/safe.tsx', 'apps/web/src/lib/auth/index.ts'],
    ['services/kilo-mcp/src/otp/totp.ts'],
    ['apps/web/src/lib/user/deletion-queue/substack-totp.ts'],
    ['apps/mobile/src/lib/byok/private-key.ts'],
    ['services/o11y/src/admin-middleware.ts'],
    ['services/kiloclaw/src/gateway/env.ts'],
    ['services/kilo-mcp/src/uts/bearer.ts'],
    ['apps/mobile/src/lib/persist/encrypted-kv.ts'],
    ['packages/web-shared/src/lib/admin/privileged-access.ts'],
    ['packages/web-shared/src/lib/admin/privileged-inventory.ts'],
    ['apps/web/src/routers/privileged-inventory.ts'],
    ['apps/web/src/lib/security-agent/github/permissions.ts'],
    ['apps/web/src/app/admin/support-access/AdminViewOrganizationButton.tsx'],
    ['services/uts-feed/src/index.ts'],
    ['services/kilo-chat/src/db/conversation-schema.ts'],
    ['services/kilo-chat/src/db/membership-schema.ts'],
    ['services/kilo-chat/src/db/sandbox-status-schema.ts'],
    ['services/auto-routing-benchmark/src/db-schema.ts'],
  ];
  for (const [filename, previousFilename] of files) {
    const result = await verifyKwfVerifiedPr(baseEnv, {
      fetchImpl: makeFetch(makeCommit(`feat: change\n\n${trailer()}\n`), {
        files: [
          {
            filename,
            ...(previousFilename ? { previous_filename: previousFilename } : {}),
          },
        ],
      }),
    });
    assert.deepEqual(result, { verified: false, scopes: [], reason: 'sensitive-path' }, filename);
  }
});

test('fails closed on shared fail-closed filter paths', async () => {
  const commit = makeCommit(`feat: change\n\n${trailer()}\n`);
  const cases = [
    ['packages/db/src/database-url.ts', 'sts_db_lease'],
    ['packages/app-shared/src/remote-mcp-url.ts', 'test_scripts_db'],
    ['services/cloud-agent-next/src/index.ts', 'cloud_agent_next'],
    ['apps/web/src/scripts/cleanup-stale-membership-removals.ts', 'sts_db_lease'],
    ['apps/mobile/src/app/force-update.tsx', 'test_scripts'],
    ['config/ci-quarantine.json', 'wiring'],
    ['.gitignore', 'wiring'],
    ['.nvmrc', 'wiring'],
    ['apps/mobile/eas.json', 'wiring'],
    ['tools/oxlint/foo.ts', 'test_scripts'],
    ['dev/foo.ts', 'test_scripts'],
  ];
  for (const [filename, filterName] of cases) {
    const result = await verifyKwfVerifiedPr(baseEnv, {
      fetchImpl: makeFetch(commit, { files: [{ filename }] }),
    });
    assert.deepEqual(
      result,
      { verified: false, scopes: [], reason: `filter-gated-path:${filterName}` },
      filename
    );
  }
});

test('fails closed on compare API errors, malformed file entries, and the 300-file cap', async () => {
  const commit = makeCommit(`feat: change\n\n${trailer()}\n`);
  const cases = [
    [{ compareStatus: 500 }, 'api-error'],
    [{ compareThrow: true }, 'api-error'],
    [{ compare: { status: 'identical', ahead_by: 0, files: [] } }, 'invalid-pr-compare-status'],
    [{ compare: { status: 'ahead', ahead_by: 1 } }, 'api-error'],
    [{ compare: { status: 'ahead', ahead_by: 1, files: [{ filename: '' }] } }, 'api-error'],
    [
      {
        compare: {
          status: 'ahead',
          ahead_by: 1,
          files: [{ filename: 'apps/web/src/a.ts', previous_filename: '' }],
        },
      },
      'api-error',
    ],
    [
      {
        compare: {
          status: 'ahead',
          ahead_by: 1,
          files: Array.from({ length: 300 }, (_, index) => ({
            filename: `apps/web/src/f${index}.ts`,
          })),
        },
      },
      'too-many-files',
    ],
  ];
  for (const [overrides, reason] of cases) {
    const result = await verifyKwfVerifiedPr(baseEnv, {
      fetchImpl: makeFetch(commit, overrides),
    });
    assert.deepEqual(
      result,
      { verified: false, scopes: [], reason },
      JSON.stringify(overrides).slice(0, 80)
    );
  }

  // A non-sensitive file list still verifies.
  const ok = await verifyKwfVerifiedPr(baseEnv, {
    fetchImpl: makeFetch(commit, {
      files: [
        { filename: 'apps/web/src/components/foo.tsx' },
        { filename: 'apps/web/src/components/author.tsx' },
        { filename: 'apps/web/src/lib/images-schema.ts' },
      ],
    }),
  });
  assert.equal(ok.verified, true);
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
