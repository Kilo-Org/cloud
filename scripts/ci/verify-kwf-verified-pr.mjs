#!/usr/bin/env node

import { FAIL_CLOSED_FILTERS, isSensitivePath } from './sensitive-paths.mjs';

const CANONICAL_REPO = 'Kilo-Org/cloud';
const PUBLISHER_LOGIN = 'kilo-kwf-publisher[bot]';
const SIGNER_LOGIN = 'iscekic';
const SHA_RE = /^[0-9a-f]{40}$/;
const TRAILER_RE =
  /^Kwf-Verified: v1 base=([0-9a-f]{40}) patch=([0-9a-f]{12,40}) scopes=([^\s,]+(?:,[^\s,]+)*)$/;
const TRAILER_LINE_RE = /^[A-Za-z0-9-]+: \S/;
const SCOPE_RE = /^[A-Za-z0-9@._:/#-]+$/;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PR_FILES = 300;

function requestHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kilo-ci-kwf-verified-pr',
  };
}

function graphqlUrl(apiBase) {
  const base = String(apiBase).replace(/\/+$/, '');
  return base.endsWith('/api/v3')
    ? `${base.slice(0, -'/api/v3'.length)}/api/graphql`
    : `${base}/graphql`;
}

async function fetchJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: requestHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response?.ok) return null;
  return response.json();
}

async function fetchGraphql(url, token, fetchImpl, query) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { ...requestHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response?.ok) return null;
  return response.json();
}

function finalTrailerParagraph(message) {
  if (typeof message !== 'string') return null;
  const normalized = message.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  if (normalized.length === 0) return null;
  const lines = normalized.split('\n');
  let start = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim() === '') {
      start = index + 1;
      break;
    }
  }
  const block = lines.slice(start);
  return block.length > 0 ? block : null;
}

function parseTrailer(message) {
  const block = finalTrailerParagraph(message);
  if (!block) return { ok: false, reason: 'missing-trailer' };
  const matched = block.filter(line => line.startsWith('Kwf-Verified:'));
  if (matched.length === 0) return { ok: false, reason: 'missing-trailer' };
  if (matched.length !== 1) return { ok: false, reason: 'invalid-trailer' };
  if (block.some(line => !TRAILER_LINE_RE.test(line))) {
    return { ok: false, reason: 'invalid-trailer' };
  }
  const match = TRAILER_RE.exec(matched[0]);
  if (!match) return { ok: false, reason: 'invalid-trailer' };
  const [, baseSha, patchSha, rawScopes] = match;
  const scopes = rawScopes.split(',');
  if (scopes.length === 0 || scopes.some(scope => !SCOPE_RE.test(scope))) {
    return { ok: false, reason: 'invalid-trailer' };
  }
  return { ok: true, baseSha, patchSha, scopes: [...new Set(scopes)] };
}

/**
 * Verify a canonical `pull_request` on `Kilo-Org/cloud` authored by
 * `kilo-kwf-publisher[bot]` whose head commit carries a valid GPG-signed
 * `Kwf-Verified:` trailer in its final trailer paragraph.
 *
 * Returns `{ verified: true, scopes, ... }` only when GitHub confirms the REST
 * commit signature and GraphQL signature state/signer, the trailer is well
 * formed, and its `base` matches the expected merge-parent base SHA. Any other
 * event (`merge_group`, `push`), repo, fork, author, missing token, API
 * failure, signature mismatch, malformed trailer, or stale base fails closed to
 * `{ verified: false, scopes: [], reason }`.
 */
