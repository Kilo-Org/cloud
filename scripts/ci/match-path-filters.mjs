#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

import { isDependencyInput, isNeutral } from '../affected-workspaces.mjs';

import {
  CAN_POSTGRES_TEST_RE,
  CAN_TARGETED_TEST_PATTERNS,
  CAN_UNIT_TEST_RE,
  CAN_WORKERS_TEST_RE,
  CAN_WRAPPER_TEST_RE,
} from './cloud-agent-plan.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;

const FULL_WEB_TEST_PATTERNS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'patches/**',
  'apps/web/package.json',
  'apps/web/jest.config.ts',
  'apps/web/tsconfig*.json',
  'apps/web/.env*',
  'apps/web/src/tests/setup/**',
  // Runtime-invisible DB migrations, partition provisioners, email templates, and
  // ultra-high-fanout core hubs (>1,000 related suites) must run all 56 shards.
  'apps/web/src/lib/kfactory/migrations/**',
  'apps/web/src/lib/usage-partitions.ts',
  'apps/web/src/lib/integrations/db/webhook-event-partitions.ts',
  'packages/web-shared/package.json',
  'packages/web-shared/src/emails/**',
  'packages/web-shared/src/lib/drizzle.ts',
  'packages/web-shared/src/lib/config.server.ts',
  'packages/web-shared/src/lib/redis.ts',
  'packages/db/**',
  'packages/encryption/**',
  'packages/worker-utils/**',
  'packages/app-shared/**',
  'packages/trpc/**',
  '.github/workflows/ci.yml',
];

