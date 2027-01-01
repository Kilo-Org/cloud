import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorktreeChatAdmission,
  type WorktreeChatAdmission,
} from './worktree-chat-admission.js';
import type {
  RuntimeAuthorizationAdapters,
  RuntimeAuthorizationPrincipal,
} from '@kilocode/worker-utils/runtime-authorization';

const secret = 'runtime-authorization-test-secret-at-least-32';
const connectionString = 'postgres://worktree-admission-test';

let principal: RuntimeAuthorizationPrincipal;
let membership: { id: string; role: string; organizationDeletedAt: string | null } | null;

function countingAdapters() {
  const getPrincipal = vi.fn(async ({ userId }: { userId: string }) =>
    userId === principal.id ? principal : null
  );
  const getMembership = vi.fn(async ({ userId }: { userId: string; organizationId: string }) =>
    userId === principal.id ? membership : null
  );
  const adapter: RuntimeAuthorizationAdapters = { getPrincipal, getMembership };
  return { adapter, getPrincipal, getMembership };
}

function admission(
  adapters: RuntimeAuthorizationAdapters,
  options: { pepper?: string | null; organizationId?: string | null } = {}
): WorktreeChatAdmission {
  return createWorktreeChatAdmission({
    userId: 'user',
    pepper: options.pepper === undefined ? 'user-pepper' : options.pepper,
    organizationId: options.organizationId === undefined ? 'org' : options.organizationId,
    adapters,
  });
}

function sealInput(overrides: { connectionString?: string; organizationId?: string } = {}) {
  return {
    secret,
    connectionString: overrides.connectionString ?? connectionString,
    resourceId: 'session',
    organizationId: overrides.organizationId ?? 'org',
    environment: 'production' as const,
  };
}

describe('createWorktreeChatAdmission', () => {
  beforeEach(() => {
    principal = {
      id: 'user',
      apiTokenPepper: 'user-pepper',
      blockedAt: null,
      blockedReason: null,
      isBot: false,
    };
    membership = { id: 'membership-user', role: 'admin', organizationDeletedAt: null };
  });

  it('issues one principal lookup for assertStillAdmitted followed by a matching seal', async () => {
    const { adapter, getPrincipal, getMembership } = countingAdapters();
    const chatAdmission = admission(adapter);

    await chatAdmission.assertStillAdmitted({ connectionString });
    const sealed = await chatAdmission.sealRuntimeAuthorization(sealInput());

    expect(sealed.authorization.userId).toBe('user');
    expect(getPrincipal).toHaveBeenCalledTimes(1);
    expect(getMembership).toHaveBeenCalledTimes(1);
  });

  it('reads membership live during sealing rather than caching it from admission', async () => {
    const { adapter, getPrincipal, getMembership } = countingAdapters();
    const chatAdmission = admission(adapter);

    await chatAdmission.assertStillAdmitted({ connectionString });
    membership = { id: 'membership-user', role: 'admin', organizationDeletedAt: '2026-01-01' };
    await expect(chatAdmission.sealRuntimeAuthorization(sealInput())).rejects.toThrow(
      'Invalid runtime admission'
    );
    expect(getPrincipal).toHaveBeenCalledTimes(1);
    expect(getMembership).toHaveBeenCalledTimes(1);
  });

  it('never caches a failed admission and clears a previous snapshot before each check', async () => {
    const { adapter, getPrincipal } = countingAdapters();
    const chatAdmission = admission(adapter);

    await chatAdmission.assertStillAdmitted({ connectionString });
    principal = { ...principal, blockedAt: '2026-01-01T00:00:00.000Z' };
    await expect(chatAdmission.assertStillAdmitted({ connectionString })).rejects.toThrow(
      'Invalid runtime admission'
    );
    principal = { ...principal, blockedAt: null };
    await chatAdmission.sealRuntimeAuthorization(sealInput());

    expect(getPrincipal).toHaveBeenCalledTimes(3);
  });

  it('never reuses a snapshot for a different connection string', async () => {
    const { adapter, getPrincipal } = countingAdapters();
    const chatAdmission = admission(adapter);

    await chatAdmission.assertStillAdmitted({ connectionString });
    await chatAdmission.sealRuntimeAuthorization(
      sealInput({ connectionString: 'postgres://other-connection' })
    );

    expect(getPrincipal).toHaveBeenCalledTimes(2);
  });

  it('consumes the snapshot once so a second seal re-reads the principal', async () => {
    const { adapter, getPrincipal } = countingAdapters();
    const chatAdmission = admission(adapter);

    await chatAdmission.assertStillAdmitted({ connectionString });
    await chatAdmission.sealRuntimeAuthorization(sealInput());
    await chatAdmission.sealRuntimeAuthorization(sealInput());

    expect(getPrincipal).toHaveBeenCalledTimes(2);
  });

  it('re-reads the principal when sealing without a prior admission check', async () => {
    const { adapter, getPrincipal } = countingAdapters();
    const chatAdmission = admission(adapter);

    await chatAdmission.sealRuntimeAuthorization(sealInput());

    expect(getPrincipal).toHaveBeenCalledTimes(1);
  });

  it('honors an organizationId override when sealing', async () => {
    const { adapter, getMembership } = countingAdapters();
    const chatAdmission = admission(adapter, { organizationId: 'other-org' });

    await expect(
      chatAdmission.sealRuntimeAuthorization(sealInput({ organizationId: 'other-org' }))
    ).resolves.toMatchObject({ authorization: { organizationId: 'other-org' } });
    expect(getMembership).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'other-org', userId: 'user' })
    );
  });

  it('rejects a seal organizationId that differs from the admitted organization', async () => {
    const { adapter } = countingAdapters();
    const chatAdmission = admission(adapter, { organizationId: 'org' });

    await expect(
      chatAdmission.sealRuntimeAuthorization(sealInput({ organizationId: 'other-org' }))
    ).rejects.toThrow('Invalid runtime admission');
  });

  it('rejects a missing, blocked, or rotated-pepper principal on seal without a prior check', async () => {
    for (const update of [
      () => {
        principal = { ...principal, blockedAt: '2026-01-01T00:00:00.000Z' };
      },
      () => {
        principal = { ...principal, apiTokenPepper: 'rotated-away' };
      },
    ]) {
      principal = {
        id: 'user',
        apiTokenPepper: 'user-pepper',
        blockedAt: null,
        blockedReason: null,
        isBot: false,
      };
      update();
      const { adapter } = countingAdapters();
      const chatAdmission = admission(adapter);
      await expect(chatAdmission.sealRuntimeAuthorization(sealInput())).rejects.toThrow(
        'Invalid runtime admission'
      );
    }
  });
});
