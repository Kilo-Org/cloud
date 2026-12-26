import { afterEach, describe, expect, it } from 'vitest';

import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

import {
  clearAllMergePartialSuccess,
  consumeMergePartialSuccess,
  setMergePartialSuccess,
} from './merge-result-banner-store';

const ref: ProviderPrRef = { platform: 'github', owner: 'octocat', repo: 'hello', number: 1 };

afterEach(() => {
  clearAllMergePartialSuccess();
});

describe('merge partial-success banner store', () => {
  it('returns null when no entry has been set', () => {
    expect(consumeMergePartialSuccess(ref)).toBeNull();
  });

  it('returns the stored value once and then clears it', () => {
    setMergePartialSuccess(ref, { reason: 'Reference does not exist' });

    expect(consumeMergePartialSuccess(ref)).toEqual({ reason: 'Reference does not exist' });
    // Consume is destructive — a second read returns null.
    expect(consumeMergePartialSuccess(ref)).toBeNull();
  });

  it('keeps entries isolated per PR (owner/repo/number)', () => {
    const a: ProviderPrRef = { platform: 'github', owner: 'octocat', repo: 'hello', number: 1 };
    const b: ProviderPrRef = { platform: 'github', owner: 'octocat', repo: 'hello', number: 2 };
    const c: ProviderPrRef = { platform: 'github', owner: 'octocat', repo: 'world', number: 1 };

    setMergePartialSuccess(a, { reason: 'for a' });
    setMergePartialSuccess(b, { reason: 'for b' });
    setMergePartialSuccess(c, { reason: 'for c' });

    expect(consumeMergePartialSuccess(a)).toEqual({ reason: 'for a' });
    expect(consumeMergePartialSuccess(b)).toEqual({ reason: 'for b' });
    expect(consumeMergePartialSuccess(c)).toEqual({ reason: 'for c' });
    expect(consumeMergePartialSuccess(a)).toBeNull();
  });

  it('isolates the same repository and number across providers', () => {
    const github: ProviderPrRef = {
      platform: 'github',
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    };
    const gitlab: ProviderPrRef = {
      platform: 'gitlab',
      projectPath: 'octocat/hello',
      mrIid: 1,
    };
    const bitbucket: ProviderPrRef = {
      platform: 'bitbucket',
      workspace: 'octocat',
      repoSlug: 'hello',
      prId: 1,
    };

    setMergePartialSuccess(github, { reason: 'for github' });
    setMergePartialSuccess(gitlab, { reason: 'for gitlab' });
    setMergePartialSuccess(bitbucket, { reason: 'for bitbucket' });

    expect(consumeMergePartialSuccess(github)).toEqual({ reason: 'for github' });
    expect(consumeMergePartialSuccess(gitlab)).toEqual({ reason: 'for gitlab' });
    expect(consumeMergePartialSuccess(bitbucket)).toEqual({ reason: 'for bitbucket' });
  });

  it('isolates the same GitLab project and MR across instances and nested group paths', () => {
    const main: ProviderPrRef = {
      platform: 'gitlab',
      projectPath: 'group/sub/repo',
      mrIid: 7,
      instanceHint: 'gitlab.example.com',
    };
    const otherInstance: ProviderPrRef = {
      platform: 'gitlab',
      projectPath: 'group/sub/repo',
      mrIid: 7,
      instanceHint: 'gitlab.other.example',
    };
    const nestedPath: ProviderPrRef = {
      platform: 'gitlab',
      projectPath: 'group/other/repo',
      mrIid: 7,
      instanceHint: 'gitlab.example.com',
    };

    setMergePartialSuccess(main, { reason: 'main' });
    setMergePartialSuccess(otherInstance, { reason: 'other instance' });
    setMergePartialSuccess(nestedPath, { reason: 'nested path' });

    expect(consumeMergePartialSuccess(main)).toEqual({ reason: 'main' });
    expect(consumeMergePartialSuccess(otherInstance)).toEqual({ reason: 'other instance' });
    expect(consumeMergePartialSuccess(nestedPath)).toEqual({ reason: 'nested path' });
  });
});
