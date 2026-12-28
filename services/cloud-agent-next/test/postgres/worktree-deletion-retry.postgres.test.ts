import { createDrizzleClient } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  kilocode_users,
  organizations,
} from '@kilocode/db/schema';
import type {
  CloudAgentWorktreeDeletionState,
  CloudAgentWorktreeLocation,
  RecordCloudAgentWorktreeCleanupParams,
} from '@kilocode/session-ingest-contracts';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getPgDb } from '../../src/db/pg.js';
import { resumePendingWorktreeDeletions } from '../../src/router/handlers/worktree-deletion.js';
import type { Env } from '../../src/types.js';

vi.mock('../../src/db/pg.js', () => ({ getPgDb: vi.fn() }));

const diagnostics = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('../../src/sandbox-control/diagnostics.js', () => ({
  logControlDiagnostic: diagnostics.log,
}));

const ownerId = `fixture-${crypto.randomUUID()}`;
const opened: string[] = [];
let client: ReturnType<typeof createDrizzleClient>;

function connectionString(): string {
  const value = process.env.POSTGRES_URL;
  if (!value || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(value).hostname)) {
    throw new Error('Set POSTGRES_URL to a migrated local database');
  }
  return value;
}

const location: CloudAgentWorktreeLocation = {
  sandboxId: 'sbx-retry-fixture',
  provider: 'aws',
};

type Fixture = {
  worktreeId: string;
  kiloSessionId: string;
  cloudAgentSessionId: string;
  journal: CloudAgentWorktreeDeletionState;
};

