import { hostedGitHubRepositoryIdentitySchema as canonicalSchema } from '@kilocode/worker-utils/github-authorization';
import { describe, expect, it } from 'vitest';
import { hostedGitHubRepositoryIdentitySchema } from './control-plane-protocol.js';

describe('hosted GitHub repository identity mirror', () => {
  it.each([
    { id: 1, fullName: 'acme/widgets' },
    { id: 1, fullName: 'acme/my.widgets' },
    { id: 2, fullName: `${'a'.repeat(100)}/${'b'.repeat(100)}` },
    { id: 0, fullName: 'acme/widgets' },
    { id: -1, fullName: 'acme/widgets' },
    { id: 1.5, fullName: 'acme/widgets' },
    { id: 1, fullName: 'acme' },
    { id: 1, fullName: 'group/subgroup/repo' },
    { id: 1, fullName: 'acme/..' },
    { id: 1, fullName: '../repo' },
    { id: 1, fullName: 'acme/re po' },
    { id: 1, fullName: `${'a'.repeat(101)}/repo` },
    { id: 1, fullName: `acme/${'b'.repeat(101)}` },
    { id: 1, fullName: 'acme/widgets', extra: true },
  ])('parses %j the same way as the shared schema', input => {
    const canonical = canonicalSchema.safeParse(input);
    const mirror = hostedGitHubRepositoryIdentitySchema.safeParse(input);
    expect(mirror.success).toBe(canonical.success);
    if (canonical.success && mirror.success) {
      expect(mirror.data).toEqual(canonical.data);
    }
  });
});