// Non-source files that select kilocode_backend but are consumed by a small,
// known set of Jest suites (read at runtime or at import time) instead of the
// whole web-test matrix. Each pattern must itself match kilocode_backend; any
// non-source trigger not listed here stays fail-closed to full web tests.
export const WEB_MAPPED_READER_TESTS = [
  {
    pattern: 'docs/kfactory-operations.md',
    tests: [
      'apps/web/src/lib/kfactory/local-planning-skill.test.ts',
      'apps/web/src/lib/kfactory/storage.test.ts',
    ],
  },
  {
    pattern: 'docs/kfactory-messages-api.md',
    tests: ['apps/web/src/lib/kfactory/messages.test.ts'],
  },
  {
    pattern: 'docs/kfactory-configurations-api.md',
    tests: ['apps/web/src/lib/kfactory/local-planning-skill.test.ts'],
  },
  {
    pattern: 'docs/kfactory-local-planning.md',
    tests: ['apps/web/src/lib/kfactory/local-planning-skill.test.ts'],
  },
  {
    pattern: 'docs/kfactory-examples/**',
    tests: ['apps/web/src/lib/kfactory/local-planning-skill.test.ts'],
  },
  {
    pattern: 'docs/kfactory-skills/**',
    tests: [
      'apps/web/src/lib/kfactory/local-planning-routes.test.ts',
      'apps/web/src/lib/kfactory/local-planning-skill.test.ts',
      'apps/web/src/lib/kfactory/m0-smoke/m0-smoke.integration.test.ts',
      'apps/web/src/lib/kfactory/m0-smoke/m0-smoke.unit.test.ts',
    ],
  },
  {
    pattern: '.kilo/skills/kilo-mcp/SKILL.md',
    tests: ['apps/web/src/scripts/mcp-catalog/skill.test.ts'],
  },
  {
    pattern: 'apps/web/src/scripts/mcp-catalog/skill-template.md',
    tests: ['apps/web/src/scripts/mcp-catalog/skill.test.ts'],
  },
  {
    pattern: 'services/kilo-mcp/catalog.json',
    tests: [
      'apps/web/src/app/api/trpc/[trpc]/route.uts.test.ts',
      'apps/web/src/lib/trpc/kilo-api-uts-procedures.test.ts',
      'apps/web/src/routers/auto-routing-analytics-summary.test.ts',
      'apps/web/src/routers/auto-routing-turn-comparison.test.ts',
      'apps/web/src/scripts/mcp-catalog/catalog.test.ts',
      'apps/web/src/scripts/mcp-catalog/skill.test.ts',
    ],
  },
  {
    pattern: 'services/kiloclaw/controller/src/agent-id-corpus.json',
    tests: ['apps/web/src/lib/kiloclaw/agent-id.test.ts'],
  },
  {
    pattern: 'services/kiloclaw-billing/.dev.vars.example',
    tests: ['apps/web/src/lib/kiloclaw/price-rollout-config.test.ts'],
  },
  {
    pattern: 'services/*/wrangler.jsonc',
    tests: [
      'apps/web/src/lib/auth/webauthn-related-origins.test.ts',
      'apps/web/src/lib/kiloclaw/price-rollout-config.test.ts',
      'apps/web/src/routers/trpc-parity-manifest.test.ts',
      'packages/web-shared/src/lib/user/kilo-api-uts-transport.test.ts',
    ],
  },
  {
    pattern: 'apps/web/vercel.json',
    tests: [
      'apps/web/src/app/api/cron/check-enkrypt-health/route.test.ts',
      'apps/web/src/app/api/cron/vercel-schedules.test.ts',
      'apps/web/src/lib/code-reviews/telemetry/review-health-aggregate.test.ts',
    ],
  },
  {
    pattern: 'apps/web/public/site.webmanifest',
    tests: [
      'apps/web/src/lib/web-app-manifest.test.ts',
      'apps/web/src/middleware/proxy-matcher.test.ts',
    ],
  },
  {
    pattern: 'apps/web/public/.well-known/**',
    tests: ['apps/web/src/lib/app-site-association.test.ts'],
  },
  {
    pattern: '.env.local.example',
    tests: ['apps/web/src/lib/kiloclaw/price-rollout-config.test.ts'],
  },
  {
    pattern: 'apps/web/next.config.mjs',
    tests: ['apps/web/src/lib/sts-canary-metadata.test.ts'],
  },
  {
    pattern: 'apps/web/ai-gateway-rewrites*.mjs',
    tests: [
      'apps/ai-gateway/src/app/api/v1/audience-auth.integration.test.ts',
      'apps/web/src/middleware/proxy-matcher.test.ts',
    ],
  },
  {
    pattern: 'apps/web/ai-gateway-rewrites*.mts',
    tests: [
      'apps/ai-gateway/src/app/api/v1/audience-auth.integration.test.ts',
      'apps/web/src/middleware/proxy-matcher.test.ts',
    ],
  },
  {
    pattern: 'apps/web/sentry.*',
    tests: [
      'apps/web/src/tests/observability/sentry-edge-envelope.test.ts',
      'apps/web/src/tests/observability/sentry-edge-initializer.test.ts',
    ],
  },
  {
    pattern: 'config/env/**',
    tests: [
      'apps/web/src/lib/app-site-association.test.ts',
      // Loads config/env/*.yaml synchronously at module import time.
      'apps/web/src/lib/integrations/platforms/github/app-identity.ts',
      'apps/web/src/lib/kiloclaw/price-rollout-config.test.ts',
      'apps/web/src/tests/web-env-ssot.test.ts',
    ],
  },
  {
    pattern: 'tools/admin-audit/**',
    tests: [
      'apps/web/src/middleware/withAuthenticatedAdminApiRoutes.test.ts',
      'apps/web/src/routers/privileged-inventory-audit-sites.test.ts',
      'apps/web/src/routers/privileged-inventory-source-guards.test.ts',
      'apps/web/src/routers/privileged-inventory.test.ts',
    ],
  },
  {
    pattern: 'tools/lib/**',
    tests: [
      'apps/web/src/middleware/withAuthenticatedAdminApiRoutes.test.ts',
      'apps/web/src/routers/privileged-inventory-audit-sites.test.ts',
      'apps/web/src/routers/privileged-inventory-source-guards.test.ts',
      'apps/web/src/routers/privileged-inventory.test.ts',
    ],
  },
];

