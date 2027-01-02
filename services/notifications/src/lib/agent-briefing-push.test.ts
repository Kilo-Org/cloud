import type { WorkerDb } from '@kilocode/db/client';
import type { DispatchPushInput } from '@kilocode/notifications';
import { getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { agentBriefingDispatchGate } from './agent-briefing-push';
import { DISPATCH_ERROR_MESSAGES } from './dispatch-error';

type SnapshotFixture = {
  id: string;
  facts: Record<string, unknown>;
  morningEndAt: string;
  organizationId?: string | null;
  contextKey?: string | null;
  membershipUserId?: string | null;
};

type DbConfig = {
  preference?: { enabled: boolean } | null;
  snapshots?: SnapshotFixture[];
  throwOnRead?: boolean;
  onRead?: () => void;
};

function createFakeDb(config: DbConfig) {
  const state = { reads: 0 };

  const execute = (rootTable: Parameters<typeof getTableName>[0]) => {
    state.reads += 1;
    config.onRead?.();
    if (config.throwOnRead) return Promise.reject(new Error('read failed'));
    if (getTableName(rootTable) !== 'agent_briefing_preferences') return Promise.resolve([]);
    if (config.preference == null) return Promise.resolve([]);
    const enabled = config.preference.enabled;
    const snapshots = config.snapshots ?? [];
    if (snapshots.length === 0) {
      return Promise.resolve([
        {
          enabled,
          snapshotId: null,
          facts: null,
          morningEndAt: null,
          organizationId: null,
          contextKey: null,
          membershipUserId: null,
        },
      ]);
    }
    return Promise.resolve(
      snapshots.map(snapshot => ({
        enabled,
        snapshotId: snapshot.id,
        facts: snapshot.facts,
        morningEndAt: snapshot.morningEndAt,
        organizationId: snapshot.organizationId ?? null,
        contextKey: snapshot.contextKey === undefined ? 'context-1' : snapshot.contextKey,
        membershipUserId: snapshot.membershipUserId ?? null,
      }))
    );
  };

  const db = {
    select: () => ({
      from: (rootTable: Parameters<typeof getTableName>[0]) => {
        let execution: Promise<unknown[]> | null = null;
        const run = () => (execution ??= execute(rootTable));
        const chain = {
          where: () => chain,
          limit: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          then: (
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => run().then(onFulfilled, onRejected),
          catch: (onRejected?: (reason: unknown) => unknown) => run().catch(onRejected),
          finally: (onFinally?: () => void) => run().finally(onFinally),
        };
        return chain;
      },
    }),
  };

  return { db: db as unknown as WorkerDb, state };
}

const baseNow = Date.parse('2026-10-15T08:00:00.000Z');
const activeFacts = { scorecard: { sessions: 1 } };

function briefingInput(over: Partial<DispatchPushInput> = {}): DispatchPushInput {
  return {
    userId: 'user-1',
    presenceContext: null,
    idempotencyKey: 'agent-briefing:2026-10-15',
    badge: null,
    agentBriefing: {
      localDate: '2026-10-15',
      expiresAt: new Date(baseNow + 4 * 60 * 60 * 1000).toISOString(),
    },
    push: {
      title: 'Briefing ready',
      body: 'Your agent brief is ready',
      data: { type: 'agent_briefing', url: '/agent-briefing' },
    },
    ...over,
  };
}

function eligibleSnapshot(over: Partial<SnapshotFixture> = {}): SnapshotFixture {
  return {
    id: 'snapshot-1',
    facts: activeFacts,
    morningEndAt: new Date(baseNow + 4 * 60 * 60 * 1000).toISOString(),
    ...over,
  };
}

describe('agentBriefingDispatchGate', () => {
  it('performs one database read and allows an eligible briefing', async () => {
    const { db, state } = createFakeDb({
      preference: { enabled: true },
      snapshots: [eligibleSnapshot()],
    });

    await expect(agentBriefingDispatchGate(db, briefingInput(), () => baseNow)).resolves.toBeNull();
    expect(state.reads).toBe(1);
  });

  it.each([null, { enabled: false }])(
    'suppresses a missing or disabled preference before evaluating reports: %j',
    async preference => {
      const { db, state } = createFakeDb({
        preference,
        snapshots: [eligibleSnapshot()],
      });

      await expect(agentBriefingDispatchGate(db, briefingInput(), () => baseNow)).resolves.toEqual({
        kind: 'suppressed_preference',
      });
      expect(state.reads).toBe(1);
    }
  );

  it('suppresses access when no eligible report is present', async () => {
    const { db, state } = createFakeDb({
      preference: { enabled: true },
      snapshots: [],
    });

    await expect(agentBriefingDispatchGate(db, briefingInput(), () => baseNow)).resolves.toEqual({
      kind: 'suppressed_access',
    });
    expect(state.reads).toBe(1);
  });

  it('suppresses expired windows before querying', async () => {
    const { db, state } = createFakeDb({
      preference: { enabled: true },
      snapshots: [eligibleSnapshot()],
    });
    const input = briefingInput({
      agentBriefing: {
        localDate: '2026-10-15',
        expiresAt: new Date(baseNow - 1).toISOString(),
      },
    });

    await expect(agentBriefingDispatchGate(db, input, () => baseNow)).resolves.toEqual({
      kind: 'suppressed_expired',
    });
    expect(state.reads).toBe(0);
  });

  it('suppresses when expiry passes during the read', async () => {
    let now = baseNow;
    const { db, state } = createFakeDb({
      preference: { enabled: true },
      snapshots: [eligibleSnapshot()],
      onRead: () => {
        now += 5 * 60 * 60 * 1000;
      },
    });

    await expect(agentBriefingDispatchGate(db, briefingInput(), () => now)).resolves.toEqual({
      kind: 'suppressed_expired',
    });
    expect(state.reads).toBe(1);
  });

  it('maps read failures to the eligibility failure outcome', async () => {
    const { db, state } = createFakeDb({
      preference: { enabled: true },
      snapshots: [eligibleSnapshot()],
      throwOnRead: true,
    });

    await expect(agentBriefingDispatchGate(db, briefingInput(), () => baseNow)).resolves.toEqual({
      kind: 'failed',
      error: DISPATCH_ERROR_MESSAGES.briefingEligibilityReadFailed,
    });
    expect(state.reads).toBe(1);
  });

  it('keeps every eligible context snapshot visible when an earlier one is rejected', async () => {
    const { db, state } = createFakeDb({
      preference: { enabled: true },
      snapshots: [
        eligibleSnapshot({ id: 'empty-facts', facts: { scorecard: { sessions: 0 } } }),
        eligibleSnapshot({ id: 'disabled-context', contextKey: null }),
        eligibleSnapshot({
          id: 'missing-org-membership',
          organizationId: '00000000-0000-4000-8000-000000000001',
        }),
        eligibleSnapshot({
          id: 'accessible-org',
          organizationId: '00000000-0000-4000-8000-000000000002',
          membershipUserId: 'user-1',
        }),
      ],
    });

    await expect(agentBriefingDispatchGate(db, briefingInput(), () => baseNow)).resolves.toBeNull();
    expect(state.reads).toBe(1);
  });

  it('requires organization membership for org-scoped snapshots', async () => {
    const { db } = createFakeDb({
      preference: { enabled: true },
      snapshots: [eligibleSnapshot({ organizationId: '00000000-0000-4000-8000-000000000001' })],
    });

    await expect(agentBriefingDispatchGate(db, briefingInput(), () => baseNow)).resolves.toEqual({
      kind: 'suppressed_access',
    });
  });

  it('returns null for non-briefing pushes without reading', async () => {
    const { db, state } = createFakeDb({
      preference: { enabled: true },
      snapshots: [eligibleSnapshot()],
    });
    const input = briefingInput({
      push: {
        title: 'T',
        body: 'B',
        data: { type: 'cloud_agent_session', cliSessionId: 'ses_1', category: 'attention' },
      },
    });

    await expect(agentBriefingDispatchGate(db, input, () => baseNow)).resolves.toBeNull();
    expect(state.reads).toBe(0);
  });
});
