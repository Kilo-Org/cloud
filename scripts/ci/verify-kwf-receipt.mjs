#!/usr/bin/env node

import { execFileSync } from 'node:child_process';

import { loadFilters, matchesFilterPattern } from './match-path-filters.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;
const TRAILER_RE = /^Kwf-Verified: v1 base=([0-9a-f]{40}) patch=([0-9a-f]{16}) scopes=(\S+)$/gm;
const ROOT_DOCS_RE = /^[^/]+\.mdx?$/i;
const DOCS_TREE_RE = /^(?:docs|\.specs)\//;
const DOCS_CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|yml|yaml)$/;

export const CANONICAL_REPO = 'Kilo-Org/cloud';
export const PUBLISHER_APP_LOGIN = 'kilo-kwf-publisher[bot]';
export const SIGNER_LOGIN = 'iscekic';
export const SIGNER_EMAIL = 'igor@kilocode.ai';
export const MAX_MAIN_AHEAD_COMMITS = 50;
export const MAX_PR_COMMITS = 100;

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PR_FILES = 300;
const FILES_PER_PAGE = 100;

const STATIC_SCOPES = ['package.json#format:check', 'package.json#typecheck', 'package.json#lint'];

// Paths that must always run full PR CI, never reuse a KWF receipt: auth/SSO/
// session/token/credential/OIDC/policy code, billing/payments/credits/Stripe/
// subscriptions, DB schema/migrations/drizzle, and CI/env/infra/security
// configuration or manifests. Checked before any receipt is accepted; the
// merge queue still runs full CI regardless of receipt state.
const SENSITIVE_PATH_PATTERNS = [
  /^\.github\//,
  /^config\/env\//,
  /^scripts\/ci\//,
  /^infra\//,
  /^patches\//,
  /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json)$/,
  /(?:^|\/)package\.json$/,
  /^services\/(?:sts|uts|git-token-service|scim-sync)\//,
  /^packages\/(?:uts-contracts|sts-contracts|scim-contracts|encryption)\//,
  /^packages\/db\/src\/schema[^/]*(?:\/|$)/,
  /(?:^|\/)drizzle(?:\/|$)/,
  /(?:^|\/)migrations(?:\/|$)/,
];
const SENSITIVE_PATH_TOKENS = new Set([
  'auth',
  'authenticate',
  'authentication',
  'authorize',
  'authorization',
  'sso',
  'oauth',
  'oauth2',
  'auth2',
  'oidc',
  'session',
  'sessions',
  'token',
  'tokens',
  'secret',
  'secrets',
  'credential',
  'credentials',
  'policy',
  'policies',
  'signin',
  'workos',
  'scim',
  'passkey',
  'passkeys',
  'webauthn',
  'login',
  'authenticated',
  'authority',
  'refund',
  'refunds',
  'invoice',
  'invoices',
  'checkout',
  'migrate',
  'kms',
  'encryption',
  'stepup',
  'utsbff',
  'billing',
  'payment',
  'payments',
  'credit',
  'credits',
  'stripe',
  'subscription',
  'subscriptions',
  'migration',
  'migrations',
  'drizzle',
  'topup',
]);
const SENSITIVE_PATH_PHRASES = new Set([
  'kilo-pass',
  'top-up',
  'step-up',
  'sign-in',
  'uts-bff',
  'work-os',
  'web-authn',
]);

