import { describe, expect, it, vi } from 'vitest';
import {
  CODE_REVIEW_REPLAY_WORKLOAD,
  CODE_REVIEW_WORKLOAD,
  generateSessionId,
  isControlSession,
  isTrustedCodeReviewAllocationOrigin,
  isTrustedCodeReviewReplayOrigin,
  requiredProviderCapability,
  sessionDoName,
  sessionIdFromDoName,
} from './session-identity.js';
import { sessionIdSchema } from './types.js';
import { SESSION_ID_RE } from './shared/protocol.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import type { SessionStubEnv } from './sandbox-session/session-stub.js';

const sessionId = 'workspace_12345678-1234-1234-1234-123456789abc';

describe('session identity', () => {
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
    expect(requiredProviderCapability({ billingOrigin: 'code-review-replay' })).toBe('review');
    expect(requiredProviderCapability({ createdOnPlatform: 'code-review-replay' })).toBe('review');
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

  it.each([
    ['the internal eval workload', { internalServiceWorkload: CODE_REVIEW_REPLAY_WORKLOAD }, true],
    ['the code-review workload', { internalServiceWorkload: CODE_REVIEW_WORKLOAD }, false],
    ['the web workload', { internalServiceWorkload: 'web' }, false],
    ['the local dev-stack workload', { internalServiceWorkload: 'dev-stack' }, false],
    ['no workload', {}, false],
  ] as const)('admits a code-review-replay session only from %s', (_name, input, trusted) => {
    expect(isTrustedCodeReviewReplayOrigin(input)).toBe(trusted);
  });
});
