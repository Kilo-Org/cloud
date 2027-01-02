/* eslint-disable drizzle/enforce-delete-with-where */
import { randomUUID } from 'node:crypto';
import { Client, db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { computeDatabaseUrl } from '@kilocode/db';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { agent_configs, kilocode_users, work_grant_root_retirements } from '@kilocode/db/schema';
import type { ReviewWorkGrantConsent } from '@/lib/code-reviews/work-grant-consent';
import { and, eq } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { UTS_WORK_GRANT_REVOKE_PATH } from '@kilocode/uts-contracts';
import {
  addPreEnrolledWorkGrants,
  retireUnusedWorkGrants,
  type PreEnrolledWorkGrants,
  type WorkGrantTarget,
} from './unattended-work-grants';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({
    environment: 'development',
    issuer: 'https://example.test',
  }),
  existingBrowserSessionSetup: () => ({
    environment: 'development',
    issuer: 'https://example.test',
  }),
  decodeBrowserSessionCookie: () => null,
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: () => Promise.resolve('fixture-service-token'),
  stsServiceToken: () => Promise.resolve('fixture-service-token'),
  stsServiceTokenFrom: () => Promise.resolve('fixture-service-token'),
}));

import {
  resetCodeReviewConfigForOwner,
  setAgentEnabledForOwner,
  upsertAgentConfigForOwner,
  type AgentConfigRow,
} from './agent-configs';
import {
  runWithConcurrentAgentConfigWrite,
  waitForAgentConfigLockWaiters,
} from './agent-config-lock-waiter';

const WORK_GRANT_REVOKE_URL = `https://example.test${UTS_WORK_GRANT_REVOKE_PATH}`;
const ONE_HOUR_MS = 60 * 60 * 1000;

function expectWorkGrantRevokeRequest(
  fetchSpy: jest.SpyInstance,
  grantId: string,
  target: WorkGrantTarget
) {
  const [[url, init]] = fetchSpy.mock.calls;
  expect(url).toBe(WORK_GRANT_REVOKE_URL);
  expect(init?.method).toBe('POST');
  expect(init?.body).toBe(JSON.stringify({ grant_id: grantId, target }));
}

async function seedConfig(userId: string, platform: string, config: Record<string, unknown>) {
  await db.insert(agent_configs).values({
    owned_by_user_id: userId,
    agent_type: 'code_review',
    platform,
    config,
    is_enabled: true,
    created_by: userId,
  });
}

it('keeps existing pre-enrolled grants and skips re-enrolling them', async () => {
  const existingTarget = `review-installation:${randomUUID()}` as WorkGrantTarget;
  const missingTarget = `review-installation:${randomUUID()}` as WorkGrantTarget;
  const existingGrant = { id: 'existing-grant', authorizer: 'authorizer' };
  const preEnrolled: PreEnrolledWorkGrants = new Map([[existingTarget, existingGrant]]);
  const requested: WorkGrantTarget[] = [];

  await addPreEnrolledWorkGrants(
    async target => {
      requested.push(target);
      return { id: `grant-${requested.length}`, authorizer: 'authorizer' };
    },
    preEnrolled,
    [existingTarget, missingTarget, missingTarget]
  );

  expect(requested).toEqual([missingTarget]);
  expect(preEnrolled.get(existingTarget)).toBe(existingGrant);
  expect(preEnrolled.get(missingTarget)).toEqual({ id: 'grant-1', authorizer: 'authorizer' });
});

it('reports a failed retirement outbox insert instead of swallowing it', async () => {
  const target = null as unknown as WorkGrantTarget;
  const grantId = randomUUID();
  const preEnrolled: PreEnrolledWorkGrants = new Map([
    [target, { id: grantId, authorizer: 'authorizer' }],
  ]);
  const capture = jest.mocked(captureException);
  capture.mockClear();
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await retireUnusedWorkGrants(preEnrolled, new Set());
    expectWorkGrantRevokeRequest(fetchSpy, grantId, target);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { operation: 'unattended-work-grants', step: 'record-unused-retirement' },
        extra: { targets: [target] },
      })
    );
  } finally {
    fetchSpy.mockRestore();
  }
});

it('reports failed retirement revokes for unused pre-enrolled grants', async () => {
  const target = `review-installation:${randomUUID()}` as WorkGrantTarget;
  const grantId = randomUUID();
  const preEnrolled: PreEnrolledWorkGrants = new Map([
    [target, { id: grantId, authorizer: 'authorizer' }],
  ]);
  const capture = jest.mocked(captureException);
  capture.mockClear();
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 500 }));
  try {
    await retireUnusedWorkGrants(preEnrolled, new Set());
    expectWorkGrantRevokeRequest(fetchSpy, grantId, target);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { operation: 'unattended-work-grants', step: 'publish-unused-retirement' },
        extra: expect.objectContaining({ failed: 1, recorded: true, targets: [target] }),
      })
    );
  } finally {
    fetchSpy.mockRestore();
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grantId));
  }
});

