import { describe, expect, it } from 'vitest';
import {
  decodePathnameIteratively,
  normalizeSafePathname,
  parseGitHubCapabilityRequest,
  validateLegacyGitHubRequest,
} from './github-legacy-policy.js';

const repository = { owner: 'acme', repo: 'repo', source: 'user' } as const;

describe('legacy numeric GitHub repository paths', () => {
  it.each([
    ['GET', 'https://api.github.com/repositories/101', 101],
    ['GET', 'https://api.github.com/repositories/101/pulls?page=2', 101],
    ['PUT', 'https://api.github.com/repositories/101/pulls/42/merge', 101],
    ['DELETE', 'https://api.github.com/repositories/101/labels/kind%2Fbug', 101],
  ])('binds %s %s to repository ID %s for redemption', (method, url, repositoryId) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({
      failure: null,
      credential: 'pinned',
      repositoryId,
    });
    expect(validateLegacyGitHubRequest(method, url, { ...repository, repositoryId: 101 })).toEqual({
      failure: null,
      credential: 'pinned',
      repositoryId,
    });
  });
  it('rejects a numeric ID that differs from the sealed repository ID', () => {
    expect(
      validateLegacyGitHubRequest('GET', 'https://api.github.com/repositories/202/pulls', {
        ...repository,
        repositoryId: 101,
      })
    ).toEqual({ failure: 'repository_mismatch' });
  });
  it.each([
    'https://api.github.com/repositories/101/../202/pulls',
    'https://api.github.com/repositories/101/%2e%2e/202/pulls',
  ])('resolves dot segments before binding the numeric ID: %s', url => {
    expect(validateLegacyGitHubRequest('GET', url, { ...repository, repositoryId: 101 })).toEqual({
      failure: 'repository_mismatch',
    });
  });
  it.each([
    ['GET', 'https://api.github.com/repositories/0/pulls', 'repository_mismatch'],
    ['GET', 'https://api.github.com/repositories/0101/pulls', 'repository_mismatch'],
    ['GET', 'https://api.github.com/repositories/abc/pulls', 'repository_mismatch'],
    ['GET', 'https://api.github.com/repositories//pulls', 'repository_mismatch'],
    [
      'GET',
      'https://api.github.com/repositories/99999999999999999999/pulls',
      'repository_mismatch',
    ],
    ['GET', 'https://api.github.com/repositories/%31%30%31/pulls', 'repository_mismatch'],
    ['GET', 'https://api.github.com/repositories/101%2fpulls', 'repository_mismatch'],
    ['POST', 'https://api.github.com/repositories/101/hooks', 'invalid_upstream_request'],
  ])('rejects %s %s', (method, url, failure) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({ failure });
  });
});

