import { describe, expect, it } from 'vitest';
import { workspaceSpecPayloadSchema } from './workspace-spec.js';

function spec(payerId: string) {
  return {
    mode: 'repository' as const,
    directory: 'worktree',
    owner: { userId: 'usr_owner', orgId: null },
    payer: { type: 'user' as const, id: payerId },
    provider: 'kilo-managed' as const,
    providerBinding: {},
    allocation: 'cloudflare-containers-standard-3',
    repositories: [{ fullName: 'acme/repo' }],
  };
}

describe('workspaceSpecPayloadSchema payer', () => {
  it('accepts payer identifiers up to the canonical 256-character bound', () => {
    const id = 'a'.repeat(256);
    expect(workspaceSpecPayloadSchema.parse(spec(id)).payer).toEqual({ type: 'user', id });
  });

  it.each([[''], ['a'.repeat(257)]])('rejects invalid payer identifier %#', id => {
    expect(workspaceSpecPayloadSchema.safeParse(spec(id)).success).toBe(false);
  });
});