export function mappedWebReaderTestsFor(file) {
  const readers = WEB_MAPPED_READER_TESTS.filter(entry =>
    matchesFilterPattern(file, entry.pattern)
  ).flatMap(entry => entry.tests);
  return readers.length > 0 ? [...new Set(readers)] : null;
}

const RELATED_WEB_ROOTS = [
  /^apps\/web\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
  /^packages\/web-shared\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
  /^apps\/ai-gateway\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
];

// Whether changing this file alone would select the web-test job through the
// same path filter evaluation the workflow uses for that gate (kilocode_backend).
// A neutral file that alone starts web tests must not be ignored beside a web
// source file, or the batch would narrow to related mode and skip its readers.
const selectsWebTestsAlone = (file, filters) =>
  (filters.kilocode_backend ?? []).some(pattern => matchesFilterPattern(file, pattern));

// Roots whose tests import through shared hubs (the root tRPC router imports
// every router), so one changed file can pull in the whole router-test set.
const HIGH_FANOUT_RELATED_WEB_PATTERNS = [
  'apps/web/src/lib/**',
  'apps/web/src/routers/**',
  'packages/web-shared/src/**',
];
// Stays <= WEB_SOURCE_GUARD_TESTS.length (21) so every related shard runs at
// least one test file even if --findRelatedTests adds zero extra files.
const MAX_RELATED_WEB_SHARDS = 20;
// Shard wall fits 11 + 1.06 * (summed file seconds) / 8 workers, with the
// longest shard about 1.5x the balanced mean. Estimator inputs, in summed
// related-file seconds: the guard tests below, a saturated high-fanout set
// (about 220 files) plus a smaller increment per extra high-fanout file, and
// a per-file increment for every other web source. One job must stay at or
// under a 30 s test step; above that, add shards until the longest predicted
// shard fits, then double that count so the measured related job stays well
// under the 50 s CI budget instead of landing near 30 s. Changes that touch at
// most three low-fanout web files stay on one fast shard so tiny web PRs do
// not spend extra runner slots.
const RELATED_WEB_TARGET_SECONDS = 30;
const RELATED_WEB_FIXED_SECONDS = 11;
const RELATED_WEB_GUARD_SECONDS = 133;
const RELATED_WEB_HIGH_FANOUT_SECONDS = 1300;
const RELATED_WEB_EXTRA_HIGH_FANOUT_SECONDS = 150;
const RELATED_WEB_PER_SOURCE_SECONDS = 25;
const RELATED_WEB_IMBALANCE = 1.5;

// Test files have no importers, so --findRelatedTests returns the file itself
// and they never saturate a high-fanout root. Suffixes mirror testMatch in
// apps/web/jest.config.ts (`**/src/**/*.test.ts(x)` plus its `.test.mts` files).
const RELATED_WEB_TEST_FILE_RE = /\.test\.(?:ts|tsx|mts)$/;

const relatedWebShardCount = webSourceFiles => {
  const highFanout = webSourceFiles.filter(
    file =>
      !RELATED_WEB_TEST_FILE_RE.test(file) &&
      HIGH_FANOUT_RELATED_WEB_PATTERNS.some(pattern => matchesFilterPattern(file, pattern))
  ).length;
  if (highFanout === 0 && webSourceFiles.length <= 3) return 1;
  const summedSeconds =
    RELATED_WEB_GUARD_SECONDS +
    (highFanout > 0
      ? RELATED_WEB_HIGH_FANOUT_SECONDS + (highFanout - 1) * RELATED_WEB_EXTRA_HIGH_FANOUT_SECONDS
      : 0) +
    (webSourceFiles.length - highFanout) * RELATED_WEB_PER_SOURCE_SECONDS;
  const singleJobSeconds = RELATED_WEB_FIXED_SECONDS + (1.06 * summedSeconds) / 8;
  const baseShards =
    singleJobSeconds <= RELATED_WEB_TARGET_SECONDS
      ? 1
      : Math.min(
          MAX_RELATED_WEB_SHARDS,
          Math.max(
            2,
            Math.ceil(
              (RELATED_WEB_IMBALANCE * (singleJobSeconds - RELATED_WEB_FIXED_SECONDS)) /
                (RELATED_WEB_TARGET_SECONDS - RELATED_WEB_FIXED_SECONDS)
            )
          )
        );
  return Math.min(MAX_RELATED_WEB_SHARDS, baseShards * 2);
};