function pathTokens(file) {
  return file
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isSensitivePath(file) {
  const normalized = file.toLowerCase();
  if (SENSITIVE_PATH_PATTERNS.some(pattern => pattern.test(normalized))) return true;
  const tokens = pathTokens(file);
  for (let index = 0; index < tokens.length; index += 1) {
    if (SENSITIVE_PATH_TOKENS.has(tokens[index])) return true;
    const phrase = `${tokens[index]}-${tokens[index + 1] ?? ''}`;
    if (SENSITIVE_PATH_PHRASES.has(phrase)) return true;
  }
  return false;
}

// Filters in ci-path-filters.json that gate dedicated non-workspace CI jobs.
// Any changed path matching one fails closed to full PR CI.
const FAIL_CLOSED_FILTERS = [
  'wiring',
  'mobile_ssh_rust',
  'mobile_diagram_host',
  'sts_db_lease',
  'test_scripts',
  'test_scripts_db',
  'session_sync',
  'auto_routing_postgres',
  'harness_sdk',
  'ai_gateway_secure_proxy',
  'ai_gateway',
  'cloud_agent_next',
];

// Self-contained workspaces whose full PR CI requirements are represented by
// explicit scope IDs. Any affected workspace (including cross-workspace readers
// returned by scripts/affected-workspaces.mjs) outside this map fails closed.
// Sensitive workspaces stay mapped only so a reader selection is still covered
// with explicit scopes; any changed path under them is rejected by
// isSensitivePath before this map is consulted.
const WORKSPACE_SCOPES = {
  // `apps/web/package.json#build` is retired from PR CI. A reused receipt sets
  // SKIP_HEAVY=true, so match-path-filters emits kilocode_backend=false and
  // affected-workspaces returns packages=[], which makes dependency-cycle-check's
  // `if` false on this PR; merge_group never reuses a receipt and runs both
  // checks before landing on main.
  'apps/web': ['apps/web/package.json#test'],
  'apps/extension': ['apps/extension/package.json#test'],
  'apps/mobile': ['apps/mobile/package.json#test'],
  // No package test suite; covered by STATIC_SCOPES (typecheck + lint).
  'apps/storybook': [],
  // apps/web/jest.config.ts roots include packages/web-shared, so web Jest runs
  // its tests.
  'packages/web-shared': ['apps/web/package.json#test'],
  // No package test script; its router declarations are typechecked and linted.
  'packages/trpc': [],
  'services/latency-ingest': ['services/latency-ingest/package.json#test'],
  'services/uts': [
    'services/uts/package.json#test:postgres',
    'services/uts/package.json#test',
    'services/uts/package.json#test:migration-gate',
    'services/uts/package.json#test:issuance-receipts',
  ],
  'services/uts-feed': ['services/uts-feed/package.json#test'],
  'services/auto-routing': ['services/auto-routing/package.json#test'],
  'services/kilo-mcp': [
    'services/kilo-mcp/package.json#test',
    'services/kilo-mcp/package.json#conformance',
  ],
  'services/o11y': ['services/o11y/package.json#test'],
  'services/audit-relay': ['services/audit-relay/package.json#test'],
  'services/notifications': ['services/notifications/package.json#test'],
  'services/kiloclaw': ['services/kiloclaw/package.json#test'],
  'services/event-service': ['services/event-service/package.json#test'],
  'services/gmail-push': ['services/gmail-push/package.json#test'],
  // Package name is kilo-code-review-worker; its workspace directory is
  // services/code-review-infra.
  'services/code-review-infra': ['services/code-review-infra/package.json#test'],
};

// Workspaces allowed only when they appear strictly in affected.test_only_dirs
// (never affected.dirs), so dedicated workspace jobs like drizzle-check can never be bypassed.
const TEST_ONLY_WORKSPACE_SCOPES = {
  'packages/db': ['packages/db/package.json#test'],
};

function isDocsOnlyFile(file) {
  return ROOT_DOCS_RE.test(file) || (DOCS_TREE_RE.test(file) && !DOCS_CODE_EXT_RE.test(file));
}

function graphqlUrl(apiBase) {
  const base = String(apiBase).replace(/\/+$/, '');
  return base.endsWith('/api/v3')
    ? `${base.slice(0, -'/api/v3'.length)}/api/graphql`
    : `${base}/graphql`;
}

function requestHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kilo-ci-kwf-receipt',
  };
}

async function fetchJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: requestHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  return response.json();
}

async function fetchGraphql(url, token, fetchImpl, query) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { ...requestHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  return response.json();
}

const WORKSPACE_FILTERS = [
  ['kilocode_backend', 'apps/web'],
  ['uts', 'services/uts'],
];