it('records failed unused retirements when the initial outbox insert fails', async () => {
  const target = `review-installation:${randomUUID()}` as WorkGrantTarget;
  const grantId = randomUUID();
  const preEnrolled: PreEnrolledWorkGrants = new Map([
    [target, { id: grantId, authorizer: 'authorizer' }],
  ]);
  const capture = jest.mocked(captureException);
  capture.mockClear();
  const insert = jest.spyOn(db, 'insert');
  insert.mockImplementationOnce(() => {
    throw new Error('outbox insert failed');
  });
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 500 }));
  try {
    await retireUnusedWorkGrants(preEnrolled, new Set());
    expect(insert).toHaveBeenCalledTimes(2);
    expectWorkGrantRevokeRequest(fetchSpy, grantId, target);
    const recorded = await db.query.work_grant_root_retirements.findFirst({
      where: eq(work_grant_root_retirements.grant_id, grantId),
    });
    expect(recorded).toMatchObject({ grant_id: grantId, target });
    if (!recorded) throw new Error('Expected a recorded retirement');
    expect(Date.parse(recorded.due_at) - Date.now()).toBeGreaterThan(ONE_HOUR_MS - 10 * 60 * 1000);
    expect(Date.parse(recorded.due_at) - Date.now()).toBeLessThan(ONE_HOUR_MS + 10 * 60 * 1000);
    expect(capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { operation: 'unattended-work-grants', step: 'record-unused-retirement' },
        extra: { targets: [target] },
      })
    );
    expect(capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { operation: 'unattended-work-grants', step: 'publish-unused-retirement' },
        extra: expect.objectContaining({ failed: 1, recorded: true, targets: [target] }),
      })
    );
  } finally {
    insert.mockRestore();
    fetchSpy.mockRestore();
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grantId));
  }
});

it('re-records a failed outbox insert with backoff when the revoke returns 404', async () => {
  const target = `review-installation:${randomUUID()}` as WorkGrantTarget;
  const grantId = randomUUID();
  const preEnrolled: PreEnrolledWorkGrants = new Map([
    [target, { id: grantId, authorizer: 'authorizer' }],
  ]);
  const capture = jest.mocked(captureException);
  capture.mockClear();
  const insert = jest.spyOn(db, 'insert');
  insert.mockImplementationOnce(() => {
    throw new Error('outbox insert failed');
  });
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 404 }));
  try {
    await retireUnusedWorkGrants(preEnrolled, new Set());
    expectWorkGrantRevokeRequest(fetchSpy, grantId, target);
    expect(insert).toHaveBeenCalledTimes(2);
    const recorded = await db.query.work_grant_root_retirements.findFirst({
      where: eq(work_grant_root_retirements.grant_id, grantId),
    });
    expect(recorded).toMatchObject({ grant_id: grantId, target });
    if (!recorded) throw new Error('Expected a recorded retirement');
    expect(Date.parse(recorded.due_at) - Date.now()).toBeGreaterThan(ONE_HOUR_MS - 10 * 60 * 1000);
    expect(Date.parse(recorded.due_at) - Date.now()).toBeLessThan(ONE_HOUR_MS + 10 * 60 * 1000);
    expect(capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { operation: 'unattended-work-grants', step: 'record-unused-retirement' },
        extra: { targets: [target] },
      })
    );
    expect(capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { operation: 'unattended-work-grants', step: 'publish-unused-retirement' },
        extra: expect.objectContaining({ failed: 1, recorded: true, targets: [target] }),
      })
    );
  } finally {
    insert.mockRestore();
    fetchSpy.mockRestore();
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grantId));
  }
});

async function readConfig(userId: string, platform: string) {
  return db.query.agent_configs.findFirst({
    where: and(
      eq(agent_configs.agent_type, 'code_review'),
      eq(agent_configs.platform, platform),
      eq(agent_configs.owned_by_user_id, userId)
    ),
  });
}