const shardList = count => Array.from({ length: count }, (_, index) => index + 1);

// Source-scanning guardrail tests read repository files via readdirSync/readFileSync
// rather than static imports, so Jest --findRelatedTests cannot discover them from a
// changed source file. Appending them explicitly guarantees they run in related-sharded mode.
export const WEB_SOURCE_GUARD_TESTS = [
  'apps/ai-gateway/src/app/api/openapi.json/route.test.ts',
  'apps/ai-gateway/src/app/api/v1/openapi.json/route.test.ts',
  'apps/web/src/runtime-secrets.test.ts',
  'apps/web/src/app/(app-shell)/app-shell/shell-boundary.test.ts',
  'apps/web/src/app/(app-shell)/app-shell/shell-procedures.test.ts',
  'apps/web/src/app/api/organizations/[id]/route.test.ts',
  'apps/web/src/lib/cloud-agent-next/websocket-manager.test.ts',
  'apps/web/src/lib/cron-auth.test.ts',
  'apps/web/src/lib/email-literal-guardrail.test.ts',
  'apps/web/src/lib/kfactory/route-layout.test.ts',
  'apps/web/src/lib/spend-writer-audit.test.ts',
  'apps/web/src/lib/auth/kilo-token-signing-boundary.test.ts',
  'apps/web/src/middleware/withAuthenticatedAdminApiRoutes.test.ts',
  'apps/web/src/routers/auto-routing-analytics-savings.test.ts',
  'apps/web/src/routers/privileged-inventory.test.ts',
  'apps/web/src/routers/privileged-inventory-source-guards.test.ts',
  'apps/web/src/routers/privileged-inventory-audit-sites.test.ts',
  'apps/web/src/routers/admin/support-access-router.test.ts',
  'apps/web/src/routers/trpc-parity-manifest.test.ts',
  'packages/web-shared/src/lib/ai-gateway/providers/provider-api-key-header.test.ts',
  'packages/web-shared/src/lib/auth/openai/config.test.ts',
];
const MAX_RELATED_FILES = 30;
export const FULL_WEB_SHARDS = Array.from({ length: 56 }, (_, index) => index + 1);

// Workspaces proven disjoint from Jest `web-test` (apps/web/src, packages/web-shared/src,
// apps/ai-gateway/src). Enforced against the live workspace + relativeReferences graph
// by scripts/ci/match-path-filters.test.mjs so any new cross-workspace import fails CI.
export const WEB_DISJOINT_PREFIXES = [
  'apps/mobile/',
  'apps/extension/',
  'apps/storybook/',
  'apps/ai-gateway-secure-proxy/',
  'services/audit-relay/',
  'services/auto-routing/',
  'services/auto-routing-benchmark/',
  'services/code-review-infra/',
  'services/container-usage-meter/',
  'services/event-service/',
  'services/github-app-relay/',
  'services/github-egress/',
  'services/gmail-push/',
  'services/internal-read-proxy/',
  'services/kilo-chat/',
  // Exclude services/kilo-mcp/catalog.json, which 4 web Jest suites read at runtime.
  'services/kilo-mcp/src/',
  'services/kiloclaw/src/',
  'services/kiloclaw/plugins/',
  'services/kiloclaw-inbound-email/',
  'services/latency-ingest/',
  'services/model-eval-ingest/',
  'services/models-health-check/',
  'services/notifications/',
  'services/o11y/',
  'services/pages/',
  'services/pages-output/',
  'services/pages-prod/',
  'services/sandbox-egress/',
  'services/scim-sync/',
  'services/security-auto-analysis/',
  'services/security-sync/',
  'services/session-ingest/',
  'services/session-sync/',
  // Exclude services/sts/sql/restrict-usage-view.sql, which apps/web/src/lib/usage-partitions.test.ts reads.
  'services/sts/src/',
  'services/user-data-export/',
  'services/uts/',
  'services/web-health-check/',
  'services/webhook-agent-ingest/',
];