function defaultLocalPrBase(prHeadSha) {
  try {
    const line = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const parts = line.split(/\s+/);
    if (parts.length !== 3 || parts[2] !== prHeadSha || !SHA_RE.test(parts[1])) {
      return '';
    }
    return parts[1];
  } catch {
    return '';
  }
}

function defaultDetectAffected(baseSha) {
  try {
    const out = execFileSync('node', ['scripts/affected-workspaces.mjs', baseSha], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

async function fetchAllPrFiles(repoBase, prNumberText, expectedCount, token, fetchImpl) {
  const collected = [];
  const maxPages = Math.ceil(MAX_PR_FILES / FILES_PER_PAGE);
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await fetchJson(
      `${repoBase}/pulls/${prNumberText}/files?per_page=${FILES_PER_PAGE}&page=${page}`,
      token,
      fetchImpl
    );
    if (!Array.isArray(batch)) return { ok: false, reason: 'api-error' };
    collected.push(...batch);
    if (collected.length >= MAX_PR_FILES) return { ok: false, reason: 'too-many-files' };
    if (batch.length < FILES_PER_PAGE) break;
    if (page === maxPages) return { ok: false, reason: 'too-many-files' };
  }
  if (collected.length !== expectedCount) return { ok: false, reason: 'too-many-files' };
  const changedFiles = [];
  for (const entry of collected) {
    if (typeof entry?.filename !== 'string' || entry.filename.length === 0) {
      return { ok: false, reason: 'api-error' };
    }
    changedFiles.push(entry.filename);
    if (entry.previous_filename !== undefined && entry.previous_filename !== null) {
      if (typeof entry.previous_filename !== 'string' || entry.previous_filename.length === 0) {
        return { ok: false, reason: 'api-error' };
      }
      changedFiles.push(entry.previous_filename);
    }
  }
  return { ok: true, changedFiles };
}

/**
 * Verify whether a canonical `pull_request` on `Kilo-Org/cloud` authored by
 * `kilo-kwf-publisher[bot]` carries a valid GPG-signed `Kwf-Verified:` commit
 * trailer covering every affected workspace and static check.
 *
 * Always returns `{ reused: false, reason }` for `merge_group`, `push`, fork
 * PRs, unsigned/foreign commits, stale or mismatched bases, filter-gated paths,
 * cross-workspace consumers outside WORKSPACE_SCOPES, or any API error.
 */
export async function verifyKwfReceipt(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '',
    prNumber = process.env.PR_NUMBER ?? '',
    prHeadSha = process.env.PR_HEAD_SHA ?? '',
    apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
  } = {},
  {
    fetchImpl = fetch,
    detectAffected = defaultDetectAffected,
    localPrBase = defaultLocalPrBase,
    filtersLoader = loadFilters,
  } = {}
) {
  if (eventName !== 'pull_request') {
    return { reused: false, reason: 'not-pull-request' };
  }
  if (repository !== CANONICAL_REPO) {
    return { reused: false, reason: 'non-canonical-repo' };
  }
  if (!token) {
    return { reused: false, reason: 'missing-token' };
  }
  const prNumberText = String(prNumber).trim();
  if (!/^[1-9]\d*$/.test(prNumberText)) {
    return { reused: false, reason: 'invalid-pr-number' };
  }
  if (!SHA_RE.test(prHeadSha)) {
    return { reused: false, reason: 'invalid-head-sha' };
  }

  const base = String(apiBase).replace(/\/+$/, '');
  const repoBase = `${base}/repos/${CANONICAL_REPO}`;

  try {
    const pr = await fetchJson(`${repoBase}/pulls/${prNumberText}`, token, fetchImpl);
    if (!pr) return { reused: false, reason: 'api-error' };
    if (pr.user?.login !== PUBLISHER_APP_LOGIN) {
      return { reused: false, reason: 'non-publisher-author' };
    }
    if (pr.head?.repo?.full_name !== CANONICAL_REPO) {
      return { reused: false, reason: 'fork-head-repo' };
    }
    if (pr.head?.sha !== prHeadSha) {
      return { reused: false, reason: 'head-sha-mismatch' };
    }
    if (pr.base?.ref !== 'main' || !SHA_RE.test(pr.base?.sha ?? '')) {
      return { reused: false, reason: 'non-main-base' };
    }
    if (
      !Number.isInteger(pr.changed_files) ||
      pr.changed_files <= 0 ||
      pr.changed_files >= MAX_PR_FILES
    ) {
      return { reused: false, reason: 'too-many-files' };
    }

    const commits = await fetchJson(
      `${repoBase}/pulls/${prNumberText}/commits?per_page=${MAX_PR_COMMITS}`,
      token,
      fetchImpl
    );
    if (!Array.isArray(commits) || commits.length === 0 || commits.length > MAX_PR_COMMITS) {
      return { reused: false, reason: 'invalid-commit-list' };
    }
    const lastCommit = commits[commits.length - 1];
    if (lastCommit?.sha !== prHeadSha) {
      return { reused: false, reason: 'commit-list-head-mismatch' };
    }
    for (const entry of commits) {
      if (
        !SHA_RE.test(entry?.sha ?? '') ||
        entry?.commit?.verification?.verified !== true ||
        entry?.commit?.verification?.reason !== 'valid' ||
        entry?.commit?.author?.email !== SIGNER_EMAIL ||
        entry?.commit?.committer?.email !== SIGNER_EMAIL ||
        entry?.author?.login !== SIGNER_LOGIN
      ) {
        return { reused: false, reason: 'unverified-commit' };
      }
    }

    const [owner, name] = CANONICAL_REPO.split('/');
    const commitAliases = commits
      .map(
        (entry, index) =>
          `c${index}: object(oid: "${entry.sha}") { ... on Commit { signature { isValid signer { login } } } }`
      )
      .join(' ');
    const gql = await fetchGraphql(
      graphqlUrl(apiBase),
      token,
      fetchImpl,
      `query { repository(owner: "${owner}", name: "${name}") { ${commitAliases} } }`
    );
    const repoNode = gql?.data?.repository;
    if (!repoNode || Array.isArray(gql?.errors)) {
      return { reused: false, reason: 'api-error' };
    }
    for (let index = 0; index < commits.length; index += 1) {
      const sig = repoNode[`c${index}`]?.signature;
      if (sig?.isValid !== true || sig?.signer?.login !== SIGNER_LOGIN) {
        return { reused: false, reason: 'unverified-graphql-signer' };
      }
    }

    const headMessage =
      typeof lastCommit.commit?.message === 'string' ? lastCommit.commit.message : '';
    const trailers = [...headMessage.matchAll(TRAILER_RE)];
    if (trailers.length !== 1) {
      return { reused: false, reason: 'invalid-trailer-count' };
    }
    const [, trailerBase, , rawScopes] = trailers[0];
    const trailerScopes = new Set(rawScopes.split(',').filter(Boolean));
    if (trailerScopes.size === 0) {
      return { reused: false, reason: 'empty-trailer-scopes' };
    }

    const prCompare = await fetchJson(
      `${repoBase}/compare/${pr.base.sha}...${prHeadSha}`,
      token,
      fetchImpl
    );
    if (!prCompare) return { reused: false, reason: 'api-error' };
    if (
      (prCompare.status !== 'ahead' && prCompare.status !== 'diverged') ||
      typeof prCompare.ahead_by !== 'number' ||
      prCompare.ahead_by <= 0
    ) {
      return { reused: false, reason: 'invalid-pr-compare-status' };
    }
    if (prCompare.merge_base_commit?.sha !== trailerBase) {
      return { reused: false, reason: 'trailer-base-mismatch' };
    }

    const mainCompare = await fetchJson(
      `${repoBase}/compare/${trailerBase}...main`,
      token,
      fetchImpl
    );
    if (!mainCompare) return { reused: false, reason: 'api-error' };
    if (
      (mainCompare.status !== 'ahead' && mainCompare.status !== 'identical') ||
      typeof mainCompare.ahead_by !== 'number' ||
      mainCompare.ahead_by > MAX_MAIN_AHEAD_COMMITS
    ) {
      return { reused: false, reason: 'stale-trailer-base' };
    }

    const filesResult = await fetchAllPrFiles(
      repoBase,
      prNumberText,
      pr.changed_files,
      token,
      fetchImpl
    );
    if (!filesResult.ok) return { reused: false, reason: filesResult.reason };
    const { changedFiles } = filesResult;

    const filters = filtersLoader();
    for (const filterName of [...FAIL_CLOSED_FILTERS, ...WORKSPACE_FILTERS.map(([n]) => n)]) {
      if (!Array.isArray(filters?.[filterName]) || filters[filterName].length === 0) {
        return { reused: false, reason: 'missing-filter-definition' };
      }
    }

    let hasNonDocsFile = false;
    const filterRequiredDirs = new Set();
    for (const file of changedFiles) {
      for (const filterName of FAIL_CLOSED_FILTERS) {
        if (filters[filterName].some(pattern => matchesFilterPattern(file, pattern))) {
          return { reused: false, reason: `filter-gated-path:${filterName}` };
        }
      }
      if (isSensitivePath(file)) {
        return { reused: false, reason: 'sensitive-path' };
      }
      for (const [filterName, workspaceDir] of WORKSPACE_FILTERS) {
        if (filters[filterName].some(pattern => matchesFilterPattern(file, pattern))) {
          filterRequiredDirs.add(workspaceDir);
        }
      }
      if (!isDocsOnlyFile(file)) hasNonDocsFile = true;
    }
    if (!hasNonDocsFile) {
      return { reused: false, reason: 'no-required-scopes' };
    }

    const localBase = localPrBase(prHeadSha);
    if (!SHA_RE.test(localBase)) {
      return { reused: false, reason: 'invalid-local-merge-head' };
    }
    const affected = detectAffected(localBase);
    if (
      !affected ||
      affected.base_valid !== true ||
      affected.full === true ||
      (Array.isArray(affected.full_checks) && affected.full_checks.length > 0)
    ) {
      return { reused: false, reason: 'affected-full-or-invalid' };
    }
    const directDirs = new Set([
      ...(Array.isArray(affected.dirs) ? affected.dirs : []),
      ...filterRequiredDirs,
    ]);
    const testOnlyDirs = new Set(
      Array.isArray(affected.test_only_dirs) ? affected.test_only_dirs : []
    );
    if (directDirs.size === 0 && testOnlyDirs.size === 0) {
      return { reused: false, reason: 'no-affected-workspaces' };
    }

    const requiredScopes = new Set(STATIC_SCOPES);
    for (const dir of directDirs) {
      if (!Object.hasOwn(WORKSPACE_SCOPES, dir)) {
        return { reused: false, reason: `uncovered-affected-workspace:${dir}` };
      }
      for (const scope of WORKSPACE_SCOPES[dir]) requiredScopes.add(scope);
    }
    for (const dir of testOnlyDirs) {
      if (Object.hasOwn(WORKSPACE_SCOPES, dir)) {
        for (const scope of WORKSPACE_SCOPES[dir]) requiredScopes.add(scope);
      } else if (Object.hasOwn(TEST_ONLY_WORKSPACE_SCOPES, dir)) {
        for (const scope of TEST_ONLY_WORKSPACE_SCOPES[dir]) requiredScopes.add(scope);
      } else {
        return { reused: false, reason: `uncovered-affected-workspace:${dir}` };
      }
    }

    for (const scope of requiredScopes) {
      if (!trailerScopes.has(scope)) {
        return { reused: false, reason: 'missing-required-scope' };
      }
    }

    return {
      reused: true,
      reason: 'verified-kwf-receipt',
      baseSha: trailerBase,
      scopes: [...trailerScopes],
    };
  } catch {
    return { reused: false, reason: 'api-error' };
  }
}

if (import.meta.main) {
  let result;
  try {
    result = await verifyKwfReceipt();
  } catch {
    result = { reused: false, reason: 'unexpected-error' };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
