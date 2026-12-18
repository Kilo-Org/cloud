import 'cloudflare:test';
import { describe, expect, it } from 'vitest';

// Workerd does not implement `redirect: 'error'`: the option is rejected before
// the request is sent, so a Worker that uses it fails every call. This pins the
// runtime behavior that makes `redirect: 'manual'` plus a 3xx check the only
// usable policy for a credential-bearing subrequest.
describe('workerd redirect policy', () => {
  it('rejects redirect: error', async () => {
    await expect(fetch('https://example.com/', { redirect: 'error' })).rejects.toThrow(
      /Invalid redirect value/
    );
  });
});