// Workspaces proven disjoint from services/cloud-agent-next tests (excludes apps/web,
// services/uts-feed, and all packages/*). Enforced by match-path-filters.test.mjs.
export const CAN_DISJOINT_PREFIXES = [
  'apps/mobile/',
  'apps/extension/',
  'apps/storybook/',
  'apps/ai-gateway/',
  'apps/ai-gateway-secure-proxy/',
  'services/audit-relay/',
  'services/auto-routing/',
  'services/auto-routing-benchmark/',
  'services/code-review-infra/',
  'services/container-usage-meter/',
  'services/event-service/',
  'services/github-app-relay/',
  'services/github-egress/',
  'services/gmail-push/',
  'services/internal-read-proxy/',
  'services/kilo-chat/',
  'services/kilo-mcp/',
  'services/kiloclaw/',
  'services/kiloclaw-billing/',
  'services/kiloclaw-inbound-email/',
  'services/latency-ingest/',
  'services/model-eval-ingest/',
  'services/models-health-check/',
  'services/o11y/',
  'services/pages/',
  'services/pages-output/',
  'services/pages-prod/',
  'services/scim-sync/',
  'services/security-auto-analysis/',
  'services/security-sync/',
  'services/session-sync/',
  'services/sts/',
  'services/usage-ingest/',
  'services/user-data-export/',
  'services/uts/',
  'services/web-health-check/',
  'services/webhook-agent-ingest/',
];

const NESTED_MANIFEST_RE =
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|wrangler(?:\.[^/]+)?\.jsonc?)$/;

const isDisjointFor = (file, prefixes) =>
  !isDependencyInput(file) &&
  !NESTED_MANIFEST_RE.test(file) &&
  prefixes.some(prefix => file.startsWith(prefix));

// dorny/paths-filter matched with picomatch `{ dot: true }`; path.matchesGlob
// has no dot option, so rewrite leading dots on both sides before matching.
const undot = value => value.replace(/(^|\/)\./g, '$1\uE000');

export function matchesFilterPattern(file, pattern) {
  const target = undot(file);
  const glob = undot(pattern);
  if (posix.matchesGlob(target, glob)) return true;
  // Leading `**/` also matches root-level files (e.g. `**/package.json` matches `package.json`).
  if (glob.startsWith('**/') && posix.matchesGlob(target, glob.slice(3))) return true;
  return false;
}

export function loadFilters() {
  return JSON.parse(readFileSync(new URL('./ci-path-filters.json', import.meta.url), 'utf8'));
}

// Jest test files apps/web/jest.config.ts can run: `**/src/**/*.test.ts(x)` under
// apps/web, minus the ignored `src/scripts/**` tree (mcp-catalog, ai-attribution
// admin, script-outcome, script-entry-guard, managed-indexing smoke and
// garbage-collect, stripe trust backfill, and fix-failed-top-ups tests
// excepted). Playwright specs under apps/web/tests never run in Jest.
const WEB_JEST_TEST_RE =
  /^apps\/web\/src\/(?!scripts\/(?!mcp-catalog\/|ai-attribution\/test-admin-attributions\.test\.ts$|lib\/script-outcome\.test\.ts$|lib\/script-entry-guard\.test\.ts$|managed-indexing\/(?:smoke|garbage-collect)\.test\.ts$|d2025-07-15_fix-failed-top-ups\.test\.ts$|d2026-12-02_backfill-organization-stripe-trust-metadata\.test\.ts$)).+\.test\.tsx?$/;