describe('resetCodeReviewConfigForOwner', () => {
  afterEach(async () => {
    await db.delete(agent_configs);
    await db.delete(kilocode_users);
  });

  it('returns false and creates no row when the owner has none', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };

    await expect(resetCodeReviewConfigForOwner(owner, 'github')).resolves.toBe(false);

    const rows = await db
      .select({ id: agent_configs.id })
      .from(agent_configs)
      .where(eq(agent_configs.owned_by_user_id, user.id));
    expect(rows).toHaveLength(0);
  });

  it('resets only the repository selection for GitHub and keeps the other keys', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await seedConfig(user.id, 'github', {
      selected_repository_ids: ['r1'],
      manually_added_repositories: [{ full_name: 'a/b' }],
      repository_selection_mode: 'all',
      custom_instructions: 'keep',
      focus_areas: ['security'],
      review_style: 'strict',
      review_memory_enabled: true,
    });

    await expect(resetCodeReviewConfigForOwner(owner, 'github')).resolves.toBe(true);

    const row = await readConfig(user.id, 'github');
    expect(row?.is_enabled).toBe(false);
    expect(row?.config).toEqual({
      selected_repository_ids: [],
      manually_added_repositories: [],
      repository_selection_mode: 'all',
      custom_instructions: 'keep',
      focus_areas: ['security'],
      review_style: 'strict',
      review_memory_enabled: true,
    });
  });

  it('forces the GitLab repository selection mode to selected and keeps the other keys', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await seedConfig(user.id, 'gitlab', {
      selected_repository_ids: ['r1'],
      manually_added_repositories: [{ full_name: 'a/b' }],
      repository_selection_mode: 'all',
      custom_instructions: 'keep',
      focus_areas: ['security'],
    });

    await expect(resetCodeReviewConfigForOwner(owner, 'gitlab')).resolves.toBe(true);

    const row = await readConfig(user.id, 'gitlab');
    expect(row?.is_enabled).toBe(false);
    expect(row?.config).toEqual({
      selected_repository_ids: [],
      manually_added_repositories: [],
      repository_selection_mode: 'selected',
      custom_instructions: 'keep',
      focus_areas: ['security'],
    });
  });

  it('keeps a key another writer saved while the reset waits on the row', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await seedConfig(user.id, 'github', {
      selected_repository_ids: ['r1'],
      manually_added_repositories: [{ full_name: 'a/b' }],
      repository_selection_mode: 'all',
      custom_instructions: 'before',
    });

    const blocker = new Client({ connectionString: computeDatabaseUrl() });
    const monitor = new Client({ connectionString: computeDatabaseUrl() });
    let pending: Promise<boolean> | undefined;
    try {
      await blocker.connect();
      await monitor.connect();
      await blocker.query('BEGIN');
      await blocker.query(
        `UPDATE agent_configs
            SET config = config || '{"custom_instructions":"concurrent save"}'::jsonb,
                is_enabled = is_enabled
          WHERE owned_by_user_id = $1
            AND agent_type = 'code_review'
            AND platform = 'github'`,
        [user.id]
      );

      pending = resetCodeReviewConfigForOwner(owner, 'github');

      await waitForAgentConfigLockWaiters(monitor);
      await blocker.query('COMMIT');
      await expect(pending).resolves.toBe(true);
    } finally {
      await blocker.end().catch(() => undefined);
      await monitor.end().catch(() => undefined);
      if (pending) {
        await pending.catch(() => undefined);
      }
    }

    const row = await readConfig(user.id, 'github');
    expect(row?.is_enabled).toBe(false);
    expect(row?.config).toEqual({
      selected_repository_ids: [],
      manually_added_repositories: [],
      repository_selection_mode: 'all',
      custom_instructions: 'concurrent save',
    });
  });
});

describe('upsertAgentConfigForOwner code-review exclusion preservation', () => {
  afterEach(async () => {
    await db.delete(agent_configs);
    await db.delete(kilocode_users);
  });

  it('keeps a concurrently written list the new config omits and replaces the explicit empty list', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await seedConfig(user.id, 'github', {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'test-model',
      excluded_base_branches: ['seed-global'],
      repository_excluded_base_branches: [
        { repository_id: 1, repo_full_name: 'acme/seed', branches: ['seed-repo'] },
      ],
    });

    await runWithConcurrentAgentConfigWrite({
      owner,
      platform: 'github',
      concurrentConfigPatch: {
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent-repo'] },
        ],
      },
      settingsCall: () =>
        upsertAgentConfigForOwner({
          owner,
          agentType: 'code_review',
          platform: 'github',
          config: {
            review_style: 'balanced',
            focus_areas: [],
            model_slug: 'test-model',
            // The global list is explicitly cleared; the repository list is omitted.
            excluded_base_branches: [],
          },
          preserveCodeReviewFeatureSettings: true,
          createdBy: user.id,
        }),
    });

    const row = await readConfig(user.id, 'github');
    expect(row?.config).toEqual(
      expect.objectContaining({
        excluded_base_branches: [],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent-repo'] },
        ],
      })
    );
  });

  it('keeps both concurrent lists when the new config omits both', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await seedConfig(user.id, 'github', {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'test-model',
    });

    await runWithConcurrentAgentConfigWrite({
      owner,
      platform: 'github',
      concurrentConfigPatch: {
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent-repo'] },
        ],
      },
      settingsCall: () =>
        upsertAgentConfigForOwner({
          owner,
          agentType: 'code_review',
          platform: 'github',
          config: { review_style: 'strict', focus_areas: [], model_slug: 'test-model' },
          preserveCodeReviewFeatureSettings: true,
          createdBy: user.id,
        }),
    });

    const row = await readConfig(user.id, 'github');
    expect(row?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent-repo'] },
        ],
      })
    );
  });
});

