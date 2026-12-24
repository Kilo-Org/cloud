import { describe, expect, it, vi } from 'vitest';
import {
  CODE_REVIEW_WORKLOAD,
  generateSessionId,
  isControlSession,
  isTrustedCodeReviewAllocationOrigin,
  requiredProviderCapability,
  sessionDoName,
  sessionIdFromDoName,
} from './session-identity.js';
import { sessionIdSchema } from './types.js';
import { SESSION_ID_RE } from './shared/protocol.js';
import {
  WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX,
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  workspaceAnchorSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import {
  WORKSPACE_SESSION_ID_PREFIX as SHARED_WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX as SHARED_WORKTREE_ID_PREFIX,
  cloudAgentSessionIdSchema as sharedCloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema as sharedCloudAgentWorktreeIdSchema,
} from './shared/kilo-session-id.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import type { SessionStubEnv } from './sandbox-session/session-stub.js';

const sessionId = 'workspace_00000000-0000-4000-8000-000000000001';

describe('session identity', () => {
  it('derives workspace and worktree ID contracts from one canonical module', () => {
    expect(SHARED_WORKSPACE_SESSION_ID_PREFIX).toBe(WORKSPACE_SESSION_ID_PREFIX);
    expect(SHARED_WORKTREE_ID_PREFIX).toBe(WORKTREE_ID_PREFIX);
    expect(workspaceAnchorSessionIdSchema).toBe(cloudAgentSessionIdSchema);
    expect(cloudAgentSessionIdSchema.safeParse(sessionId).success).toBe(true);
    expect(sharedCloudAgentSessionIdSchema.safeParse(sessionId).success).toBe(true);
    expect(cloudAgentSessionIdSchema.safeParse('workspace_not-a-uuid').success).toBe(false);
    expect(
      sharedCloudAgentWorktreeIdSchema.safeParse(
        `${WORKTREE_ID_PREFIX}00000000-0000-4000-8000-000000000001`
      ).success
    ).toBe(true);
    expect(
      cloudAgentWorktreeIdSchema.safeParse('00000000-0000-4000-8000-000000000001').success
    ).toBe(false);
    expect(SESSION_ID_RE.test(sessionId)).toBe(true);
    expect(SESSION_ID_RE.test(sessionId.replace(WORKSPACE_SESSION_ID_PREFIX, 'sess_'))).toBe(false);
  });

  it('generates only workspace IDs accepted by the public and wrapper contracts', () => {
    const generated = generateSessionId();
    expect(generated).toMatch(/^workspace_/);
    expect(isControlSession(generated)).toBe(true);
    expect(sessionIdSchema.parse(generated)).toBe(generated);
    expect(SESSION_ID_RE.test(generated)).toBe(true);
  });

  it.each(['agent', 'agent2', 'sess'])(
    'rejects the retired %s namespace before DO resolution',
    prefix => {
      const retiredId = `${prefix}_12345678-1234-1234-1234-123456789abc`;
      const idFromName = vi.fn();
      const get = vi.fn();
      const env = { SANDBOX_SESSION: { idFromName, get } } as unknown as SessionStubEnv;
      expect(isControlSession(retiredId)).toBe(false);
      expect(sessionIdSchema.safeParse(retiredId).success).toBe(false);
      expect(SESSION_ID_RE.test(retiredId)).toBe(false);
      expect(() => getSandboxSessionStub(env, 'owner', retiredId)).toThrow('Session not found');
      expect(idFromName).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    }
  );

  it('preserves an owner containing colons when naming and reading the Session DO', () => {
    const name = sessionDoName('oauth/google:12345', sessionId);
    expect(name).toBe(`oauth/google:12345:${sessionId}`);
    expect(sessionIdFromDoName(name)).toBe(sessionId);
    expect(sessionIdFromDoName(sessionId)).toBe(sessionId);
  });

  it('keeps review and remediation capabilities independent of session routing', () => {
    expect(requiredProviderCapability({ billingOrigin: 'code-review' })).toBe('review');
    expect(requiredProviderCapability({ createdOnPlatform: 'code-review' })).toBe('review');
    expect(
      requiredProviderCapability({
        createdOnPlatform: 'security-remediation',
        billingOrigin: 'cloud-agent',
      })
    ).toBe('remediation');
    expect(requiredProviderCapability({ createdOnPlatform: 'app-builder' })).toBeUndefined();
    expect(requiredProviderCapability()).toBeUndefined();
  });

  it.each([
    ['only the code-review service token', { internalServiceWorkload: CODE_REVIEW_WORKLOAD }, true],
    ['only the code-review bot grant', { botGrantPlatform: 'code-review' }, true],
    ['the web workload', { internalServiceWorkload: 'web' }, false],
    ['another bot grant', { botGrantPlatform: 'github' }, false],
    ['no trusted caller', {}, false],
  ] as const)('trusts an allocation with code-review origin from %s', (_name, input, trusted) => {
    expect(isTrustedCodeReviewAllocationOrigin(input)).toBe(trusted);
  });
});
