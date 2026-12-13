import { describe, expect, it } from 'vitest';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import type { FeedConfig } from '../../src/env';
import { encodedListForHash, feedCacheKey, resetFeedFailures } from '../../src/revocation';

const config: FeedConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  cacheSegment: 'version-secret-segment',
  https: { status: 'unconfigured' },
};

describe('feed zone cache keys', () => {
  it('keys lists by content hash without the deployment segment', () => {
    const key = feedCacheKey(config, 'list/abc123');
    expect(key.url).toContain('/content/list/abc123');
    expect(key.url).not.toContain('version-secret-segment');
  });
});

describe('encodedListForHash', () => {
  it('reuses the encoding cached by verified hash instead of re-encoding', () => {
    resetFeedFailures();
    const hash = 'a'.repeat(64);
    const first = encodedListForHash(hash, new Uint8Array(new TextEncoder().encode('{"v":1}')));
    const second = encodedListForHash(hash, new Uint8Array(new TextEncoder().encode('{"v":1}')));
    expect(second).toBe(first);
  });
});