// Whether a Jest `web-test` file is among the test-only files the affected
// detector attributed to the web workspace. A change outside apps/web (for
// example a mobile change) that a Playwright spec under apps/web/tests reads as
// data selects `web` in test_only_packages with no Jest file, so the package
// name alone must not fan out all 56 web-test shards. When the detector names
// web with no apps/web test file at all, fail closed so a new attribution rule
// cannot silently skip web-test.
export function webTestFromTestOnly(affected) {
  if (!(affected.test_only_packages ?? []).includes('web')) return 'false';
  const webFiles = (affected.test_only_files ?? []).filter(file => file.startsWith('apps/web/'));
  if (webFiles.length === 0) return 'true';
  return webFiles.some(file => WEB_JEST_TEST_RE.test(file)) ? 'true' : 'false';
}

// The uts-postgres matrix rows for this run. The five identity-store and
// issuance rows follow the `uts` filter; the migration-gate row follows the
// narrower `uts_migration_gate` filter (its inputs include install and
// selection files outside `uts`), and on a push to main it also runs
// whenever `uts` matched, keeping its pre-filter behaviour as a post-merge
// safety net. Row order matches the static matrix this replaced.
export const utsPostgresSuites = ({ uts, gate, eventName }) =>
  JSON.stringify([
    ...(uts
      ? ['identity-store-1', 'identity-store-2', 'identity-store-3', 'identity-store-4']
      : []),
    ...(gate || (uts && eventName === 'push') ? ['migration-gate'] : []),
    ...(uts ? ['issuance-receipts'] : []),
  ]);

