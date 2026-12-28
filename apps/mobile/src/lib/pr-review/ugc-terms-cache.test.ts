import { beforeEach, describe, expect, it } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  captureUgcTermsAcceptanceFence,
  clearUgcTermsAcceptanceCache,
  hasAcceptedUgcTermsCached,
  invalidateUgcTermsAcceptanceCacheForUser,
  markUgcTermsAcceptanceCached,
  UGC_TERMS_ACCEPTANCE_MAX_ENTRIES,
  UGC_TERMS_ACCEPTANCE_TTL_MS,
} from './ugc-terms-cache';

const NOW = 1_800_000_000_000;

function mark(userId: string, termsVersion: string, now = NOW): void {
  markUgcTermsAcceptanceCached({
    userId,
    termsVersion,
    fence: captureUgcTermsAcceptanceFence(),
    now,
  });
}

beforeEach(() => {
  clearUgcTermsAcceptanceCache();
});

describe('ugc terms acceptance cache', () => {
  it('keys entries by both user and terms version', () => {
    mark('user-a', 'v1');

    expect(hasAcceptedUgcTermsCached('user-a', 'v1', NOW)).toBe(true);
    expect(hasAcceptedUgcTermsCached('user-b', 'v1', NOW)).toBe(false);
    expect(hasAcceptedUgcTermsCached('user-a', 'v2', NOW)).toBe(false);
  });

  it('never reads or writes without a user and terms version', () => {
    mark('', 'v1');
    mark('user-a', '');
    markUgcTermsAcceptanceCached({
      userId: undefined,
      termsVersion: 'v1',
      fence: captureUgcTermsAcceptanceFence(),
      now: NOW,
    });

    expect(hasAcceptedUgcTermsCached(undefined, 'v1', NOW)).toBe(false);
    expect(hasAcceptedUgcTermsCached('', 'v1', NOW)).toBe(false);
    expect(hasAcceptedUgcTermsCached('user-a', '', NOW)).toBe(false);
  });

  it('expires entries after the ttl', () => {
    mark('user-a', 'v1');

    expect(hasAcceptedUgcTermsCached('user-a', 'v1', NOW + UGC_TERMS_ACCEPTANCE_TTL_MS - 1)).toBe(
      true
    );
    expect(hasAcceptedUgcTermsCached('user-a', 'v1', NOW + UGC_TERMS_ACCEPTANCE_TTL_MS)).toBe(
      false
    );
  });

  it('evicts the oldest entry past capacity and keeps recently read entries', () => {
    for (let index = 0; index < UGC_TERMS_ACCEPTANCE_MAX_ENTRIES; index += 1) {
      mark(`user-${index}`, 'v1');
    }
    expect(hasAcceptedUgcTermsCached('user-0', 'v1', NOW)).toBe(true);

    mark(`user-${UGC_TERMS_ACCEPTANCE_MAX_ENTRIES}`, 'v1');

    expect(hasAcceptedUgcTermsCached('user-0', 'v1', NOW)).toBe(true);
    expect(hasAcceptedUgcTermsCached('user-1', 'v1', NOW)).toBe(false);
    expect(hasAcceptedUgcTermsCached(`user-${UGC_TERMS_ACCEPTANCE_MAX_ENTRIES}`, 'v1', NOW)).toBe(
      true
    );
  });

  it('drops only the invalidated account and fences its in-flight reads', () => {
    mark('user-a', 'v1');
    mark('user-b', 'v1');
    const staleFence = captureUgcTermsAcceptanceFence();

    invalidateUgcTermsAcceptanceCacheForUser('user-b');
    markUgcTermsAcceptanceCached({
      userId: 'user-b',
      termsVersion: 'v1',
      fence: staleFence,
      now: NOW,
    });

    expect(hasAcceptedUgcTermsCached('user-a', 'v1', NOW)).toBe(true);
    expect(hasAcceptedUgcTermsCached('user-b', 'v1', NOW)).toBe(false);
  });

  it('fences writes captured before an auth-epoch change or global clear', () => {
    const staleEpochFence = captureUgcTermsAcceptanceFence();
    bumpAuthEpoch();
    markUgcTermsAcceptanceCached({
      userId: 'user-a',
      termsVersion: 'v1',
      fence: staleEpochFence,
      now: NOW,
    });
    expect(hasAcceptedUgcTermsCached('user-a', 'v1', NOW)).toBe(false);

    const staleClearFence = captureUgcTermsAcceptanceFence();
    clearUgcTermsAcceptanceCache();
    markUgcTermsAcceptanceCached({
      userId: 'user-a',
      termsVersion: 'v1',
      fence: staleClearFence,
      now: NOW,
    });
    expect(hasAcceptedUgcTermsCached('user-a', 'v1', NOW)).toBe(false);
  });
});
