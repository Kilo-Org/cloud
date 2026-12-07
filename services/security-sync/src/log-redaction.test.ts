import { describe, expect, it } from 'vitest';
import { redactedRepoRef, redactRepoName } from './log-redaction.js';

describe('security sync log redaction', () => {
  it('derives a stable opaque reference that never contains the repository name', () => {
    const ref = redactedRepoRef('Acme/Private-Widgets');

    expect(ref).toBe(redactedRepoRef('acme/private-widgets'));
    expect(ref).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(ref).not.toContain('acme');
    expect(ref).not.toContain('private');
  });

  it('replaces every case variant of the name in free-form text', () => {
    const ref = redactedRepoRef('acme/private-widgets');

    expect(
      redactRepoName(
        'upsert for ACME/Private-Widgets failed (acme/private-widgets)',
        'acme/private-widgets'
      )
    ).toBe(`upsert for ${ref} failed (${ref})`);
  });
});
