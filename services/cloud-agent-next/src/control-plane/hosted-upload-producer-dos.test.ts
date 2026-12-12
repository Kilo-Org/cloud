import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import type { HostedProducer } from '@kilocode/worker-utils/cloud-agent-session-sync';
import {
  HostedLeaseUnavailableError,
  type HostedLeaseRead,
  type SessionSyncLeaseBindResult,
} from '../session-sync-hosted-lease';
import type { ScopeGrantView } from './sandbox/scope-view';
import { SandboxSessionV2, type ControlPlaneSandboxPeer } from './session/session-do';

/**
 * The upload-producer ownership decision in the Session DO. A session without a hosted identity
 * (a subagent child, a wiped owner, an unreadable registration) must classify its OWN member root
 * as self and upload without a producer. A real sibling root must still resolve that sibling's
 * lease, and a hosted session must still retry an unavailable bind instead of omitting it.
 *
 * The instances are bare prototypes with only the collaborators these paths reach, so no queue,
 * database or provider runs.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

const VERIFIED = { allocationID: 'alloc_1', wrapperInstanceID: 'wrapper_1' };
const CHILD_SESSION_ID = 'workspace_child';
const CHILD_KILO_ID = 'kilo_child';

function scopeView(roots: ScopeGrantView['memberRoots']): ScopeGrantView {
  return {
    scopeId: 'scope_1',
    expectedOrganizationId: null,
    memberRootKiloSessionIds: roots.map(root => root.kiloSessionId),
    memberRoots: roots,
  };
}

function sandboxPeer(bind: (sessionId: string) => Promise<SessionSyncLeaseBindResult>) {
  const ensureSessionSyncLeaseForSession = vi.fn(bind);
  return {
    ensureSessionSyncLeaseForSession,
    peer: { ensureSessionSyncLeaseForSession } as unknown as ControlPlaneSandboxPeer,
  };
}

type ProducerInput = {
  uploadSessionID: string | undefined;
  verified: { allocationID: string; wrapperInstanceID: string };
  scopeView: ScopeGrantView | undefined;
  userId: string;
  peer: ControlPlaneSandboxPeer | null;
};

type SessionHarness = {
  sessionId: string;
  metadata: unknown;
  registration: unknown;
  env: Record<string, unknown>;
  hostedLease: {
    readVerified: (verified: {
      allocationID: string;
      wrapperInstanceID: string;
    }) => HostedLeaseRead;
  };
  readRemoteHostedProducer: (
    userId: string,
    cloudAgentSessionId: string,
    verified: { allocationID: string; wrapperInstanceID: string }
  ) => Promise<HostedLeaseRead>;
  hostedProducerForUpload: (input: ProducerInput) => Promise<HostedProducer | 'deny' | undefined>;
};

function session(input: {
  parent?: string;
  unreadableRegistration?: boolean;
  lease?: HostedLeaseRead;
  readRemote?: (cloudAgentSessionId: string) => Promise<HostedLeaseRead>;
}): SessionHarness {
  const instance = Object.create(SandboxSessionV2.prototype) as unknown as SessionHarness;
  instance.sessionId = CHILD_SESSION_ID;
  instance.metadata = {
    identity: { userId: 'user_1' },
    ...(input.parent === undefined ? {} : { parentCloudAgentSessionId: input.parent }),
  };
  instance.registration =
    input.unreadableRegistration === true ? null : { spec: { kiloSessionId: CHILD_KILO_ID } };
  // Both bindings exist, so an unavailable bind is retryable for a hosted session.
  instance.env = { SESSION_SYNC: {}, STS: {} };
  instance.hostedLease = { readVerified: () => input.lease ?? { kind: 'none' } };
  instance.readRemoteHostedProducer = vi.fn(
    async (_userId, cloudAgentSessionId): Promise<HostedLeaseRead> =>
      input.readRemote === undefined ? { kind: 'none' } : input.readRemote(cloudAgentSessionId)
  );
  return instance;
}

describe('hosted upload producer ownership', () => {
  it('omits the producer for a confirmed subagent child that owns its grant root', async () => {
    const instance = session({ parent: 'workspace_parent' });
    const { ensureSessionSyncLeaseForSession, peer } = sandboxPeer(async () => ({
      kind: 'unavailable',
    }));

    await expect(
      instance.hostedProducerForUpload({
        uploadSessionID: CHILD_KILO_ID,
        verified: VERIFIED,
        scopeView: scopeView([
          { kiloSessionId: CHILD_KILO_ID, cloudAgentSessionId: CHILD_SESSION_ID },
        ]),
        userId: 'user_1',
        peer,
      })
    ).resolves.toBeUndefined();
    expect(ensureSessionSyncLeaseForSession).not.toHaveBeenCalled();
    expect(instance.readRemoteHostedProducer).not.toHaveBeenCalled();
  });

  it('attaches the cached own lease when a root session has no readable identity', async () => {
    const instance = session({
      unreadableRegistration: true,
      lease: { kind: 'bound', producerEpoch: 4 },
    });
    const { ensureSessionSyncLeaseForSession, peer } = sandboxPeer(async () => ({
      kind: 'unavailable',
    }));

    await expect(
      instance.hostedProducerForUpload({
        uploadSessionID: CHILD_KILO_ID,
        verified: VERIFIED,
        scopeView: scopeView([
          { kiloSessionId: CHILD_KILO_ID, cloudAgentSessionId: CHILD_SESSION_ID },
        ]),
        userId: 'user_1',
        peer,
      })
    ).resolves.toEqual({ allocationID: VERIFIED.allocationID, producerEpoch: 4 });
    expect(ensureSessionSyncLeaseForSession).not.toHaveBeenCalled();
    expect(instance.readRemoteHostedProducer).not.toHaveBeenCalled();
  });

  it('keeps the base bind for a root session with no readable identity and no cached lease', async () => {
    const instance = session({ unreadableRegistration: true });
    const { ensureSessionSyncLeaseForSession, peer } = sandboxPeer(async () => ({
      kind: 'unavailable',
    }));

    await expect(
      instance.hostedProducerForUpload({
        uploadSessionID: CHILD_KILO_ID,
        verified: VERIFIED,
        scopeView: scopeView([
          { kiloSessionId: CHILD_KILO_ID, cloudAgentSessionId: CHILD_SESSION_ID },
        ]),
        userId: 'user_1',
        peer,
      })
    ).rejects.toMatchObject({ name: HostedLeaseUnavailableError.name, reason: 'lease_unbound' });
    expect(ensureSessionSyncLeaseForSession).toHaveBeenCalledWith(CHILD_SESSION_ID);
  });

  it('resolves a real sibling root and attaches that sibling producer', async () => {
    const instance = session({
      parent: 'workspace_parent',
      readRemote: async () => ({ kind: 'bound', producerEpoch: 7 }),
    });
    const { ensureSessionSyncLeaseForSession, peer } = sandboxPeer(async () => ({
      kind: 'unavailable',
    }));

    await expect(
      instance.hostedProducerForUpload({
        uploadSessionID: 'kilo_sibling',
        verified: VERIFIED,
        scopeView: scopeView([
          { kiloSessionId: CHILD_KILO_ID, cloudAgentSessionId: CHILD_SESSION_ID },
          { kiloSessionId: 'kilo_sibling', cloudAgentSessionId: 'workspace_sibling' },
        ]),
        userId: 'user_1',
        peer,
      })
    ).resolves.toEqual({ allocationID: VERIFIED.allocationID, producerEpoch: 7 });
    expect(instance.readRemoteHostedProducer).toHaveBeenCalledWith(
      'user_1',
      'workspace_sibling',
      VERIFIED
    );
    expect(ensureSessionSyncLeaseForSession).not.toHaveBeenCalled();
  });

  it('keeps the retryable failure for a hosted session whose bind answers unavailable', async () => {
    const instance = session({ parent: undefined });
    const { ensureSessionSyncLeaseForSession, peer } = sandboxPeer(async () => ({
      kind: 'unavailable',
    }));

    await expect(
      instance.hostedProducerForUpload({
        uploadSessionID: CHILD_KILO_ID,
        verified: VERIFIED,
        scopeView: scopeView([
          { kiloSessionId: CHILD_KILO_ID, cloudAgentSessionId: CHILD_SESSION_ID },
        ]),
        userId: 'user_1',
        peer,
      })
    ).rejects.toMatchObject({ name: HostedLeaseUnavailableError.name, reason: 'lease_unbound' });
    expect(ensureSessionSyncLeaseForSession).toHaveBeenCalledOnce();
  });

  it('omits the producer once the tenant budget refused hosting instead of retrying a 503', async () => {
    // The session recorded Session Sync's terminal decision, so no bind can change it and the
    // upload must not be fenced behind a retryable failure.
    const instance = session({
      parent: undefined,
      lease: { kind: 'refused', code: 'tenant_budget_exceeded' },
    });
    const { ensureSessionSyncLeaseForSession, peer } = sandboxPeer(async () => ({
      kind: 'unavailable',
    }));

    await expect(
      instance.hostedProducerForUpload({
        uploadSessionID: CHILD_KILO_ID,
        verified: VERIFIED,
        scopeView: scopeView([
          { kiloSessionId: CHILD_KILO_ID, cloudAgentSessionId: CHILD_SESSION_ID },
        ]),
        userId: 'user_1',
        peer,
      })
    ).resolves.toBeUndefined();
    expect(ensureSessionSyncLeaseForSession).not.toHaveBeenCalled();
  });
});
