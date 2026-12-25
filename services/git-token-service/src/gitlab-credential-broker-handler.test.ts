import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitLabCredentialBrokerRequestSchema,
  handleGitLabCredentialBrokerRequest,
} from './gitlab-credential-broker-handler.js';

const resolveCredential = vi.hoisted(() => vi.fn());

vi.mock('./gitlab-credential-broker.js', () => {
  class MockBroker {
    resolveCredential(...args: unknown[]) {
      return resolveCredential(...args);
    }
  }

  return { GitLabCredentialBroker: MockBroker };
});

beforeEach(() => {
  resolveCredential.mockReset();
});

describe('GitLabCredentialBrokerRequestSchema', () => {
  it.each([
    { credential: 'integration', integrationId: '00000000-0000-4000-8000-000000000002' },
    {
      credential: 'project-exact',
      integrationId: '00000000-0000-4000-8000-000000000002',
      projectId: '42',
    },
  ])('accepts the strict $credential selector', selector => {
    expect(GitLabCredentialBrokerRequestSchema.safeParse(selector).success).toBe(true);
  });

  it('rejects actor claims and fallback-shaped fields from request JSON', () => {
    expect(
      GitLabCredentialBrokerRequestSchema.safeParse({
        credential: 'integration',
        integrationId: '00000000-0000-4000-8000-000000000002',
        userId: 'attacker',
        projectId: '42',
      }).success
    ).toBe(false);
  });
});

describe('handleGitLabCredentialBrokerRequest unenrolled fallback enforcement', () => {
  const env = {} as CloudflareEnv;
  const actor = { userId: 'user-1' };
  const integrationSelector = {
    credential: 'integration',
    integrationId: '00000000-0000-4000-8000-000000000002',
  } as const;
  const projectSelector = {
    credential: 'project-exact',
    integrationId: '00000000-0000-4000-8000-000000000002',
    projectId: '42',
  } as const;

  it.each([undefined, false])(
    'marks a canonical non-UTS project-exact request as an enrollment read with options %s',
    async unenrolledFallback => {
      resolveCredential.mockResolvedValue({ status: 'reconnect_required' });

      await expect(
        handleGitLabCredentialBrokerRequest(
          env,
          actor,
          projectSelector,
          undefined,
          undefined,
          unenrolledFallback === undefined ? {} : { unenrolledFallback }
        )
      ).resolves.toEqual({ status: 'reconnect_required' });
      expect(resolveCredential).toHaveBeenCalledWith(actor, projectSelector, undefined, {
        unenrolledFallback: true,
        enrollmentRead: true,
      });
    }
  );

  it('keeps a claimed unenrolled fallback on its strict mode', async () => {
    resolveCredential.mockResolvedValue({ status: 'reconnect_required' });

    await handleGitLabCredentialBrokerRequest(env, actor, projectSelector, undefined, undefined, {
      unenrolledFallback: true,
    });

    expect(resolveCredential).toHaveBeenCalledWith(actor, projectSelector, undefined, {
      unenrolledFallback: true,
    });
  });

  it('keeps integration reads and UTS workflow grant reads on their existing modes', async () => {
    resolveCredential.mockResolvedValue({ status: 'reconnect_required' });

    await handleGitLabCredentialBrokerRequest(env, actor, integrationSelector);
    await handleGitLabCredentialBrokerRequest(
      env,
      actor,
      projectSelector,
      undefined,
      '00000000-0000-4000-8000-000000000001'
    );

    expect(resolveCredential).toHaveBeenNthCalledWith(1, actor, integrationSelector, undefined, {
      unenrolledFallback: false,
    });
    expect(resolveCredential).toHaveBeenNthCalledWith(
      2,
      actor,
      projectSelector,
      '00000000-0000-4000-8000-000000000001',
      { unenrolledFallback: false }
    );
  });
});
