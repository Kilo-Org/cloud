import { describe, expect, it } from 'vitest';
import { redactedRepoRef } from './log-redaction.js';

describe('security sync log redaction', () => {
  it('derives a stable opaque reference that never contains the repository name', () => {
    const ref = redactedRepoRef('Acme/Private-Widgets');

    expect(ref).toBe(redactedRepoRef('acme/private-widgets'));
    expect(ref).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(ref).not.toContain('acme');
    expect(ref).not.toContain('private');
  });
});
