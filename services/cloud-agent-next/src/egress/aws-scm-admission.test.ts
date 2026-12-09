import { describe, expect, it } from 'vitest';
import { allowPublicScmDownload } from './aws-scm-admission.js';

const download = (method: string, hostname = 'gitlab.com', query = '') => ({
  url: new URL(`https://${hostname}/gitlab-org/cli/-/releases/v1.124.0/downloads/glab.deb${query}`),
  method,
  authorizationClass: 'none' as const,
});

describe('public SCM downloads', () => {
  it.each(['GET', 'HEAD'])(
    'admits a %s without Authorization or Private-Token on a standard SCM host',
    method => {
      expect(allowPublicScmDownload(download(method))).toBe(true);
    }
  );

  it.each([
    ['a write method', { ...download('POST') }],
    ['a caller-owned credential', { ...download('GET'), authorizationClass: 'unmanaged' as const }],
    ['a managed credential', { ...download('GET'), authorizationClass: 'github-managed' as const }],
    ['a non-SCM host', download('GET', 'example.com')],
  ])('refuses %s', (_case, request) => {
    expect(allowPublicScmDownload(request)).toBe(false);
  });

  it.each([
    'private_token',
    'access_token',
    'job_token',
    'feed_token',
    'rss_token',
    'token',
    'PRIVATE_TOKEN',
    'Feed_Token',
  ])('refuses a %s query parameter', name => {
    expect(allowPublicScmDownload(download('GET', 'gitlab.com', `?${name}=synthetic`))).toBe(false);
  });

  it('admits a download with a non-credential query parameter', () => {
    expect(allowPublicScmDownload(download('GET', 'gitlab.com', '?download=1'))).toBe(true);
  });
});
