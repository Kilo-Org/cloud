#!/usr/bin/env node

import { loadFilters, matchesFilterPattern } from './match-path-filters.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;
const TRAILER_RE = /^Kwf-Verified: v1 base=([0-9a-f]{40}) patch=([0-9a-f]{16}) scopes=(\S+)$/gm;
const ROOT_DOCS_RE = /^[^/]+\.mdx?$/i;
const DOCS_TREE_RE = /^(?:docs|\.specs)\//;
const CODE_EXT_RE = /\.(?:ts|tsx|mts|js|mjs|json|yml|yaml)$/;

export const CANONICAL_REPO = 'Kilo-Org/cloud';
export const PUBLISHER_APP_LOGIN = 'kilo-kwf-publisher[bot]';
export const SIGNER_LOGIN = 'iscekic';
export const SIGNER_EMAIL = 'igor@kilocode.ai';
export const MAX_MAIN_AHEAD_COMMITS = 50;
export const MAX_PR_COMMITS = 100;

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_COMPARE_FILES = 300;

const STATIC_SCOPES = ['package.json#format:check', 'package.json#typecheck', 'package.json#lint'];

// Filters in ci-path-filters.json that gate dedicated non-workspace CI jobs
// (wiring, cargo, Playwright mermaid host, dual-Postgres lease, script suites,
// gateway/SDK builds). Any changed path matching one fails closed to full PR CI.
const FAIL_CLOSED_FILTERS = [
  'wiring',
  'mobile_ssh_rust',
  'mobile_diagram_host',
  'sts_db_lease',
  'test_scripts',
  'test_scripts_db',
  'session_sync',
  'harness_sdk',
  'ai_gateway_secure_proxy',
  'ai_gateway',
];

const PREFIX_SCOPES = [
  [
    ['apps/web/'],
    [
      'apps/web/package.json#test',
      'apps/web/package.json#build',
      'package.json#web:dependency-cycle-check',
    ],
  ],
  [['apps/extension/'], ['apps/extension/package.json#test']],
  [['apps/mobile/'], ['apps/mobile/package.json#test']],
  [
    ['services/uts/', 'packages/uts-contracts/'],
    [
      'services/uts/package.json#test:postgres',
      'services/uts/package.json#test',
      'services/uts/package.json#test:migration-gate',
      'services/uts/package.json#test:issuance-receipts',
    ],
  ],
  [['services/sts/', 'packages/sts-contracts/'], ['services/sts/package.json#test']],
  [
    ['services/cloud-agent-next/src/'],
    [
      'services/cloud-agent-next/package.json#test:all',
      'services/cloud-agent-next/package.json#check:duplication',
      'services/cloud-agent-next/package.json#build:wrapper',
      'services/webhook-agent-ingest/package.json#test',
    ],
  ],
  [
    ['services/cloud-agent-next/test/unit/', 'services/cloud-agent-next/wrapper/'],
    [
      'services/cloud-agent-next/package.json#test:all',
      'services/cloud-agent-next/package.json#check:duplication',
      'services/cloud-agent-next/package.json#build:wrapper',
    ],
  ],
];

// Exempt only root markdown files and non-code files inside docs/ or .specs/.
// Markdown inside workspace trees (e.g. runtime templates or Next.js .mdx)
// stays subject to its owning workspace's required scopes.
function isDocsOnlyFile(file) {
  return ROOT_DOCS_RE.test(file) || (DOCS_TREE_RE.test(file) && !CODE_EXT_RE.test(file));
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
  const data = await response.json();
  if (!data || Array.isArray(data.errors)) return null;
  return data;
}