export function evaluateFilters({
  changedFiles,
  baseValid,
  mainReused = false,
  full = false,
  eventName = '',
  filters = loadFilters(),
}) {
  const outputs = {};
  if (full) {
    for (const name of Object.keys(filters)) outputs[name] = 'true';
    outputs.uts_postgres_suites = utsPostgresSuites({ uts: true, gate: true, eventName });
    outputs.manifests = 'true';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
    return outputs;
  }
  if (mainReused) {
    for (const name of Object.keys(filters)) outputs[name] = 'false';
    outputs.uts_postgres_suites = '[]';
    outputs.manifests = 'false';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
    return outputs;
  }

  if (!baseValid) {
    for (const name of Object.keys(filters)) outputs[name] = 'true';
    outputs.uts_postgres_suites = utsPostgresSuites({ uts: true, gate: true, eventName });
    outputs.manifests = 'true';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
    return outputs;
  }

  for (const [name, patterns] of Object.entries(filters)) {
    const hit = changedFiles.some(file =>
      patterns.some(pattern => matchesFilterPattern(file, pattern))
    );
    outputs[name] = hit ? 'true' : 'false';
  }
  outputs.manifests = changedFiles.some(isDependencyInput) ? 'true' : 'false';
  outputs.uts_postgres_suites = utsPostgresSuites({
    uts: outputs.uts === 'true',
    gate: outputs.uts_migration_gate === 'true',
    eventName,
  });

  // PRs and merge-queue entries with a valid base may narrow to related tests when every
  // web-relevant changed file is a web/web-shared/ai-gateway source file and no shared input
  // changed. Files in graph-verified disjoint workspaces (e.g. apps/mobile in a multi-PR
  // merge_group batch) do not force a 56-shard full web-test fallback.
  const canRunRelated = eventName === 'pull_request' || eventName === 'merge_group';
  const webSourceFiles = changedFiles.filter(file =>
    RELATED_WEB_ROOTS.some(pattern => pattern.test(file))
  );
  const forceFullWeb =
    !canRunRelated ||
    changedFiles.length === 0 ||
    webSourceFiles.length > MAX_RELATED_FILES ||
    changedFiles.some(file =>
      FULL_WEB_TEST_PATTERNS.some(pattern => matchesFilterPattern(file, pattern))
    );

  // Only narrow web-test to --findRelatedTests when every changed file is a
  // web/web-shared/ai-gateway source file, a mapped non-source trigger with its
  // verified readers, a neutral file that does not start web tests alone, or in a
  // graph-verified disjoint workspace (prevents skipping tests that read data files).
  const mappedReaderTests = [
    ...new Set(changedFiles.flatMap(file => mappedWebReaderTestsFor(file) ?? [])),
  ];
  const onlyWebSourcesChanged =
    (webSourceFiles.length > 0 || mappedReaderTests.length > 0) &&
    changedFiles.every(
      file =>
        RELATED_WEB_ROOTS.some(pattern => pattern.test(file)) ||
        mappedWebReaderTestsFor(file) !== null ||
        (isNeutral(file) && !selectsWebTestsAlone(file, filters)) ||
        isDisjointFor(file, WEB_DISJOINT_PREFIXES)
    );

  if (!forceFullWeb && onlyWebSourcesChanged) {
    const relatedInputs = [
      ...new Set([
        ...webSourceFiles,
        ...mappedReaderTests,
        ...(webSourceFiles.length > 0 ? WEB_SOURCE_GUARD_TESTS : []),
      ]),
    ];
    const shardCount = Math.min(
      relatedWebShardCount([...new Set([...webSourceFiles, ...mappedReaderTests])]),
      relatedInputs.length
    );
    outputs.web_test_mode = shardCount > 1 ? 'related-sharded' : 'related';
    outputs.web_test_shards = JSON.stringify(shardList(shardCount));
    outputs.web_test_shard_count = String(shardCount);
    outputs.web_test_files = JSON.stringify(relatedInputs);
  } else {
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_shard_count = String(FULL_WEB_SHARDS.length);
    outputs.web_test_files = '[]';
  }

  // On PRs and merge-queue entries where every cloud-agent-next-relevant changed
  // file is a leaf cloud-agent-next test file (with any sibling files strictly in
  // graph-verified disjoint workspaces), run only those exact test files instead
  // of fanning out all parts. push: main, dependency inputs, and any other
  // file (including workflow/dev/script/apps/web/packages files) fail closed to all parts.
  const canTestFiles = changedFiles.filter(file =>
    CAN_TARGETED_TEST_PATTERNS.some(pattern => pattern.test(file))
  );
  const onlyCanTestFiles =
    canRunRelated &&
    canTestFiles.length > 0 &&
    canTestFiles.length <= MAX_RELATED_FILES &&
    changedFiles.every(
      file =>
        CAN_TARGETED_TEST_PATTERNS.some(pattern => pattern.test(file)) ||
        isDisjointFor(file, CAN_DISJOINT_PREFIXES)
    );
  if (onlyCanTestFiles) {
    const parts = [];
    if (canTestFiles.some(file => CAN_UNIT_TEST_RE.test(file))) parts.push('unit-targeted');
    if (canTestFiles.some(file => CAN_WORKERS_TEST_RE.test(file))) parts.push('workers-targeted');
    if (canTestFiles.some(file => CAN_WRAPPER_TEST_RE.test(file))) parts.push('wrapper-targeted');
    if (canTestFiles.some(file => CAN_POSTGRES_TEST_RE.test(file)))
      parts.push('other-pg-1', 'other-pg-2', 'other-pg-3');
    outputs.cloud_agent_next_targeted_parts = JSON.stringify(parts);
    outputs.cloud_agent_next_targeted_files = JSON.stringify(canTestFiles);
  } else {
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
  }
  return outputs;
}

if (import.meta.main && process.argv.includes('--web-test-from-test-only')) {
  process.stdout.write(webTestFromTestOnly(JSON.parse(readFileSync(0, 'utf8'))));
} else if (import.meta.main) {
  const baseSha = process.env.BASE_SHA ?? '';
  const full = process.argv.includes('--full');
  const mainReused =
    !full && (process.env.MAIN_REUSED === 'true' || process.env.SKIP_HEAVY === 'true');
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';

  let baseValid = false;
  let changedFiles = [];
  if (!full && !mainReused && SHA_RE.test(baseSha)) {
    try {
      execFileSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { stdio: 'ignore' });
      baseValid = true;
      changedFiles = execFileSync(
        'git',
        ['diff', '-z', '--no-renames', '--name-only', baseSha, 'HEAD'],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        }
      )
        .split('\0')
        .filter(Boolean);
    } catch {
      baseValid = false;
    }
  }

  const outputs = evaluateFilters({ changedFiles, baseValid, mainReused, full, eventName });
  for (const [key, value] of Object.entries(outputs)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}
