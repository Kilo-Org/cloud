import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { selectAffected, workspaceDirs } from '../affected-workspaces.mjs';
import { verifyKwfReceipt } from './verify-kwf-receipt.mjs';

const HEAD_SHA = 'a'.repeat(40);
const FIRST_SHA = 'd'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const TRAILER_BASE = 'c'.repeat(40);

const STATIC_SCOPES = ['package.json#format:check', 'package.json#typecheck', 'package.json#lint'];
const WEB_SCOPES = [...STATIC_SCOPES, 'apps/web/package.json#test'];
// Includes the retired build/dependency-cycle scopes so a pre-fix verifier would
// accept these receipts; sensitive-path tests then fail only on the new guard.
const BASE_WEB_SCOPES = [
  ...WEB_SCOPES,
  'apps/web/package.json#build',
  'package.json#web:dependency-cycle-check',
];
const UTS_SCOPES = [
  ...STATIC_SCOPES,
  'services/uts/package.json#test:postgres',
  'services/uts/package.json#test',
  'services/uts/package.json#test:migration-gate',
  'services/uts/package.json#test:issuance-receipts',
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

function makeDeps(overrides = {}) {
  const affected = {
    base: BASE_SHA,
    base_valid: true,
    full: false,
    full_checks: [],
    dirs: ['apps/web'],
    test_only_dirs: [],
    ...(overrides.affected ?? {}),
  };
  return {
    fetchImpl: overrides.fetchImpl ?? makeFetch(overrides.fetchOverrides),
    localPrBase: overrides.localPrBase ?? (() => BASE_SHA),
    detectAffected: overrides.detectAffected ?? (() => affected),
    ...(overrides.filtersLoader ? { filtersLoader: overrides.filtersLoader } : {}),
  };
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
    status: 'diverged',
    ahead_by: 2,
    behind_by: 3,
    merge_base_commit: { sha: TRAILER_BASE },
  };
  const mainCompare = overrides.mainCompare ?? { status: 'ahead', ahead_by: 3 };
  const graphqlSigners = overrides.graphqlSigners;

  return async url => {
    if (overrides.status) return jsonResponse({}, overrides.status);
    if (url.endsWith('/graphql')) {
      if (overrides.graphqlErrors) return jsonResponse({ errors: [{ message: 'boom' }] });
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

test('reuses a verified KWF receipt for web (including diverged main) and self-contained workspaces', async () => {
  const seenBases = [];
  const webRes = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: base => {
        seenBases.push(base);
        return {
          base,
          base_valid: true,
          full: false,
          full_checks: [],
          dirs: ['apps/web'],
          test_only_dirs: [],
        };
      },
    })
  );
  assert.equal(webRes.reused, true);
  assert.equal(webRes.reason, 'verified-kwf-receipt');
  assert.deepEqual(seenBases, [BASE_SHA]);

  for (const [dir, file, scopes] of [
    [
      'apps/extension',
      'apps/extension/src/bg.ts',
      [...STATIC_SCOPES, 'apps/extension/package.json#test'],
    ],
    ['apps/mobile', 'apps/mobile/src/App.tsx', [...STATIC_SCOPES, 'apps/mobile/package.json#test']],
    ...[
      'services/kilo-mcp',
      'services/o11y',
      'services/audit-relay',
      'services/notifications',
      'services/kiloclaw',
      'services/event-service',
      'services/gmail-push',
      'services/code-review-infra',
      'services/latency-ingest',
    ].map(dir => [
      dir,
      `${dir}/src/index.ts`,
      dir === 'services/kilo-mcp'
        ? [
            ...STATIC_SCOPES,
            'services/kilo-mcp/package.json#test',
            'services/kilo-mcp/package.json#conformance',
          ]
        : [...STATIC_SCOPES, `${dir}/package.json#test`],
    ]),
  ]) {
    const out = await verifyKwfReceipt(
      baseEnv,
      makeDeps({
        affected: { dirs: [dir] },
        fetchOverrides: {
          filesPages: [[{ filename: file }]],
          commits: [makeCommit(HEAD_SHA, `feat: ${dir}\n\n${trailer(scopes)}\n`)],
        },
      })
    );
    assert.equal(out.reused, true, dir);
  }

  const missingKiloMcpConformance = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: { dirs: ['services/kilo-mcp'], test_only_dirs: [] },
      fetchOverrides: {
        filesPages: [[{ filename: 'services/kilo-mcp/src/index.ts' }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `feat: mcp\n\n${trailer([...STATIC_SCOPES, 'services/kilo-mcp/package.json#test'])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(missingKiloMcpConformance.reason, 'missing-required-scope');

  // Cross-workspace reader selections stay covered by explicit scopes.
  const readerSelections = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: {
        dirs: [
          'apps/storybook',
          'apps/web',
          'packages/trpc',
          'packages/web-shared',
          'services/auto-routing',
          'services/uts',
        ],
        test_only_dirs: [],
      },
      fetchOverrides: {
        filesPages: [[{ filename: 'apps/web/src/components/foo.tsx' }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `feat: web\n\n${trailer([
              ...WEB_SCOPES,
              'services/auto-routing/package.json#test',
              ...UTS_SCOPES,
            ])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(readerSelections.reused, true);

  // Realistic affected-workspaces.mjs outputs:
  // - apps/web with packages/db in test_only_dirs + apps/storybook + packages/trpc succeeds when all scopes are attested.
  // - indirect services/cloud-agent-next in affected.dirs fails closed (ci.yml runs cloud-agent-next `other` + webhook-execution-callbacks).
  // - packages/db in affected.dirs fails closed (only allowed in test_only_dirs).
  const webWithDbTestOnly = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: {
        dirs: [
          'apps/extension',
          'apps/mobile',
          'apps/storybook',
          'apps/web',
          'packages/trpc',
          'services/uts',
        ],
        test_only_dirs: ['packages/db'],
      },
      fetchOverrides: {
        filesPages: [[{ filename: 'apps/web/src/app/page.tsx' }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `feat: web\n\n${trailer([
              ...WEB_SCOPES,
              'apps/extension/package.json#test',
              'apps/mobile/package.json#test',
              'packages/db/package.json#test',
              ...UTS_SCOPES,
            ])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(webWithDbTestOnly.reused, true);

  const webWithIndirectCloudAgent = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: {
        dirs: ['apps/web', 'services/cloud-agent-next'],
        test_only_dirs: ['packages/db'],
      },
      fetchOverrides: {
        filesPages: [[{ filename: 'apps/web/src/app/page.tsx' }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `feat: web\n\n${trailer([
              ...WEB_SCOPES,
              'packages/db/package.json#test',
              'services/cloud-agent-next/package.json#test:all',
            ])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(
    webWithIndirectCloudAgent.reason,
    'uncovered-affected-workspace:services/cloud-agent-next'
  );

  const directDbInDirs = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: { dirs: ['apps/web', 'packages/db'], test_only_dirs: [] },
      fetchOverrides: {
        filesPages: [[{ filename: 'apps/web/src/app/page.tsx' }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `feat: web\n\n${trailer([...WEB_SCOPES, 'packages/db/package.json#test'])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(directDbInDirs.reason, 'uncovered-affected-workspace:packages/db');

  const realisticMobile = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: {
        dirs: ['apps/mobile'],
        test_only_dirs: ['services/latency-ingest'],
      },
      fetchOverrides: {
        filesPages: [[{ filename: 'apps/mobile/src/App.tsx' }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `feat: mobile\n\n${trailer([
              ...STATIC_SCOPES,
              'apps/mobile/package.json#test',
              'services/latency-ingest/package.json#test',
            ])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(realisticMobile.reused, true);
});

test('reuses real-shape KWF web and mobile PRs with workspace test plus static scopes', async () => {
  const webScopes = [
    'apps/web/package.json#test',
    'package.json#format:check',
    'package.json#lint',
    'package.json#typecheck',
  ];
  const web = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: { dirs: ['apps/web'], test_only_dirs: [] },
      fetchOverrides: {
        filesPages: [
          [
            { filename: 'apps/web/src/components/chat/message-list.tsx' },
            { filename: 'apps/web/src/components/chat/message-list.test.tsx' },
          ],
        ],
        commits: [makeCommit(HEAD_SHA, `fix(web): render rows\n\n${trailer(webScopes)}\n`)],
      },
    })
  );
  assert.equal(web.reused, true);
  assert.equal(web.reason, 'verified-kwf-receipt');
  for (const scope of webScopes) assert.ok(web.scopes.includes(scope), scope);

  const mobileScopes = [
    'apps/mobile/package.json#test',
    'package.json#format:check',
    'package.json#lint',
    'package.json#typecheck',
  ];
  const mobile = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: { dirs: ['apps/mobile'], test_only_dirs: [] },
      fetchOverrides: {
        filesPages: [[{ filename: 'apps/mobile/src/components/chat/message-list.tsx' }]],
        commits: [makeCommit(HEAD_SHA, `fix(mobile): render rows\n\n${trailer(mobileScopes)}\n`)],
      },
    })
  );
  assert.equal(mobile.reused, true);
  assert.equal(mobile.reason, 'verified-kwf-receipt');
  for (const scope of mobileScopes) assert.ok(mobile.scopes.includes(scope), scope);

  // Lookalike names are not sensitive tokens and still reuse.
  for (const filename of [
    'apps/web/src/components/author.tsx',
    'apps/web/src/components/pass-through.tsx',
    'apps/web/src/lib/images-schema.ts',
  ]) {
    const out = await verifyKwfReceipt(
      baseEnv,
      makeDeps({
        affected: { dirs: ['apps/web'], test_only_dirs: [] },
        fetchOverrides: {
          filesPages: [[{ filename }]],
          commits: [makeCommit(HEAD_SHA, `fix: ${filename}\n\n${trailer(WEB_SCOPES)}\n`)],
        },
      })
    );
    assert.equal(out.reused, true, filename);
  }
});

test('reuses real apps/web receipts only when the cloud-agent-next test-only scan is unaffected', async () => {
  const items = workspaceDirs().map(dir => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), dir, 'package.json'), 'utf8'));
    return { dir, name: manifest.name, manifest };
  });
  const computeAffected = changedFiles => ({
    base: BASE_SHA,
    base_valid: true,
    ...selectAffected({
      items,
      changedFiles,
      dependencyDirs: [],
      references: [],
      targetClosures: {},
    }),
  });

  const nonImporting = 'apps/web/src/components/cloud-agent-next/AgentBoardDrawer.tsx';
  const affectedA = computeAffected([nonImporting]);
  assert.deepEqual(affectedA.test_only_dirs, ['services/cloud-agent-next']);
  assert.deepEqual(affectedA.test_only_files, [
    'services/cloud-agent-next/src/shared/environment-build-status.test.ts',
  ]);
  const benignPatch = '@@ -1 +1 @@\n+export const ok = 1;\n';
  const outA = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => affectedA,
      fetchOverrides: {
        filesPages: [[{ filename: nonImporting, status: 'modified', patch: benignPatch }]],
        commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outA.reused, true);
  assert.equal(outA.reason, 'verified-kwf-receipt');

  // Map-shaped test_only_files also narrows only for the exact single test file.
  const outMapShape = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => ({
        ...affectedA,
        test_only_files: {
          'services/cloud-agent-next': [
            'services/cloud-agent-next/src/shared/environment-build-status.test.ts',
          ],
        },
      }),
      fetchOverrides: {
        filesPages: [[{ filename: nonImporting, status: 'modified', patch: benignPatch }]],
        commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outMapShape.reused, true);

  // Flat test_only_files merged across workspaces still narrows cloud-agent-next
  // while the other test-only workspace remains independently required.
  const mixedAffected = {
    ...affectedA,
    test_only_dirs: ['services/cloud-agent-next', 'services/latency-ingest'],
    test_only_files: [
      'services/latency-ingest/src/index.test.ts',
      'services/cloud-agent-next/src/shared/environment-build-status.test.ts',
    ],
  };
  const outMixed = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => mixedAffected,
      fetchOverrides: {
        filesPages: [[{ filename: nonImporting, status: 'modified', patch: benignPatch }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `fix(web): component\n\n${trailer([
              ...WEB_SCOPES,
              'services/latency-ingest/package.json#test',
            ])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(outMixed.reused, true);
  const outMixedMissingOther = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => mixedAffected,
      fetchOverrides: {
        filesPages: [[{ filename: nonImporting, status: 'modified', patch: benignPatch }]],
        commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outMixedMissingOther.reason, 'missing-required-scope');

  const outMissingPatch = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => affectedA,
      fetchOverrides: {
        filesPages: [[{ filename: nonImporting, status: 'modified', patch: undefined }]],
        commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outMissingPatch.reused, false);
  assert.equal(outMissingPatch.reason, 'missing-required-scope');

  const outTraversal = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => affectedA,
      fetchOverrides: {
        filesPages: [
          [
            {
              filename: 'apps/web/src/../../../etc/passwd',
              status: 'modified',
              patch: benignPatch,
            },
          ],
        ],
        commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outTraversal.reused, false);
  assert.equal(outTraversal.reason, 'missing-required-scope');

  for (const status of ['unexpected', null]) {
    const outBadStatus = await verifyKwfReceipt(
      baseEnv,
      makeDeps({
        detectAffected: () => affectedA,
        fetchOverrides: {
          filesPages: [[{ filename: nonImporting, status, patch: benignPatch }]],
          commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
        },
      })
    );
    assert.equal(outBadStatus.reused, false, String(status));
    assert.equal(outBadStatus.reason, 'missing-required-scope', String(status));
  }

  const outRemoved = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => affectedA,
      fetchOverrides: {
        filesPages: [[{ filename: nonImporting, status: 'removed' }]],
        commits: [makeCommit(HEAD_SHA, `fix(web): remove component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outRemoved.reused, false);
  assert.equal(outRemoved.reason, 'missing-required-scope');

  const outRemovingImportPatch = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => affectedA,
      fetchOverrides: {
        filesPages: [
          [
            {
              filename: nonImporting,
              status: 'modified',
              patch: "@@ -1 +0,0 @@\n-import type { X } from '@cloud-agent-shared';\n",
            },
          ],
        ],
        commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outRemovingImportPatch.reused, false);
  assert.equal(outRemovingImportPatch.reason, 'missing-required-scope');

  const importing = 'apps/web/src/components/cloud-agent-next/environment-build-display.ts';
  const affectedB = computeAffected([importing]);
  assert.deepEqual(affectedB.test_only_dirs, ['services/cloud-agent-next']);
  const outB = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => affectedB,
      fetchOverrides: {
        filesPages: [[{ filename: importing, status: 'modified', patch: benignPatch }]],
        commits: [makeCommit(HEAD_SHA, `fix(web): component\n\n${trailer(WEB_SCOPES)}\n`)],
      },
    })
  );
  assert.equal(outB.reused, false);
  assert.equal(outB.reason, 'missing-required-scope');

  const outAttested = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      detectAffected: () => affectedB,
      fetchOverrides: {
        filesPages: [[{ filename: importing, status: 'modified', patch: benignPatch }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `fix(web): component\n\n${trailer([
              ...WEB_SCOPES,
              'services/cloud-agent-next/package.json#test',
            ])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(outAttested.reused, true);
});

test('does not flag design-token helper paths but still fails closed on auth design tokens', async () => {
  for (const filename of [
    'apps/extension/tests/e2e/design-tokens.test.ts',
    'apps/extension/entrypoints/sidepanel/design-token-drift.test.ts',
  ]) {
    const out = await verifyKwfReceipt(
      baseEnv,
      makeDeps({
        affected: { dirs: ['apps/extension'], test_only_dirs: [] },
        fetchOverrides: {
          filesPages: [[{ filename }]],
          commits: [
            makeCommit(
              HEAD_SHA,
              `test: design tokens\n\n${trailer([
                ...STATIC_SCOPES,
                'apps/extension/package.json#test',
              ])}\n`
            ),
          ],
        },
      })
    );
    assert.equal(out.reused, true, filename);
  }
});

test('fails closed on sensitive paths even with a valid GPG-signed receipt and full scopes', async () => {
  const fullScopes = [...BASE_WEB_SCOPES, ...UTS_SCOPES];
  for (const [filename, expectedReason] of [
    ['apps/web/src/lib/auth/index.ts', 'sensitive-path'],
    ['apps/web/src/routers/billing/router.ts', 'sensitive-path'],
    ['apps/web/src/lib/payments/stripe.ts', 'sensitive-path'],
    ['apps/web/src/lib/session-store.ts', 'sensitive-path'],
    ['apps/web/src/lib/tokens.ts', 'sensitive-path'],
    ['apps/web/src/lib/credentials.ts', 'sensitive-path'],
    ['apps/web/src/lib/policy.ts', 'sensitive-path'],
    ['apps/web/src/lib/kilo-pass/state.ts', 'sensitive-path'],
    ['apps/web/src/lib/top-up/checkout.ts', 'sensitive-path'],
    ['apps/web/src/lib/workos.ts', 'sensitive-path'],
    ['apps/web/src/lib/organizations/workos-authority.ts', 'sensitive-path'],
    [
      'apps/web/src/app/admin/components/OrganizationAdmin/OrganizationWorkOSCard.tsx',
      'sensitive-path',
    ],
    ['apps/web/src/components/profile/PasskeysCard.tsx', 'sensitive-path'],
    ['apps/mobile/src/components/passkeys-screen.tsx', 'sensitive-path'],
    ['apps/web/src/lib/OAuth2Client.ts', 'sensitive-path'],
    ['apps/web/src/lib/WebAuthnHelper.ts', 'sensitive-path'],
    ['apps/web/src/components/organizations/SSOSignupCard.tsx', 'sensitive-path'],
    ['apps/web/src/components/profile/ResetAPITokenDialog.tsx', 'sensitive-path'],
    ['apps/web/src/middleware/withAuthenticatedAdminApiRoutes.ts', 'sensitive-path'],
    ['apps/web/src/routers/step-up-router.ts', 'sensitive-path'],
    ['apps/web/src/hooks/usePasskeySignIn.ts', 'sensitive-path'],
    ['apps/web/src/lib/service-fees/refunds.ts', 'sensitive-path'],
    ['apps/mobile/src/components/login-screen.tsx', 'sensitive-path'],
    ['services/scim-sync/src/index.ts', 'sensitive-path'],
    ['packages/web-shared/src/lib/uts-bff/web-authority-hold.ts', 'sensitive-path'],
    ['packages/web-shared/src/lib/admin/step-up-guard.ts', 'sensitive-path'],
    ['packages/db/src/schema-types.ts', 'sensitive-path'],
    ['packages/scim-contracts/src/index.ts', 'sensitive-path'],
    ['packages/encryption/src/index.ts', 'sensitive-path'],
    ['apps/web/src/lib/webauthn.ts', 'sensitive-path'],
    ['apps/web/src/lib/invoices.ts', 'sensitive-path'],
    ['apps/web/src/lib/checkout.ts', 'sensitive-path'],
    ['apps/web/src/lib/migrate.ts', 'sensitive-path'],
    ['apps/web/src/lib/kms.ts', 'sensitive-path'],
    ['apps/web/src/lib/encryption.ts', 'sensitive-path'],
    ['apps/web/src/routers/admin/uts-signing-keys-router.ts', 'sensitive-path'],
    ['apps/web/src/lib/integrations/platforms/github/signing-key.ts', 'sensitive-path'],
    ['apps/web/src/lib/user/deletion-queue/deletion-crypto.ts', 'sensitive-path'],
    ['apps/web/src/lib/api-key.ts', 'sensitive-path'],
    ['apps/web/src/lib/jwt.ts', 'sensitive-path'],
    ['apps/web/src/lib/password.ts', 'sensitive-path'],
    ['apps/web/src/lib/signup.ts', 'sensitive-path'],
    ['apps/web/src/lib/stepUp.ts', 'sensitive-path'],
    ['apps/web/src/lib/sign-in.ts', 'sensitive-path'],
    ['apps/web/src/lib/auth/design-tokens.ts', 'sensitive-path'],
    ['apps/web/.env', 'sensitive-path'],
    ['.env.local.example', 'sensitive-path'],
    ['apps/mobile/.env', 'sensitive-path'],
    ['apps/web/vercel.json', 'sensitive-path'],
    ['services/auto-routing/wrangler.jsonc', 'sensitive-path'],
    ['services/o11y/.dev.vars.example', 'sensitive-path'],
    ['services/kilo-mcp/src/db/sqlite-schema.ts', 'sensitive-path'],
    ['services/kiloclaw/src/db/sqlite-schema.ts', 'sensitive-path'],
    ['scripts/foo.mjs', 'sensitive-path'],
    ['.npmrc', 'sensitive-path'],
    ['apps/ai-gateway/src/app.ts', 'sensitive-path'],
    ['apps/web/jest.config.ts', 'sensitive-path'],
    ['packages/worker-utils/src/index.ts', 'sensitive-path'],
    ['services/kilo-mcp/src/otp/totp.ts', 'sensitive-path'],
    ['apps/web/src/lib/user/deletion-queue/substack-totp.ts', 'sensitive-path'],
    ['apps/mobile/src/lib/byok/private-key.ts', 'sensitive-path'],
    ['services/o11y/src/admin-middleware.ts', 'sensitive-path'],
    ['services/kiloclaw/src/gateway/env.ts', 'sensitive-path'],
    ['services/kilo-mcp/src/uts/bearer.ts', 'sensitive-path'],
    ['apps/mobile/src/lib/persist/encrypted-kv.ts', 'sensitive-path'],
    ['packages/web-shared/src/lib/admin/privileged-access.ts', 'sensitive-path'],
    ['packages/web-shared/src/lib/admin/privileged-inventory.ts', 'sensitive-path'],
    ['apps/web/src/routers/privileged-inventory.ts', 'sensitive-path'],
    ['apps/web/src/lib/security-agent/github/permissions.ts', 'sensitive-path'],
    ['apps/web/src/app/admin/support-access/AdminViewOrganizationButton.tsx', 'sensitive-path'],
    ['services/uts-feed/src/index.ts', 'sensitive-path'],
    ['services/kilo-chat/src/db/conversation-schema.ts', 'sensitive-path'],
    ['services/kilo-chat/src/db/membership-schema.ts', 'sensitive-path'],
    ['services/kilo-chat/src/db/sandbox-status-schema.ts', 'sensitive-path'],
    ['services/auto-routing-benchmark/src/db-schema.ts', 'sensitive-path'],
    ['packages/db/src/database-url.ts', 'filter-gated-path:sts_db_lease'],
    ['packages/app-shared/src/remote-mcp-url.ts', 'filter-gated-path:test_scripts_db'],
    ['services/cloud-agent-next/src/index.ts', 'filter-gated-path:cloud_agent_next'],
    ['apps/web/src/scripts/cleanup-stale-membership-removals.ts', 'filter-gated-path:sts_db_lease'],
    ['apps/mobile/src/app/force-update.tsx', 'filter-gated-path:test_scripts'],
    ['config/ci-quarantine.json', 'filter-gated-path:wiring'],
    ['.gitignore', 'filter-gated-path:wiring'],
    ['.nvmrc', 'filter-gated-path:wiring'],
    ['apps/mobile/eas.json', 'filter-gated-path:wiring'],
    ['tools/oxlint/foo.ts', 'filter-gated-path:test_scripts'],
    ['dev/foo.ts', 'filter-gated-path:test_scripts'],
    ['services/uts/src/foo.ts', 'sensitive-path'],
    ['services/kiloclaw/migrations/0001.sql', 'sensitive-path'],
    ['drizzle/0001_init.sql', 'sensitive-path'],
    ['config/env/github.yaml', 'sensitive-path'],
    ['infra/terraform/main.tf', 'sensitive-path'],
    ['packages/db/src/migrations/001.sql', 'sensitive-path'],
    ['packages/db/src/schema/users.ts', 'sensitive-path'],
    ['services/sts/src/foo.ts', 'sensitive-path'],
    ['.github/workflows/ci.yml', 'sensitive-path'],
    ['pnpm-workspace.yaml', 'sensitive-path'],
    ['package.json', 'sensitive-path'],
    ['scripts/ci/verify-kwf-receipt.mjs', 'sensitive-path'],
    ['patches/abc.patch', 'sensitive-path'],
  ]) {
    const out = await verifyKwfReceipt(
      baseEnv,
      makeDeps({
        affected: { dirs: ['apps/web', 'services/uts'], test_only_dirs: [] },
        fetchOverrides: {
          filesPages: [[{ filename }]],
          commits: [makeCommit(HEAD_SHA, `feat: change\n\n${trailer(fullScopes)}\n`)],
        },
      })
    );
    assert.equal(out.reused, false, filename);
    assert.equal(out.reason, expectedReason, filename);
  }
});

test('merge_group and push events never reuse a receipt', async () => {
  for (const eventName of ['merge_group', 'push']) {
    const out = await verifyKwfReceipt({ ...baseEnv, eventName }, makeDeps());
    assert.deepEqual(out, { reused: false, reason: 'not-pull-request' });
  }
});

test('paginates /pulls/{n}/files across multiple pages and enforces >=300 cap and rename checks', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `apps/web/src/f${i}.ts` }));
  const page2 = [{ filename: 'apps/web/src/last.ts' }];
  const ok = await verifyKwfReceipt(
    baseEnv,
    makeDeps({ fetchOverrides: { filesPages: [page1, page2] } })
  );
  assert.equal(ok.reused, true);

  const page3 = Array.from({ length: 100 }, (_, i) => ({ filename: `apps/web/src/g${i}.ts` }));
  const tooMany = await verifyKwfReceipt(
    baseEnv,
    makeDeps({ fetchOverrides: { filesPages: [page1, page1, page3] } })
  );
  assert.equal(tooMany.reason, 'too-many-files');

  const renamed = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      fetchOverrides: {
        filesPages: [
          [{ filename: 'apps/web/src/a.ts', previous_filename: 'services/uts/wrangler.jsonc' }],
        ],
      },
    })
  );
  assert.equal(renamed.reason, 'sensitive-path');
});

test('fails closed on env/input validation, forks, non-bot author, unsigned commits, and GraphQL errors', async () => {
  for (const [envPatch, expected] of [
    [{ eventName: 'merge_group' }, 'not-pull-request'],
    [{ eventName: 'push' }, 'not-pull-request'],
    [{ repository: 'attacker/cloud' }, 'non-canonical-repo'],
    [{ token: '' }, 'missing-token'],
    [{ prNumber: '0' }, 'invalid-pr-number'],
    [{ prHeadSha: 'not-a-sha' }, 'invalid-head-sha'],
  ]) {
    const out = await verifyKwfReceipt({ ...baseEnv, ...envPatch }, makeDeps());
    assert.equal(out.reused, false, expected);
    assert.equal(out.reason, expected);
  }

  for (const [prPatch, expected] of [
    [{ head: { sha: HEAD_SHA, repo: { full_name: 'attacker/cloud' } } }, 'fork-head-repo'],
    [{ user: { login: 'iscekic' } }, 'non-publisher-author'],
    [{ head: { sha: 'f'.repeat(40), repo: { full_name: 'Kilo-Org/cloud' } } }, 'head-sha-mismatch'],
    [{ base: { ref: 'release', sha: BASE_SHA } }, 'non-main-base'],
    [{ changed_files: undefined }, 'too-many-files'],
    [{ changed_files: 5 }, 'too-many-files'],
  ]) {
    const out = await verifyKwfReceipt(
      baseEnv,
      makeDeps({
        fetchOverrides: {
          pr: {
            user: { login: 'kilo-kwf-publisher[bot]' },
            head: { sha: HEAD_SHA, repo: { full_name: 'Kilo-Org/cloud' } },
            base: { ref: 'main', sha: BASE_SHA },
            changed_files: 1,
            ...prPatch,
          },
        },
      })
    );
    assert.equal(out.reason, expected);
  }

  const unsigned = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      fetchOverrides: {
        commits: [
          makeCommit(FIRST_SHA, 'x', {
            commit: { verification: { verified: false, reason: 'unsigned' } },
          }),
          makeCommit(HEAD_SHA, `feat\n\n${trailer()}\n`),
        ],
      },
    })
  );
  assert.equal(unsigned.reason, 'unverified-commit');

  const wrongSigner = await verifyKwfReceipt(
    baseEnv,
    makeDeps({ fetchOverrides: { graphqlSigners: [{ login: 'iscekic' }, { login: 'other' }] } })
  );
  assert.equal(wrongSigner.reason, 'unverified-graphql-signer');

  const gqlErr = await verifyKwfReceipt(
    baseEnv,
    makeDeps({ fetchOverrides: { graphqlErrors: true } })
  );
  assert.equal(gqlErr.reason, 'api-error');
});

test('fails closed on trailers, compare status, stale main, local merge head, and affected-workspaces checks', async () => {
  for (const message of ['no trailer', `dup\n\n${trailer()}\n${trailer()}\n`]) {
    const out = await verifyKwfReceipt(
      baseEnv,
      makeDeps({ fetchOverrides: { commits: [makeCommit(HEAD_SHA, message)] } })
    );
    assert.equal(out.reason, 'invalid-trailer-count');
  }

  const zeroAhead = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      fetchOverrides: {
        prCompare: { status: 'identical', ahead_by: 0, merge_base_commit: { sha: TRAILER_BASE } },
      },
    })
  );
  assert.equal(zeroAhead.reason, 'invalid-pr-compare-status');

  const baseMismatch = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      fetchOverrides: {
        prCompare: { status: 'ahead', ahead_by: 1, merge_base_commit: { sha: 'e'.repeat(40) } },
      },
    })
  );
  assert.equal(baseMismatch.reason, 'trailer-base-mismatch');

  const stale = await verifyKwfReceipt(
    baseEnv,
    makeDeps({ fetchOverrides: { mainCompare: { status: 'ahead', ahead_by: 51 } } })
  );
  assert.equal(stale.reason, 'stale-trailer-base');

  const badLocal = await verifyKwfReceipt(baseEnv, makeDeps({ localPrBase: () => '' }));
  assert.equal(badLocal.reason, 'invalid-local-merge-head');

  const noAffected = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: { dirs: [], test_only_dirs: [] },
      fetchOverrides: { filesPages: [[{ filename: 'assets/logo.png' }]] },
    })
  );
  assert.equal(noAffected.reason, 'no-affected-workspaces');

  for (const [affected, expected] of [
    [{ base_valid: false }, 'affected-full-or-invalid'],
    [{ full: true }, 'affected-full-or-invalid'],
    [{ full_checks: ['lint'] }, 'affected-full-or-invalid'],
    [{ dirs: ['apps/web', 'services/sts'] }, 'uncovered-affected-workspace:services/sts'],
    [
      { dirs: [], test_only_dirs: ['packages/env-config'] },
      'uncovered-affected-workspace:packages/env-config',
    ],
  ]) {
    const out = await verifyKwfReceipt(baseEnv, makeDeps({ affected }));
    assert.equal(out.reason, expected);
  }
});

test('fails closed on filter-gated paths, kilocode_backend non-web triggers, missing filters, docs-only, and API/thrown errors', async () => {
  for (const [filename, expectedReason] of [
    ['services/uts/wrangler.jsonc', 'sensitive-path'],
    ['pnpm-lock.yaml', 'sensitive-path'],
    ['apps/mobile/modules/kilo-ssh/rust/src/lib.rs', 'filter-gated-path:mobile_ssh_rust'],
    ['apps/mobile/modules/kilo-ssh/rust-toolchain.toml', 'filter-gated-path:mobile_ssh_rust'],
    [
      'apps/mobile/src/components/agents/markdown-mermaid.ts',
      'filter-gated-path:mobile_diagram_host',
    ],
    ['packages/sts-contracts/src/index.ts', 'sensitive-path'],
    ['apps/extension/wxt.config.ts', 'filter-gated-path:test_scripts'],
    ['packages/harness-sdk/src/index.ts', 'filter-gated-path:harness_sdk'],
    ['apps/web/.env', 'sensitive-path'],
    ['services/cloud-agent-next/src/index.ts', 'filter-gated-path:cloud_agent_next'],
    [
      'services/auto-routing/src/manual-request-label-store.ts',
      'filter-gated-path:auto_routing_postgres',
    ],
  ]) {
    const gated = await verifyKwfReceipt(
      baseEnv,
      makeDeps({ fetchOverrides: { filesPages: [[{ filename }]] } })
    );
    assert.equal(gated.reason, expectedReason, filename);
  }

  // tools/lib/ast.mjs matches kilocode_backend -> requires apps/web scopes even if affected only names apps/mobile.
  const toolsLib = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: { dirs: ['apps/mobile'] },
      fetchOverrides: {
        filesPages: [[{ filename: 'tools/lib/ast.mjs' }]],
        commits: [
          makeCommit(
            HEAD_SHA,
            `feat\n\n${trailer([...STATIC_SCOPES, 'apps/mobile/package.json#test'])}\n`
          ),
        ],
      },
    })
  );
  assert.equal(toolsLib.reason, 'missing-required-scope');

  const missingFilter = await verifyKwfReceipt(baseEnv, makeDeps({ filtersLoader: () => ({}) }));
  assert.equal(missingFilter.reason, 'missing-filter-definition');

  // .jsx/.cjs/.cts/.jsonc and workspace markdown still enforce static + workspace scopes.
  for (const filename of [
    'apps/web/src/components/Legacy.jsx',
    'apps/web/src/config.cjs',
    'apps/web/src/components/template.md',
  ]) {
    const out = await verifyKwfReceipt(
      baseEnv,
      makeDeps({
        fetchOverrides: {
          filesPages: [[{ filename }]],
          commits: [
            makeCommit(
              HEAD_SHA,
              `feat\n\n${trailer(WEB_SCOPES.filter(s => s !== 'package.json#lint'))}\n`
            ),
          ],
        },
      })
    );
    assert.equal(out.reason, 'missing-required-scope', filename);
  }

  const docsOnly = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      affected: { dirs: [] },
      fetchOverrides: { filesPages: [[{ filename: 'docs/guide.md' }, { filename: 'README.md' }]] },
    })
  );
  assert.equal(docsOnly.reason, 'no-required-scopes');

  const urls = [];
  const inner = makeFetch();
  const ghe = await verifyKwfReceipt(
    { ...baseEnv, apiBase: 'https://ghe.example.test/api/v3' },
    makeDeps({
      fetchImpl: async (url, init) => {
        urls.push(url);
        return inner(url, init);
      },
    })
  );
  assert.equal(ghe.reused, true);
  assert.ok(urls.includes('https://ghe.example.test/api/graphql'));

  const http500 = await verifyKwfReceipt(baseEnv, makeDeps({ fetchOverrides: { status: 500 } }));
  assert.equal(http500.reason, 'api-error');

  const thrown = await verifyKwfReceipt(
    baseEnv,
    makeDeps({
      fetchImpl: async () => {
        throw new Error('network down');
      },
    })
  );
  assert.equal(thrown.reason, 'api-error');
});