/**
 * Verify a KWF verification receipt on a `pull_request` run.
 *
 * The receipt is the GPG-signed HEAD commit of a PR opened by the pinned
 * publisher app: GitHub must report every PR commit as signature-valid for
 * the pinned signer, and the HEAD commit message must carry exactly one
 * `Kwf-Verified: v1` trailer naming the exact merge base KWF verified
 * against and the test scopes it ran. Fails closed (`{ reused: false,
 * reason }`) on any mismatch, missing token, non-PR event, stale base,
 * uncovered changed path, or API error so every doubt runs full CI.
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
  { fetchImpl = globalThis.fetch } = {}
) {
  try {
    if (eventName !== 'pull_request') {
      return { reused: false, reason: 'not-pull-request' };
    }
    if (repository !== CANONICAL_REPO) {
      return { reused: false, reason: 'not-canonical-repo' };
    }
    if (!token) {
      return { reused: false, reason: 'missing-token' };
    }
    const prNumberText = String(prNumber);
    if (!/^\d+$/.test(prNumberText) || Number(prNumberText) <= 0) {
      return { reused: false, reason: 'invalid-pr-number' };
    }
    if (!SHA_RE.test(prHeadSha)) {
      return { reused: false, reason: 'invalid-pr-head-sha' };
    }
    const repoBase = `${apiBase}/repos/${CANONICAL_REPO}`;

    const pr = await fetchJson(`${repoBase}/pulls/${prNumberText}`, token, fetchImpl);
    if (!pr) return { reused: false, reason: 'api-error' };
    if (
      pr.user?.login !== PUBLISHER_APP_LOGIN ||
      pr.head?.repo?.full_name !== CANONICAL_REPO ||
      pr.head?.sha !== prHeadSha ||
      pr.base?.ref !== 'main' ||
      !SHA_RE.test(pr.base?.sha ?? '')
    ) {
      return { reused: false, reason: 'pr-mismatch' };
    }
    const baseSha = pr.base.sha;

    const commits = await fetchJson(
      `${repoBase}/pulls/${prNumberText}/commits?per_page=100`,
      token,
      fetchImpl
    );
    if (!Array.isArray(commits) || commits.length === 0 || commits.length > MAX_PR_COMMITS) {
      return { reused: false, reason: 'invalid-pr-commits' };
    }
    if (commits[commits.length - 1]?.sha !== prHeadSha) {
      return { reused: false, reason: 'pr-head-mismatch' };
    }
    for (const entry of commits) {
      if (
        !SHA_RE.test(entry?.sha ?? '') ||
        entry.commit?.verification?.verified !== true ||
        entry.commit?.verification?.reason !== 'valid' ||
        entry.commit?.author?.email !== SIGNER_EMAIL ||
        entry.commit?.committer?.email !== SIGNER_EMAIL ||
        entry.author?.login !== SIGNER_LOGIN
      ) {
        return { reused: false, reason: 'unsigned-or-foreign-commit' };
      }
    }

    const [owner, name] = CANONICAL_REPO.split('/');
    const fields = commits
      .map(
        (entry, index) =>
          `c${index}: object(oid: "${entry.sha}") { ... on Commit { signature { isValid signer { login } } } }`
      )
      .join(' ');
    const graphql = await fetchGraphql(
      graphqlUrl(apiBase),
      token,
      fetchImpl,
      `query { repository(owner: "${owner}", name: "${name}") { ${fields} } }`
    );
    const repoNode = graphql?.data?.repository;
    if (!repoNode) return { reused: false, reason: 'api-error' };
    for (let index = 0; index < commits.length; index += 1) {
      const signature = repoNode[`c${index}`]?.signature;
      if (signature?.isValid !== true || signature?.signer?.login !== SIGNER_LOGIN) {
        return { reused: false, reason: 'graphql-signer-mismatch' };
      }
    }

    const headMessage = commits[commits.length - 1]?.commit?.message ?? '';
    const trailers = [...headMessage.matchAll(TRAILER_RE)];
    if (trailers.length !== 1) {
      return { reused: false, reason: 'invalid-trailer' };
    }
    const [, trailerBase, , trailerScopesText] = trailers[0];
    const trailerScopes = new Set(trailerScopesText.split(',').filter(Boolean));

    const prCompare = await fetchJson(
      `${repoBase}/compare/${baseSha}...${prHeadSha}`,
      token,
      fetchImpl
    );
    if (!prCompare) return { reused: false, reason: 'api-error' };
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

    const compareFiles = Array.isArray(prCompare.files) ? prCompare.files : null;
    if (!compareFiles) return { reused: false, reason: 'api-error' };
    if (
      compareFiles.length >= MAX_COMPARE_FILES ||
      (typeof pr.changed_files === 'number' &&
        (pr.changed_files >= MAX_COMPARE_FILES || compareFiles.length < pr.changed_files))
    ) {
      return { reused: false, reason: 'too-many-files' };
    }
    const changedFiles = [];
    for (const file of compareFiles) {
      if (typeof file?.filename === 'string') changedFiles.push(file.filename);
      if (typeof file?.previous_filename === 'string') {
        changedFiles.push(file.previous_filename);
      }
    }

    const filters = loadFilters();
    for (const name of FAIL_CLOSED_FILTERS) {
      if (!Array.isArray(filters[name]) || filters[name].length === 0) {
        return { reused: false, reason: 'missing-filter-definition' };
      }
    }
    const requiredScopes = new Set();
    for (const file of changedFiles) {
      for (const name of FAIL_CLOSED_FILTERS) {
        if (filters[name].some(pattern => matchesFilterPattern(file, pattern))) {
          return { reused: false, reason: `filter-gated-path:${name}` };
        }
      }
      if (isDocsOnlyFile(file)) continue;
      const matched = PREFIX_SCOPES.filter(([prefixes]) =>
        prefixes.some(prefix => file.startsWith(prefix))
      );
      if (matched.length === 0) {
        return { reused: false, reason: 'uncovered-changed-path' };
      }
      for (const [, scopes] of matched) {
        for (const scope of scopes) requiredScopes.add(scope);
      }
      if (CODE_EXT_RE.test(file) && file !== 'package.json' && file !== 'pnpm-workspace.yaml') {
        for (const scope of STATIC_SCOPES) requiredScopes.add(scope);
      }
    }
    if (requiredScopes.size === 0) {
      return { reused: false, reason: 'no-required-scopes' };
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
