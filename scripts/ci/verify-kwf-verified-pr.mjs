#!/usr/bin/env node

const CANONICAL_REPO = 'Kilo-Org/cloud';
const PUBLISHER_LOGIN = 'kilo-kwf-publisher[bot]';
const SIGNER_LOGIN = 'iscekic';
const SHA_RE = /^[0-9a-f]{40}$/;
const TRAILER_RE = /^Kwf-Verified: v1 base=([0-9a-f]{40}) patch=([0-9a-f]{12,40}) scopes=([^\s,]+(?:,[^\s,]+)*)$/gm;
const SCOPE_RE = /^[A-Za-z0-9@._:/#-]+$/;
const REQUEST_TIMEOUT_MS = 15_000;

function requestHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kilo-ci-kwf-verified-pr',
  };
}

async function fetchCommit(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: requestHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response?.ok) return null;
  return response.json();
}

function parseTrailer(message) {
  if (typeof message !== 'string') return { ok: false, reason: 'invalid-trailer' };
  const trailers = [...message.matchAll(TRAILER_RE)];
  if (trailers.length !== 1) {
    return { ok: false, reason: trailers.length === 0 ? 'missing-trailer' : 'invalid-trailer' };
  }
  const [, baseSha, patchSha, rawScopes] = trailers[0];
  const scopes = rawScopes.split(',');
  if (scopes.length === 0 || scopes.some(scope => !SCOPE_RE.test(scope))) {
    return { ok: false, reason: 'invalid-trailer' };
  }
  return { ok: true, baseSha, patchSha, scopes: [...new Set(scopes)] };
}

/**
 * Verify a canonical `pull_request` on `Kilo-Org/cloud` authored by
 * `kilo-kwf-publisher[bot]` whose head commit carries a valid GPG-signed
 * `Kwf-Verified:` trailer.
 *
 * Returns `{ verified: true, scopes, ... }` only when GitHub confirms the
 * commit signature, the signer is trusted, the trailer is well formed, and its
 * `base` matches `PR_BASE_SHA` exactly. Any other event (`merge_group`, `push`),
 * repo, author, missing token, API failure, signature mismatch, malformed
 * trailer, or stale base fails closed to `{ verified: false, scopes: [], reason }`.
 */
export async function verifyKwfVerifiedPr(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '',
    prAuthorLogin = process.env.PR_AUTHOR_LOGIN ?? '',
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
  if (!SHA_RE.test(prHeadSha)) {
    return { verified: false, scopes: [], reason: 'invalid-head-sha' };
  }
  if (!SHA_RE.test(prBaseSha)) {
    return { verified: false, scopes: [], reason: 'invalid-base-sha' };
  }

  const base = String(apiBase).replace(/\/+$/, '');
  let commit;
  try {
    commit = await fetchCommit(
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
  if (commit.commit?.verification?.verified !== true) {
    return { verified: false, scopes: [], reason: 'unverified-signature' };
  }
  const signerTrusted =
    commit.author?.login === SIGNER_LOGIN || commit.committer?.login === SIGNER_LOGIN;
  if (!signerTrusted) {
    return { verified: false, scopes: [], reason: 'untrusted-signer' };
  }

  const trailer = parseTrailer(commit.commit?.message);
  if (!trailer.ok) {
    return { verified: false, scopes: [], reason: trailer.reason };
  }
  if (trailer.baseSha !== prBaseSha) {
    return { verified: false, scopes: [], reason: 'base-mismatch' };
  }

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
