import { describe, expect, it } from 'vitest';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import type { SessionMetadata } from './persistence/session-metadata.js';
import { acceptSidebarParent, replaySidebarParent } from './workspace-uts-grants.js';

const sessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
const worktreeId = 'worktree_12345678-1234-4234-8234-123456789abc';
const now = new Date('2026-10-13T19:00:00Z');
// No STS binding: any attempt to register at UTS fails as unavailable.
const env = {
  ENVIRONMENT: 'development',
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
} as const;
const ctx = { waitUntil() {} };
const admission = 'fixture-parent-admission';
const authorization: RuntimeAuthorization = {
  version: 1,
  id: '8a345678-1234-4234-8234-123456789abc',
  resourceKind: 'cloud-agent-next',
  resourceId: sessionId,
  userId: 'oauth/fixture-user',
  authorizationUserId: 'oauth/fixture-user',
  issuedAt: now.toISOString(),
  delegationExpiresAt: new Date(now.getTime() + 3600_000).toISOString(),
  state: 'active',
  bindings: { userPepperDigest: 'a'.repeat(64), authorizationPepperDigest: 'a'.repeat(64) },
  source: { admissionSource: 'user', createdOnPlatform: 'cloud-agent-web' },
  env: 'development',
};

function metadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    metadataSchemaVersion: 2,
    identity: { sessionId, userId: 'oauth/fixture-user', createdOnPlatform: 'cloud-agent-web' },
    auth: { kiloSessionId: 'ses_fixture' },
    allowSubagentSessions: true,
    workspace: { worktreeId },
    lifecycle: { version: now.getTime(), timestamp: now.getTime() },
    ...overrides,
  };
}

describe('sidebar parent registration', () => {
  it.each([
    ['a split prepare with no worktree', metadata({ workspace: undefined })],
    ['a prepare that cannot start child sessions', metadata({ allowSubagentSessions: undefined })],
  ])('registers nothing for %s and lets the prepare proceed', async (_, prepared) => {
    await expect(
      acceptSidebarParent(env, ctx, admission, prepared, authorization)
    ).resolves.toBeUndefined();
    await expect(
      replaySidebarParent(env, ctx, admission, prepared, authorization, undefined)
    ).resolves.toBeUndefined();
  });

  it('still registers a workspace anchor and fails closed when UTS is unreachable', async () => {
    await expect(
      acceptSidebarParent(env, ctx, admission, metadata(), authorization)
    ).rejects.toThrow('Workspace authority is temporarily unavailable');
    await expect(
      replaySidebarParent(env, ctx, admission, metadata(), authorization, undefined)
    ).rejects.toThrow('Cloud Agent parent authority denied');
  });
});
