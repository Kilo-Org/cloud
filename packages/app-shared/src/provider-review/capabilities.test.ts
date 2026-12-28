import { describe, expect, it } from 'vitest';

import {
  BITBUCKET_REVIEW_CAPABILITIES,
  GITHUB_REVIEW_CAPABILITIES,
  GITLAB_REVIEW_CAPABILITIES,
  PROVIDER_REVIEW_CAPABILITIES,
  PROVIDER_REVIEW_EVENTS,
  providerPrTerm,
  type ProviderReviewCapability,
  type ProviderReviewCapabilities,
} from './capabilities';

const PLATFORMS = ['github', 'gitlab', 'bitbucket'] as const;

/**
 * Every capability the table holds, read from the table itself: `reviewEvents`
 * is the only non-capability value, so a new affordance needs no edit here.
 */
function capabilitiesOf(table: ProviderReviewCapabilities): ProviderReviewCapability[] {
  return Object.values(table).filter(
    (value): value is ProviderReviewCapability => !Array.isArray(value)
  );
}

describe('PROVIDER_REVIEW_CAPABILITIES', () => {
  it('gives every unsupported capability a human-readable provider reason', () => {
    for (const platform of PLATFORMS) {
      for (const capability of capabilitiesOf(PROVIDER_REVIEW_CAPABILITIES[platform])) {
        if (capability.supported) continue;
        expect(capability.reason.length).toBeGreaterThan(0);
        expect(capability.reason[0]).toBe(capability.reason[0]?.toUpperCase());
      }
    }
    // The example from the requirement: Bitbucket Cloud auto-merge.
    expect(PROVIDER_REVIEW_CAPABILITIES.bitbucket.autoMerge.supported).toBe(false);
    expect(PROVIDER_REVIEW_CAPABILITIES.bitbucket.autoMerge.reason).toBe(
      'Bitbucket Cloud does not expose auto-merge in its API'
    );
    expect(PROVIDER_REVIEW_CAPABILITIES.bitbucket.reactions.supported).toBe(false);
    expect(PROVIDER_REVIEW_CAPABILITIES.bitbucket.reactions.reason.length).toBeGreaterThan(0);
  });

  it('keeps supported capabilities free of a reason string', () => {
    for (const platform of PLATFORMS) {
      for (const capability of capabilitiesOf(PROVIDER_REVIEW_CAPABILITIES[platform])) {
        if (capability.supported) expect(capability.reason).toBe('');
      }
    }
  });

  it('lists only the review events the contract allows', () => {
    for (const platform of PLATFORMS) {
      for (const event of PROVIDER_REVIEW_CAPABILITIES[platform].reviewEvents) {
        expect(PROVIDER_REVIEW_EVENTS).toContain(event);
      }
    }
  });

  it('derives provider review events from the canonical tuple', () => {
    expect(PROVIDER_REVIEW_EVENTS).toEqual(['approve', 'request_changes', 'comment']);
    expect(GITHUB_REVIEW_CAPABILITIES.reviewEvents).toEqual(PROVIDER_REVIEW_EVENTS);
    expect(BITBUCKET_REVIEW_CAPABILITIES.reviewEvents).toEqual(PROVIDER_REVIEW_EVENTS);
    expect(GITLAB_REVIEW_CAPABILITIES.reviewEvents).toEqual(['approve', 'comment']);
  });

  it('declares each provider accepted merge methods once', () => {
    expect(GITHUB_REVIEW_CAPABILITIES.mergeMethods).toEqual(['merge', 'squash', 'rebase']);
    expect(GITLAB_REVIEW_CAPABILITIES.mergeMethods).toEqual(['merge', 'squash']);
    expect(BITBUCKET_REVIEW_CAPABILITIES.mergeMethods).toEqual(['merge']);
  });
});

describe('providerPrTerm', () => {
  it('calls a GitLab review object a merge request and the others pull requests', () => {
    expect(providerPrTerm('gitlab')).toBe('merge request');
    expect(providerPrTerm('github')).toBe('pull request');
    expect(providerPrTerm('bitbucket')).toBe('pull request');
  });
});