describe('frozen legacy GitHub request policy', () => {
  it.each([
    [
      'GET',
      'https://uploads.github.com/user-attachments/assets?repository_id=1145038391',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?content_type=image%2Fpng&name=screenshot.png',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=1145038391&repository_id=1145038391',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=1145038391&name=x;repository_id=42',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=0',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=01',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=-1',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=1.0',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=1e3',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets?repository_id=9007199254740992',
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments/assets/extra?repository_id=1145038391',
      'repository_mismatch',
    ],
    [
      'POST',
      'https://uploads.github.com/user-attachments?repository_id=1145038391',
      'repository_mismatch',
    ],
    [
      'POST',
      'https://api.github.com/user-attachments/assets?repository_id=1145038391',
      'repository_mismatch',
    ],
    [
      'POST',
      'https://uploads.github.com.evil.example/user-attachments/assets?repository_id=1145038391',
      'upstream_host_not_allowed',
    ],
  ])('rejects attachment shape %s %s', (method, url, failure) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({ failure });
  });
  it.each([
    ['GET', 'https://api.github.com/repos/acme/other/pulls/42', 'repository_mismatch'],
    ['GET', 'https://api.github.com/user/repos', 'repository_mismatch'],
    ['GET', 'https://api.github.com/graphql', 'invalid_upstream_request'],
    ['OPTIONS', 'https://api.github.com/repos/acme/repo/pulls/42', 'invalid_upstream_request'],
    [
      'POST',
      'https://uploads.github.com/repos/acme/other/releases/1/assets?name=asset.zip',
      'repository_mismatch',
    ],
    ['GET', 'https://npm.pkg.github.com/@other%2fdesign', 'repository_mismatch'],
    ['POST', 'https://npm.pkg.github.com/@acme%2fdesign', 'invalid_upstream_request'],
    ['GET', 'https://github.com/acme/other/issues', 'repository_mismatch'],
    ['GET', 'https://github.com/acme/other.git/archive/main.tar.gz', 'repository_mismatch'],
    ['GET', 'https://api.github.com/repos/acme/repo/files/..%2f..%2fother', 'invalid_upstream_url'],
    [
      'DELETE',
      'https://api.github.com/repos/acme/other/issues/42/comments/1',
      'repository_mismatch',
    ],
    ['GET', 'https://github.com/acme/repo2/archive/main.tar.gz', 'repository_mismatch'],
  ])('retains the repository boundary for %s %s', (method, url, failure) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({ failure });
  });
  it.each([
    ['GET', 'https://api.github.com/repos/acme/repo'],
    ['HEAD', 'https://api.github.com/user'],
    ['POST', 'https://api.github.com/graphql'],
    ['PUT', 'https://api.github.com/repos/acme/repo/pulls/42/merge'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/labels/bug'],
    ['POST', 'https://uploads.github.com/repos/acme/repo/releases/1/assets?name=asset.zip'],
    ['GET', 'https://npm.pkg.github.com/@acme%2fdesign'],
    ['HEAD', 'https://npm.pkg.github.com/@acme/design'],
    ['GET', 'https://npm.pkg.github.com/download/@acme/design/1/asset'],
    ['GET', 'https://github.com/acme/repo/info/refs?service=git-upload-pack'],
    ['GET', 'https://github.com/acme/repo.git/info/refs?service=git-receive-pack'],
    ['POST', 'https://github.com/acme/repo.git/git-receive-pack'],
    ['POST', 'https://github.com/acme/repo.git/git-upload-pack'],
    ['POST', 'https://github.com/acme/repo.git/info/lfs/objects/batch'],
    ['GET', 'https://github.com/acme/repo.git/info/lfs/locks?cursor=next'],
    ['POST', 'https://github.com/acme/repo.git/info/lfs/locks'],
    ['POST', 'https://github.com/acme/repo.git/info/lfs/locks/verify'],
    ['POST', 'https://github.com/acme/repo.git/info/lfs/locks/42/unlock'],
  ])('preserves the recorded credential for %s %s', (method, url) => {
    const parsed = new URL(url);
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({
      failure: null,
      credential: 'pinned',
      ...(parsed.hostname === 'api.github.com' && parsed.pathname === '/graphql'
        ? { isGraphql: true, requiresScopedExchange: true }
        : {}),
      ...(parsed.hostname === 'npm.pkg.github.com' ? { requiresScopedExchange: true } : {}),
    });
  });
  it('requires a user credential and authoritative repository ID for an attachment', () => {
    const url = 'https://uploads.github.com/user-attachments/assets?repository_id=1145038391';
    expect(validateLegacyGitHubRequest('POST', url, repository)).toEqual({
      failure: null,
      credential: 'user',
      repositoryId: 1145038391,
      requiresScopedExchange: true,
    });
    expect(
      validateLegacyGitHubRequest('POST', url, { ...repository, permissionScope: 'repository' })
    ).toEqual({ failure: 'invalid_upstream_request' });
    // Installation-source capabilities must never escalate to a personal user OAuth token.
    expect(
      validateLegacyGitHubRequest('POST', url, { ...repository, source: 'installation' })
    ).toEqual({
      failure: 'invalid_upstream_request',
    });
    expect(
      validateLegacyGitHubRequest('POST', url, {
        ...repository,
        source: 'installation',
        permissionScope: 'repository',
      })
    ).toEqual({ failure: 'invalid_upstream_request' });
    expect(
      validateLegacyGitHubRequest('POST', url, { owner: repository.owner, repo: repository.repo })
    ).toEqual({ failure: 'invalid_upstream_request' });
  });
  it.each([
    ['GET', 'https://github.com/public/other.git/info/refs?service=git-upload-pack'],
    ['POST', 'https://github.com/public/other.git/git-upload-pack'],
    ['GET', 'https://github.com/public/other.git/info/lfs/locks'],
  ])('keeps foreign Git requests anonymous for %s %s', (method, url) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({
      failure: null,
      credential: 'none',
    });
  });
  it.each([
    ['not a URL', 'invalid_upstream_url'],
    ['http://api.github.com/repos/acme/repo', 'invalid_upstream_url'],
    ['https://user:password@api.github.com/repos/acme/repo', 'invalid_upstream_url'],
    ['https://api.github.com/repos/acme/repo#fragment', 'invalid_upstream_url'],
    ['https://api.github.com:444/repos/acme/repo', 'upstream_host_not_allowed'],
    ['https://api.github.com/repos/acme/repo/%GG', 'invalid_upstream_url'],
    ['https://api.github.com/repos/acme/repo/%252e%252e%252fother', 'invalid_upstream_url'],
    ['https://api.github.com/repos/acme/repo/%5cother', 'invalid_upstream_url'],
    ['https://api.github.com/repos/acme/repo/%2525252fother', 'invalid_upstream_url'],
  ])('rejects malformed transport %s', (url, failure) => {
    expect(validateLegacyGitHubRequest('GET', url, repository)).toEqual({ failure });
  });
  it.each([
    ['POST', 'https://api.github.com/repos/acme/repo/pulls'],
    ['POST', 'https://api.github.com/repos/acme/repo/pulls/42/reviews'],
    ['POST', 'https://api.github.com/repos/acme/repo/pulls/42/comments'],
    ['POST', 'https://api.github.com/repos/acme/repo/pulls/42/comments/7/replies'],
    ['POST', 'https://api.github.com/repos/acme/repo/pulls/42/requested_reviewers'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/pulls/42'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/pulls/comments/9'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/pulls/comments/9'],
    ['POST', 'https://api.github.com/repos/acme/repo/pulls/42/reviews/7/events'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/pulls/42/reviews/7'],
    ['POST', 'https://api.github.com/repos/acme/repo/pulls/comments/9/reactions'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/pulls/comments/9/reactions/5'],
    ['PUT', 'https://api.github.com/repos/acme/repo/pulls/42/merge'],
    ['POST', 'https://api.github.com/repos/acme/repo/issues'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/issues/7'],
    ['POST', 'https://api.github.com/repos/acme/repo/issues/7/comments'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/issues/comments/9'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/issues/comments/9'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/issues/7/assignees'],
    ['POST', 'https://api.github.com/repos/acme/repo/issues/7/assignees'],
    ['POST', 'https://api.github.com/repos/acme/repo/issues/7/reactions'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/issues/7/reactions/5'],
    ['POST', 'https://api.github.com/repos/acme/repo/issues/comments/9/reactions'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/issues/comments/9/reactions/5'],
    ['POST', 'https://api.github.com/repos/acme/repo/issues/7/labels'],
    ['PUT', 'https://api.github.com/repos/acme/repo/issues/7/labels'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/issues/7/labels/bug'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/labels/kind%2Fbug'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/labels/kind%2Fbug'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/issues/7/labels/kind%2Fbug'],
    ['POST', 'https://api.github.com/repos/acme/repo/labels'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/labels/bug'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/labels/bug'],
    ['POST', 'https://api.github.com/repos/acme/repo/git/refs'],
    ['POST', 'https://api.github.com/repos/acme/repo/git/blobs'],
    ['POST', 'https://api.github.com/repos/acme/repo/git/trees'],
    ['POST', 'https://api.github.com/repos/acme/repo/git/commits'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/git/refs/heads/main'],
    ['POST', 'https://api.github.com/repos/acme/repo/merges'],
    ['PUT', 'https://api.github.com/repos/acme/repo/contents/docs/a.md'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/contents/docs/a.md'],
    ['POST', 'https://api.github.com/repos/acme/repo/releases'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/releases/1'],
    ['DELETE', 'https://api.github.com/repos/acme/repo/releases/assets/9'],
    ['POST', 'https://uploads.github.com/repos/acme/repo/releases/1/assets?name=asset.zip'],
    ['DELETE', 'https://uploads.github.com/repos/acme/repo/releases/assets/9'],
  ])('allows the repository write %s %s', (method, url) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({
      failure: null,
      credential: 'pinned',
    });
  });

  it.each([
    ['POST', 'https://api.github.com/repos/acme/repo/hooks'],
    ['PATCH', 'https://api.github.com/repos/acme/repo'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/hooks/1'],
    ['PUT', 'https://api.github.com/repos/acme/repo/actions/permissions'],
    ['PUT', 'https://api.github.com/repos/acme/repo/actions/secrets/DEPLOY_TOKEN'],
    ['POST', 'https://api.github.com/repos/acme/repo/actions/workflows/ci.yml/dispatches'],
    ['POST', 'https://api.github.com/repos/acme/repo/actions/runs/9/rerun'],
    ['PUT', 'https://api.github.com/repos/acme/repo/environments/production'],
    ['PUT', 'https://api.github.com/repos/acme/repo/branches/main/protection'],
    ['PUT', 'https://api.github.com/repos/acme/repo/collaborators/other'],
    ['POST', 'https://api.github.com/repos/acme/repo/keys'],
    ['POST', 'https://api.github.com/repos/acme/repo/transfer'],
    ['POST', 'https://api.github.com/repos/acme/repo/pages'],
    ['PUT', 'https://api.github.com/repos/acme/repo/vulnerability-alerts'],
    ['PUT', 'https://api.github.com/repos/acme/repo/properties/values'],
    ['DELETE', 'https://api.github.com/repos/acme/repo'],
    ['PUT', 'https://uploads.github.com/repos/acme/repo/releases/1/assets'],
    ['POST', 'https://uploads.github.com/repos/acme/repo/hooks'],
    ['DELETE', 'https://uploads.github.com/repos/acme/repo'],
  ])('rejects repository administration %s %s', (method, url) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({
      failure: 'invalid_upstream_request',
    });
  });

  it.each([
    [
      'PATCH',
      'https://api.github.com/repos/acme/repo/labels/..%2F..%2Fhooks',
      'invalid_upstream_url',
    ],
    ['DELETE', 'https://api.github.com/repos/acme/repo/labels/%2e%2e', 'invalid_upstream_request'],
    [
      'DELETE',
      'https://api.github.com/repos/acme/repo/issues/7/labels/..%2f..%2f..%2fsettings',
      'invalid_upstream_url',
    ],
    [
      'PATCH',
      'https://api.github.com/repos/acme/repo/labels/kind%2F..%2F..%2Fcollaborators',
      'invalid_upstream_url',
    ],
    ['DELETE', 'https://api.github.com/repos/acme/repo/labels/%252e%252e', 'invalid_upstream_url'],
  ])('rejects traversal in label names %s %s', (method, url, failure) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({ failure });
  });

  it.each([
    ['GET', 'https://api.github.com/repos/acme/repo'],
    ['HEAD', 'https://api.github.com/repos/acme/repo/languages'],
    ['GET', 'https://api.github.com/repos/acme/repo/topics'],
    ['GET', 'https://api.github.com/repos/acme/repo/license'],
    ['GET', 'https://api.github.com/repos/acme/repo/readme'],
    ['GET', 'https://api.github.com/repos/acme/repo/contents/docs/a.md'],
    ['GET', 'https://api.github.com/repos/acme/repo/branches/main'],
    ['GET', 'https://api.github.com/repos/acme/repo/tags'],
    ['GET', 'https://api.github.com/repos/acme/repo/tarball/main'],
    ['GET', 'https://api.github.com/repos/acme/repo/zipball/main'],
    ['GET', 'https://api.github.com/repos/acme/repo/releases'],
    ['GET', 'https://api.github.com/repos/acme/repo/releases/1'],
    ['GET', 'https://api.github.com/repos/acme/repo/releases/1/assets'],
    ['GET', 'https://api.github.com/repos/acme/repo/commits/abc123'],
    ['HEAD', 'https://api.github.com/repos/acme/repo/commits/abc123/statuses'],
    ['GET', 'https://api.github.com/repos/acme/repo/statuses/abc123'],
    ['GET', 'https://api.github.com/repos/acme/repo/compare/main...feat'],
    ['GET', 'https://api.github.com/repos/acme/repo/git/refs/heads/main'],
    ['GET', 'https://api.github.com/repos/acme/repo/git/commits/abc123'],
    ['GET', 'https://api.github.com/repos/acme/repo/git/blobs/abc123'],
    ['GET', 'https://api.github.com/repos/acme/repo/git/trees/abc123'],
    ['GET', 'https://api.github.com/repos/acme/repo/pulls/42'],
    ['GET', 'https://api.github.com/repos/acme/repo/pulls/42/files'],
    ['GET', 'https://api.github.com/repos/acme/repo/issues/7/comments'],
    ['GET', 'https://api.github.com/repos/acme/repo/labels'],
    ['GET', 'https://api.github.com/repos/acme/repo/labels/kind%2Fbug'],
    ['GET', 'https://api.github.com/repos/acme/repo/issues/7/labels/kind%2Fbug'],
    ['GET', 'https://api.github.com/repos/acme/repo/milestones/3'],
    ['GET', 'https://api.github.com/repos/acme/repo/assignees'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/workflows'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/workflows/ci.yml/runs'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/runs/9/jobs'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/runs/9/artifacts'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/artifacts/4'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/caches'],
    ['GET', 'https://api.github.com/repos/acme/repo/check-runs/11'],
    ['GET', 'https://api.github.com/repos/acme/repo/check-suites/12'],
    ['GET', 'https://uploads.github.com/repos/acme/repo/releases/1/assets'],
    ['HEAD', 'https://uploads.github.com/repos/acme/repo/releases/assets/9'],
  ])('allows repository read %s %s within the session ceiling', (method, url) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({
      failure: null,
      credential: 'pinned',
    });
  });

  it.each([
    ['GET', 'https://api.github.com/repos/acme/repo/actions/secrets'],
    ['HEAD', 'https://api.github.com/repos/acme/repo/actions/secrets/DEPLOY_TOKEN'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/variables'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/permissions'],
    ['GET', 'https://api.github.com/repos/acme/repo/actions/runners'],
    ['GET', 'https://api.github.com/repos/acme/repo/dependabot/secrets'],
    ['GET', 'https://api.github.com/repos/acme/repo/dependabot/alerts'],
    ['GET', 'https://api.github.com/repos/acme/repo/codespaces/secrets'],
    ['GET', 'https://api.github.com/repos/acme/repo/environments'],
    ['GET', 'https://api.github.com/repos/acme/repo/environments/production'],
    ['GET', 'https://api.github.com/repos/acme/repo/hooks'],
    ['HEAD', 'https://api.github.com/repos/acme/repo/hooks/1'],
    ['GET', 'https://api.github.com/repos/acme/repo/keys'],
    ['GET', 'https://api.github.com/repos/acme/repo/collaborators'],
    ['GET', 'https://api.github.com/repos/acme/repo/collaborators/other'],
    ['GET', 'https://api.github.com/repos/acme/repo/invitations'],
    ['GET', 'https://api.github.com/repos/acme/repo/branches/main/protection'],
    ['GET', 'https://api.github.com/repos/acme/repo/branches/main%2Fprotection'],
    ['GET', 'https://api.github.com/repos/acme/repo/tags/protection'],
    ['HEAD', 'https://api.github.com/repos/acme/repo/tags/protection'],
    ['GET', 'https://api.github.com/repos/acme/repo/rulesets'],
    ['GET', 'https://api.github.com/repos/acme/repo/code-scanning/alerts'],
    ['GET', 'https://api.github.com/repos/acme/repo/secret-scanning/alerts'],
    ['GET', 'https://api.github.com/repos/acme/repo/security-advisories'],
    ['GET', 'https://api.github.com/repos/acme/repo/vulnerability-alerts'],
    ['GET', 'https://api.github.com/repos/acme/repo/deployments'],
    ['GET', 'https://api.github.com/repos/acme/repo/pages'],
    ['GET', 'https://api.github.com/repos/acme/repo/properties/values'],
    ['GET', 'https://api.github.com/repos/acme/repo/autolinks'],
    ['GET', 'https://uploads.github.com/repos/acme/repo/releases'],
    ['GET', 'https://uploads.github.com/repos/acme/repo/hooks'],
  ])('rejects sensitive repository read %s %s outside the ceiling', (method, url) => {
    expect(validateLegacyGitHubRequest(method, url, repository)).toEqual({
      failure: 'invalid_upstream_request',
    });
  });

  it('canonicalizes the method and decoded repository path', () => {
    const parsed = parseGitHubCapabilityRequest(
      'post',
      'https://api.github.com/repos/Acme%252fRepo/pulls'
    );
    expect(parsed.failure).toBeNull();
    expect(parsed.request).toMatchObject({ method: 'POST', path: '/repos/acme/repo/pulls' });
    expect(decodePathnameIteratively('/acme%252frepo')).toBe('/acme/repo');
    expect(decodePathnameIteratively('/acme%2525252frepo')).toBeNull();
    expect(decodePathnameIteratively('/%GG')).toBeNull();
  });

  it('rejects decoded backslashes and dot segments after iterative decoding', () => {
    expect(normalizeSafePathname('/acme%252frepo')).toBe('/acme/repo');
    expect(normalizeSafePathname('/acme%5crepo')).toBeNull();
    expect(normalizeSafePathname('/acme/%252e%252e/repo')).toBeNull();
    expect(normalizeSafePathname('/acme/%2525252frepo')).toBeNull();
    expect(normalizeSafePathname('/%GG')).toBeNull();
  });
});
