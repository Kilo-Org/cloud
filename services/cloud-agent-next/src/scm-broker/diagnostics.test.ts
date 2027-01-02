import { describe, expect, it } from 'vitest';
import {
  GITHUB_CAPABILITY_HOSTS,
  SCM_HOST_TARGETS,
  STANDARD_SCM_HOSTS,
} from '@kilocode/worker-utils/scm-capability-contract';
import { classifyScmTarget } from './diagnostics.js';

describe('classifyScmTarget', () => {
  it('preserves the existing host classifications', () => {
    expect(classifyScmTarget(new URL('https://api.github.com/graphql'))).toBe('github-api');
    expect(classifyScmTarget(new URL('https://github.com/acme/repo'))).toBe('github-git');
    expect(classifyScmTarget(new URL('https://gitlab.com/acme/repo'))).toBe('gitlab');
    expect(classifyScmTarget(new URL('https://bitbucket.org/acme/repo'))).toBe('bitbucket');
    expect(classifyScmTarget(new URL('https://example.com/repo'))).toBe('other');
  });

  it('classifies every canonical SCM capability host as its contract target', () => {
    for (const [host, target] of Object.entries(SCM_HOST_TARGETS)) {
      expect(classifyScmTarget(new URL(`https://${host}/path`))).toBe(target);
    }
    expect(classifyScmTarget(new URL('https://uploads.github.com/path'))).toBe('github-api');
    expect(classifyScmTarget(new URL('https://npm.pkg.github.com/path'))).toBe('github-api');
    expect(classifyScmTarget(new URL('https://api.bitbucket.org/path'))).toBe('bitbucket');
  });

  it('keeps the canonical host lists stable', () => {
    expect(GITHUB_CAPABILITY_HOSTS).toEqual([
      'api.github.com',
      'github.com',
      'uploads.github.com',
      'npm.pkg.github.com',
    ]);
    expect(STANDARD_SCM_HOSTS).toEqual([
      'api.bitbucket.org',
      'api.github.com',
      'bitbucket.org',
      'github.com',
      'gitlab.com',
      'npm.pkg.github.com',
      'uploads.github.com',
    ]);
    expect(Object.isFrozen(STANDARD_SCM_HOSTS)).toBe(true);
  });
});