export async function verifyKwfVerifiedPr(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '',
    prAuthorLogin = process.env.PR_AUTHOR_LOGIN ?? '',
    prHeadRepo = process.env.PR_HEAD_REPO ?? '',
    prBaseRef = process.env.PR_BASE_REF ?? '',
    prHeadSha = process.env.PR_HEAD_SHA ?? '',
    prBaseSha = process.env.PR_BASE_SHA ?? '',
    apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
  } = {},
  { fetchImpl = globalThis.fetch } = {}
) {
  if (eventName !== 'pull_request') {
    return { verified: false, scopes: [], reason: 'not-pull-request' };
  }
  if (repository !== CANONICAL_REPO) {
    return { verified: false, scopes: [], reason: 'non-canonical-repo' };
  }
  if (!token) {
    return { verified: false, scopes: [], reason: 'missing-token' };
  }
  if (prAuthorLogin !== PUBLISHER_LOGIN) {
    return { verified: false, scopes: [], reason: 'non-publisher-author' };
  }
  if (prHeadRepo !== CANONICAL_REPO) {
    return { verified: false, scopes: [], reason: 'fork-head-repo' };
  }
  if (prBaseRef !== 'main') {
    return { verified: false, scopes: [], reason: 'non-main-base' };
  }
  if (!SHA_RE.test(prHeadSha)) {
    return { verified: false, scopes: [], reason: 'invalid-head-sha' };
  }
  if (!SHA_RE.test(prBaseSha)) {
    return { verified: false, scopes: [], reason: 'invalid-base-sha' };
  }

  const base = String(apiBase).replace(/\/+$/, '');
  let commit;
  try {
    commit = await fetchJson(
      `${base}/repos/${CANONICAL_REPO}/commits/${prHeadSha}`,
      token,
      fetchImpl
    );
  } catch {
    return { verified: false, scopes: [], reason: 'api-error' };
  }
  if (!commit) return { verified: false, scopes: [], reason: 'api-error' };
  if (commit.sha !== prHeadSha) {
    return { verified: false, scopes: [], reason: 'commit-sha-mismatch' };
  }
  if (
    commit.commit?.verification?.verified !== true ||
    commit.commit?.verification?.reason !== 'valid'
  ) {
    return { verified: false, scopes: [], reason: 'unverified-signature' };
  }

  const [owner, name] = CANONICAL_REPO.split('/');
  let gql;
  try {
    gql = await fetchGraphql(
      graphqlUrl(apiBase),
      token,
      fetchImpl,
      `query { repository(owner: "${owner}", name: "${name}") { object(oid: "${prHeadSha}") { ... on Commit { signature { isValid state signer { login } } } } } }`
    );
  } catch {
    return { verified: false, scopes: [], reason: 'api-error' };
  }
  if (!gql || Array.isArray(gql.errors)) {
    return { verified: false, scopes: [], reason: 'api-error' };
  }
  const signature = gql?.data?.repository?.object?.signature;
  if (
    signature?.isValid !== true ||
    signature?.state !== 'VALID' ||
    signature?.signer?.login !== SIGNER_LOGIN
  ) {
    return { verified: false, scopes: [], reason: 'unverified-signer' };
  }

  const trailer = parseTrailer(commit.commit?.message);
  if (!trailer.ok) {
    return { verified: false, scopes: [], reason: trailer.reason };
  }
  if (trailer.baseSha !== prBaseSha) {
    return { verified: false, scopes: [], reason: 'base-mismatch' };
  }

  // Compare endpoints cap the files list at 300 entries; fail closed at the cap
  // or on any malformed entry instead of trusting a partial file list.
  let compare;
  try {
    compare = await fetchJson(
      `${base}/repos/${CANONICAL_REPO}/compare/${prBaseSha}...${prHeadSha}`,
      token,
      fetchImpl
    );
  } catch {
    return { verified: false, scopes: [], reason: 'api-error' };
  }
  if (!compare) return { verified: false, scopes: [], reason: 'api-error' };
  if (
    (compare.status !== 'ahead' && compare.status !== 'diverged') ||
    typeof compare.ahead_by !== 'number' ||
    compare.ahead_by <= 0
  ) {
    return { verified: false, scopes: [], reason: 'invalid-pr-compare-status' };
  }
  if (!Array.isArray(compare.files)) {
    return { verified: false, scopes: [], reason: 'api-error' };
  }
  if (compare.files.length >= MAX_PR_FILES) {
    return { verified: false, scopes: [], reason: 'too-many-files' };
  }
  const changedFiles = [];
  for (const entry of compare.files) {
    if (typeof entry?.filename !== 'string' || entry.filename.length === 0) {
      return { verified: false, scopes: [], reason: 'api-error' };
    }
    changedFiles.push(entry.filename);
    if (entry.previous_filename !== undefined && entry.previous_filename !== null) {
      if (typeof entry.previous_filename !== 'string' || entry.previous_filename.length === 0) {
        return { verified: false, scopes: [], reason: 'api-error' };
      }
      changedFiles.push(entry.previous_filename);
    }
  }
  // Check every changed file before loading match-path-filters (which pulls
  // repository scripts); sensitive paths exit fail-closed first.
  if (changedFiles.some(isSensitivePath)) {
    return { verified: false, scopes: [], reason: 'sensitive-path' };
  }

  let loadFilters;
  let matchesFilterPattern;
  try {
    ({ loadFilters, matchesFilterPattern } = await import('./match-path-filters.mjs'));
  } catch {
    return { verified: false, scopes: [], reason: 'api-error' };
  }
  const filters = loadFilters();
  for (const filterName of FAIL_CLOSED_FILTERS) {
    if (!Array.isArray(filters?.[filterName]) || filters[filterName].length === 0) {
      return { verified: false, scopes: [], reason: 'missing-filter-definition' };
    }
  }
  for (const file of changedFiles) {
    for (const filterName of FAIL_CLOSED_FILTERS) {
      if (filters[filterName].some(pattern => matchesFilterPattern(file, pattern))) {
        return { verified: false, scopes: [], reason: `filter-gated-path:${filterName}` };
      }
    }
  }

  // patchSha is parsed for format validation and informational logging only.
  return {
    verified: true,
    reason: 'verified-kwf-commit',
    baseSha: trailer.baseSha,
    headSha: prHeadSha,
    patchSha: trailer.patchSha,
    scopes: trailer.scopes,
  };
}

if (import.meta.main) {
  let result;
  try {
    result = await verifyKwfVerifiedPr();
  } catch {
    result = { verified: false, scopes: [], reason: 'unexpected-error' };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