async function insertDeletion(
  startedAgoMs: number,
  options: {
    completed?: boolean;
    contentCommitted?: boolean;
    organizationId?: string;
    unlocated?: boolean;
  } = {}
): Promise<Fixture> {
  const worktreeId = `worktree_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
  const journal: CloudAgentWorktreeDeletionState = {
    completed: false,
    manifest: {
      version: 1,
      sessions: [{ sessionId: kiloSessionId, cloudAgentSessionId }],
    },
    runtimeLocations: options.unlocated ? [] : [location],
  };
  opened.push(worktreeId);
  if (!options.contentCommitted && !options.completed) {
    await client.db.insert(cli_sessions_v2).values({
      session_id: kiloSessionId,
      kilo_user_id: ownerId,
      cloud_agent_session_id: cloudAgentSessionId,
      cloud_agent_worktree_id: worktreeId,
    });
  }
  await client.db.insert(cloud_agent_worktrees).values(
    options.completed
      ? {
          worktree_id: worktreeId,
          kilo_user_id: ownerId,
          deletion_started_at: new Date(Date.now() - startedAgoMs).toISOString(),
          deletion_completed_at: new Date(Date.now() - 60_000).toISOString(),
          runtime_locations: [],
        }
      : {
          worktree_id: worktreeId,
          kilo_user_id: ownerId,
          deletion_started_at: new Date(Date.now() - startedAgoMs).toISOString(),
          deletion_manifest: journal.manifest,
          runtime_locations: journal.runtimeLocations,
          ...(options.organizationId === undefined
            ? {}
            : { organization_id: options.organizationId }),
        }
  );
  return { worktreeId, kiloSessionId, cloudAgentSessionId, journal };
}

type IngestFakes = ReturnType<typeof fakeIngest>;

function fakeIngest(seeded: readonly Fixture[] = []) {
  const journals = new Map<string, CloudAgentWorktreeDeletionState>(
    seeded.map(fixture => [fixture.worktreeId, structuredClone(fixture.journal)])
  );
  const begin = vi.fn(async (params: { worktreeId: string }) => {
    const state = journals.get(params.worktreeId);
    if (!state) throw new Error('worktree_access_denied');
    return structuredClone(state);
  });
  const record = vi.fn(async (params: RecordCloudAgentWorktreeCleanupParams) => {
    const state = journals.get(params.worktreeId);
    if (!state) throw new Error('worktree_deletion_not_started');
    for (const item of params.runtimeLocations ?? []) {
      if (
        !state.runtimeLocations.some(
          current => current.sandboxId === item.sandboxId && current.provider === item.provider
        )
      ) {
        state.runtimeLocations.push(item);
      }
    }
    const completed = [...(state.manifest.completedRuntimeLocations ?? [])];
    if (
      params.completedRuntimeLocation &&
      !completed.some(
        item =>
          item.sandboxId === params.completedRuntimeLocation?.sandboxId &&
          item.provider === params.completedRuntimeLocation.provider
      )
    ) {
      completed.push(params.completedRuntimeLocation);
    }
    const sessions = [...state.manifest.sessions];
    for (const sessionId of [
      ...(params.sessionIds ?? []),
      ...(params.childSessions ?? []).map(child => child.sessionId),
    ]) {
      if (!sessions.some(session => session.sessionId === sessionId)) {
        sessions.push({ sessionId, cloudAgentSessionId: null });
      }
    }
    journals.set(params.worktreeId, {
      completed: false,
      manifest: {
        version: 1,
        sessions,
        ...(completed.length > 0 ? { completedRuntimeLocations: completed } : {}),
      },
      runtimeLocations: state.runtimeLocations,
    });
    return structuredClone(journals.get(params.worktreeId)!);
  });
  const deleteContent = vi.fn(async (params: { worktreeId: string }) => {
    const state = journals.get(params.worktreeId);
    if (!state) throw new Error('worktree_deletion_not_started');
    return {
      success: true as const,
      deletedSessionIds: state.manifest.sessions.map(session => session.sessionId),
    };
  });
  const complete = vi.fn(async (params: { worktreeId: string }) => {
    const state = journals.get(params.worktreeId);
    if (!state) throw new Error('worktree_deletion_not_started');
    journals.set(params.worktreeId, { ...state, completed: true });
    return {
      success: true as const,
      deletedSessionIds: state.manifest.sessions.map(session => session.sessionId),
    };
  });
  return { begin, record, deleteContent, complete };
}

function envWith(
  ingest: IngestFakes,
  cleanup: ReturnType<typeof vi.fn>,
  options: { failSessionFor?: string; locatedBySession?: boolean } = {}
): Env {
  return {
    SESSION_INGEST: {
      beginCloudAgentWorktreeDeletion: ingest.begin,
      recordCloudAgentWorktreeCleanup: ingest.record,
      deleteCloudAgentWorktreeContent: ingest.deleteContent,
      completeCloudAgentWorktreeDeletion: ingest.complete,
    },
    SANDBOX_CONTROL: { getByName: () => ({ deleteWorktreeResources: cleanup }) },
    SANDBOX_SESSION: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        beginWorktreeDeletion: async () => {
          if (options.failSessionFor && name.includes(options.failSessionFor)) {
            throw new Error('Worktree identity conflict');
          }
          return { location: options.locatedBySession ? location : null, children: [] };
        },
        finishWorktreeDeletion: async () => undefined,
      }),
    },
    CLOUD_AGENT_WORKSPACE: {
      idFromName: (name: string) => name,
      get: () => ({ markDeleted: async () => undefined }),
    },
  } as unknown as Env;
}

beforeAll(async () => {
  client = createDrizzleClient({ connectionString: connectionString(), ssl: false });
  vi.mocked(getPgDb).mockReturnValue(client.db);
  await client.db.insert(kilocode_users).values({
    id: ownerId,
    google_user_email: `${crypto.randomUUID()}@example.test`,
    google_user_name: 'Worktree deletion retry fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
});

beforeEach(() => {
  diagnostics.log.mockClear();
});

async function removeFixtures(fixtures: readonly Fixture[]): Promise<void> {
  const ids = fixtures.map(fixture => fixture.worktreeId);
  if (ids.length === 0) return;
  await client.db
    .delete(cli_sessions_v2)
    .where(inArray(cli_sessions_v2.cloud_agent_worktree_id, ids));
  await client.db
    .delete(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.worktree_id, ids));
}

afterAll(async () => {
  await client.db
    .delete(cli_sessions_v2)
    .where(inArray(cli_sessions_v2.cloud_agent_worktree_id, opened));
  await client.db
    .delete(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.worktree_id, opened));
  await client.db.delete(kilocode_users).where(eq(kilocode_users.id, ownerId));
  await client.pool.end();
});

it('retries a runtime the provider did not confirm and completes on the next sweep', async () => {
  const fixture = await insertDeletion(10 * 60_000, { contentCommitted: true });
  try {
    const ingest = fakeIngest([fixture]);
    const unconfirmed = vi.fn(async () => {
      throw new Error('Worktree provider stop is unconfirmed');
    });

    await resumePendingWorktreeDeletions(envWith(ingest, unconfirmed));
    expect(unconfirmed).toHaveBeenCalledOnce();
    expect(ingest.complete).not.toHaveBeenCalled();
    expect(diagnostics.log).toHaveBeenCalledWith(
      'worktree_deletion_retry',
      expect.objectContaining({ result: 'ok', due: 1, pending: 1, completed: 0 }),
      'info'
    );

    const confirmed = vi.fn(async (input: { sessionIds: string[] }) => ({
      deleted: true as const,
      sessionIds: input.sessionIds,
    }));
    await resumePendingWorktreeDeletions(envWith(ingest, confirmed));
    expect(confirmed).toHaveBeenCalledOnce();
    expect(confirmed.mock.calls[0]?.[0]).toMatchObject({
      location,
      sessionIds: [fixture.kiloSessionId],
    });
    expect(ingest.complete).toHaveBeenCalledOnce();
    expect(ingest.complete.mock.calls[0]?.[0]).toMatchObject({
      worktreeId: fixture.worktreeId,
      kiloUserId: ownerId,
    });
  } finally {
    await removeFixtures([fixture]);
  }
});

it('finishes an organization deletion after its owner lost the membership', async () => {
  const organizationId = crypto.randomUUID();
  await client.db
    .insert(organizations)
    .values({ id: organizationId, name: 'Deletion retry fixture' });
  const fixture = await insertDeletion(10 * 60_000, { contentCommitted: true, organizationId });
  try {
    const ingest = fakeIngest([fixture]);
    const cleanup = vi.fn(async (input: { sessionIds: string[] }) => ({
      deleted: true as const,
      sessionIds: input.sessionIds,
    }));

    await resumePendingWorktreeDeletions(envWith(ingest, cleanup));

    expect(cleanup).toHaveBeenCalledOnce();
    expect(ingest.complete).toHaveBeenCalledOnce();
  } finally {
    await removeFixtures([fixture]);
    await client.db.delete(organizations).where(eq(organizations.id, organizationId));
  }
});

it('resolves a runtime location the first attempt could not record', async () => {
  const fixture = await insertDeletion(10 * 60_000, { contentCommitted: true, unlocated: true });
  try {
    const ingest = fakeIngest([fixture]);
    const cleanup = vi.fn(async (input: { sessionIds: string[] }) => ({
      deleted: true as const,
      sessionIds: input.sessionIds,
    }));

    await resumePendingWorktreeDeletions(envWith(ingest, cleanup, { locatedBySession: true }));

    expect(cleanup).toHaveBeenCalledOnce();
    expect(cleanup.mock.calls[0]?.[0]).toMatchObject({ location });
    expect(ingest.complete).toHaveBeenCalledOnce();
  } finally {
    await removeFixtures([fixture]);
  }
});

it('leaves a deletion the request still owns, a completed deletion, an expired one and one whose content removal has not committed alone', async () => {
  const fresh = await insertDeletion(30_000, { contentCommitted: true });
  const completed = await insertDeletion(10 * 60_000, { completed: true });
  const expired = await insertDeletion(7 * 60 * 60_000, { contentCommitted: true });
  const uncommitted = await insertDeletion(10 * 60_000);
  try {
    const ingest = fakeIngest();
    const cleanup = vi.fn();

    await resumePendingWorktreeDeletions(envWith(ingest, cleanup));

    expect(ingest.begin).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(diagnostics.log).not.toHaveBeenCalledWith(
      'worktree_deletion_retry',
      expect.anything(),
      expect.anything()
    );
  } finally {
    await removeFixtures([fresh, completed, expired, uncommitted]);
  }
});

it('keeps a hard failure hard and still resumes another due deletion', async () => {
  const blocked = await insertDeletion(10 * 60_000, { contentCommitted: true });
  const healthy = await insertDeletion(10 * 60_000, { contentCommitted: true });
  try {
    const ingest = fakeIngest([blocked, healthy]);
    const cleanup = vi.fn(async (input: { sessionIds: string[] }) => ({
      deleted: true as const,
      sessionIds: input.sessionIds,
    }));

    await resumePendingWorktreeDeletions(
      envWith(ingest, cleanup, { failSessionFor: blocked.cloudAgentSessionId })
    );

    expect(ingest.complete).toHaveBeenCalledOnce();
    expect(ingest.complete.mock.calls[0]?.[0]).toMatchObject({ worktreeId: healthy.worktreeId });
    expect(diagnostics.log).toHaveBeenCalledWith(
      'worktree_deletion_retry',
      expect.objectContaining({
        worktreeId: blocked.worktreeId,
        result: 'failed',
        errorClass: 'TRPCError',
      }),
      'warn'
    );
    expect(diagnostics.log).toHaveBeenCalledWith(
      'worktree_deletion_retry',
      expect.objectContaining({ result: 'incomplete', due: 2, completed: 1, failed: 1 }),
      'warn'
    );
  } finally {
    await removeFixtures([blocked, healthy]);
  }
});