it('returns no row and retires pre-enrolled grants when enabling a missing config', async () => {
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const target = `review-installation:${randomUUID()}` as WorkGrantTarget;
  const grantId = randomUUID();
  const preEnrolled: PreEnrolledWorkGrants = new Map([
    [target, { id: grantId, authorizer: user.id }],
  ]);
  const consent: ReviewWorkGrantConsent = Object.assign(async () => async () => [], {
    prepare: async () => ({
      preEnrolled,
      enroll: async () => {},
    }),
  });
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 503 }));
  try {
    const result = await setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent);
    expect(result.id).toBeUndefined();
    expect(result.predecessor).toBeUndefined();
    expect(
      await db.query.work_grant_root_retirements.findFirst({
        where: eq(work_grant_root_retirements.grant_id, grantId),
      })
    ).toMatchObject({ grant_id: grantId, target, authorizer_id: user.id });
  } finally {
    fetchSpy.mockRestore();
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grantId));
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('settles consent against the locked predecessor row instead of re-reading after consent', async () => {
  const user = await insertTestUser();
  const owner = { type: 'user', id: user.id } as const;
  await seedConfig(user.id, 'github', { focus_areas: ['security'] });
  let consentPreviousConfig: unknown;
  const consent: ReviewWorkGrantConsent = Object.assign(
    async (tx: DrizzleTransaction) => {
      await tx
        .update(agent_configs)
        .set({ config: { focus_areas: ['changed-during-consent'] } })
        .where(eq(agent_configs.owned_by_user_id, user.id));
      return async (_row: AgentConfigRow, previous?: AgentConfigRow) => {
        consentPreviousConfig = previous?.config;
        return [];
      };
    },
    {
      prepare: async () => ({
        preEnrolled: new Map(),
        enroll: async () => {},
      }),
    }
  );
  try {
    const result = await upsertAgentConfigForOwner({
      owner,
      agentType: 'code_review',
      platform: 'github',
      config: { focus_areas: ['new'] },
      workGrantConsent: consent,
      createdBy: user.id,
    });
    expect(consentPreviousConfig).toEqual({ focus_areas: ['security'] });
    expect(result.predecessor?.config).toEqual({ focus_areas: ['security'] });
  } finally {
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});

it('cannot reuse a GitLab project grant revision after removing a project or turning reviews off', async () => {
  const user = await insertTestUser();
  const owner = { type: 'user', id: user.id } as const;
  const selection = { repository_selection_mode: 'selected', selected_repository_ids: [42] };
  await seedConfig(user.id, 'gitlab', selection);
  const save = (config: Record<string, unknown>) =>
    upsertAgentConfigForOwner({
      owner,
      agentType: 'code_review',
      platform: 'gitlab',
      config,
      createdBy: user.id,
    });
  const before = await readConfig(user.id, 'gitlab');
  await save({ ...selection, focus_areas: ['security'] });
  expect((await readConfig(user.id, 'gitlab'))?.config_revision).toBe(before?.config_revision);
  await save({ ...selection, selected_repository_ids: [] });
  await save(selection);
  const reselected = await readConfig(user.id, 'gitlab');
  expect(reselected?.config_revision).not.toBe(before?.config_revision);
  expect(reselected?.config).toMatchObject(selection);

  await setAgentEnabledForOwner(owner, 'code_review', 'gitlab', false);
  await setAgentEnabledForOwner(owner, 'code_review', 'gitlab', true);
  const reenabled = await readConfig(user.id, 'gitlab');
  expect(reenabled?.is_enabled).toBe(true);
  expect(reenabled?.config_revision).not.toBe(reselected?.config_revision);
});

describe('code-review action-required state clearing', () => {
  afterEach(async () => {
    await db.delete(agent_configs);
    await db.delete(kilocode_users);
  });

  it('clears only the action-required key atomically when enabling a disabled config', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {},
      is_enabled: false,
      created_by: user.id,
      runtime_state: {
        code_review_action_required: { reason: 'github_installation_required' },
        keep_me: { preserved: true },
      },
    });

    await setAgentEnabledForOwner(owner, 'code_review', 'github', true);

    const row = await readConfig(user.id, 'github');
    expect(row?.is_enabled).toBe(true);
    expect(row?.runtime_state).toEqual({ keep_me: { preserved: true } });
  });

  it('does not clear action-required state when a config save omits isEnabled', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    const runtimeState = {
      code_review_action_required: { reason: 'github_installation_required' },
      keep_me: { preserved: true },
    };
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {},
      is_enabled: false,
      created_by: user.id,
      runtime_state: runtimeState,
    });

    await upsertAgentConfigForOwner({
      owner,
      agentType: 'code_review',
      platform: 'github',
      config: { review_style: 'strict' },
      createdBy: user.id,
    });

    const row = await readConfig(user.id, 'github');
    expect(row?.is_enabled).toBe(false);
    expect(row?.runtime_state).toEqual(runtimeState);
  });

  it('clears action-required state when an upsert supplies isEnabled', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {},
      is_enabled: false,
      created_by: user.id,
      runtime_state: {
        code_review_action_required: { reason: 'github_installation_required' },
        keep_me: { preserved: true },
      },
    });

    await upsertAgentConfigForOwner({
      owner,
      agentType: 'code_review',
      platform: 'github',
      config: { review_style: 'strict' },
      isEnabled: true,
      createdBy: user.id,
    });

    const row = await readConfig(user.id, 'github');
    expect(row?.is_enabled).toBe(true);
    expect(row?.runtime_state).toEqual({ keep_me: { preserved: true } });
  });

  it('runs work-grant reconciliation when an upsert enables a disabled config while preserving selection', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { repository_selection_mode: 'all' },
      is_enabled: false,
      created_by: user.id,
    });
    let consentApplied = false;
    const consent: ReviewWorkGrantConsent = Object.assign(
      async () => async () => {
        consentApplied = true;
        return [];
      },
      {
        prepare: async () => ({
          preEnrolled: new Map(),
          enroll: async () => {},
        }),
      }
    );

    await upsertAgentConfigForOwner({
      owner,
      agentType: 'code_review',
      platform: 'github',
      config: { repository_selection_mode: 'all' },
      isEnabled: true,
      preserveCodeReviewRepositorySelection: true,
      workGrantConsent: consent,
      createdBy: user.id,
    });

    expect(consentApplied).toBe(true);
  });

  it('defers clearing action-required state for a deferred upsert enable until settlement', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
      },
      is_enabled: false,
      created_by: user.id,
      runtime_state: {
        code_review_action_required: { reason: 'gitlab_project_access_required' },
        keep_me: { preserved: true },
      },
    });

    const enabled = await upsertAgentConfigForOwner({
      owner,
      agentType: 'code_review',
      platform: 'gitlab',
      config: {
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
      },
      isEnabled: true,
      deferRetirements: true,
      createdBy: user.id,
    });

    expect((await readConfig(user.id, 'gitlab'))?.runtime_state).toEqual({
      code_review_action_required: { reason: 'gitlab_project_access_required' },
      keep_me: { preserved: true },
    });

    const settlement = await enabled.runDeferredSettlement();
    expect(settlement.outcome).toBe('staged');

    const row = await readConfig(user.id, 'gitlab');
    expect(row?.is_enabled).toBe(true);
    expect(row?.runtime_state).toEqual({ keep_me: { preserved: true } });
  });

  it('clears action-required state in the deferred GitLab settlement, not the initial enable write', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
      },
      is_enabled: false,
      created_by: user.id,
      runtime_state: {
        code_review_action_required: { reason: 'gitlab_project_access_required' },
        keep_me: { preserved: true },
      },
    });

    const enabled = await setAgentEnabledForOwner(owner, 'code_review', 'gitlab', true, undefined, {
      deferRetirements: true,
    });

    expect((await readConfig(user.id, 'gitlab'))?.runtime_state).toEqual({
      code_review_action_required: { reason: 'gitlab_project_access_required' },
      keep_me: { preserved: true },
    });

    const settlement = await enabled.runDeferredSettlement();
    expect(settlement.outcome).toBe('staged');

    const row = await readConfig(user.id, 'gitlab');
    expect(row?.is_enabled).toBe(true);
    expect(row?.runtime_state).toEqual({ keep_me: { preserved: true } });
  });
});
