import { and, eq, isNull, or } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';

import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import {
  cloudAgentSessionScopeAssertionSchema,
  cloudAgentSessionScopeHeaders,
  cloudAgentSessionScopeProtocolVersion,
  cloudAgentSessionScopeProtocolVersionV2,
  cloudAgentSessionScopeV2Headers,
  containedKiloSessionIdSchema,
  parseCloudAgentSessionScopeV2Headers,
  type CloudAgentSessionScopeAssertion,
  type CloudAgentSessionScopeV2,
} from '@kilocode/session-ingest-contracts';
import {
  hasOrganizationAccess,
  stubRetryForDeadline,
  withCallScope,
  zodJsonValidator,
} from '@kilocode/worker-utils';

import { getSessionAccessCacheDO, type CachedScopedChildAccess } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { handleDirectIngestRequest } from '../ingest/direct-ingest';
import { mapSessionEventRow, notifyUserSessionEvent } from '../session-events';
import {
  resolveScopedChildSession,
  resolveScopedChildSessionCacheHit,
  resolveScopedCreateParent,
  scopedSessionCondition,
  worktreeScopeCondition,
} from '../services/cloud-agent-worktree-scope';
import { getSessionExport } from '../services/session-export';
import { resolveAccessibleKiloSession } from '../services/session-access';
import {
  checkLegacyOrganizationSso,
  type LegacyOrganizationSsoOutcome,
} from '../services/legacy-organization-sso';
import {
  readCommittedSessionRetirement,
  sessionRetirementForCreation,
} from '../services/session-creation-fence';
import { applyReportedSessionTitle, reportSessionTitleSchema } from '../services/session-title';
import { canCreateCliSessionForUser } from '../services/user-session-admission';
import { isWorktreeDeleting } from '../services/worktree-deletion';
import type { ApiContext } from './api';
import {
  enforceLegacyOrganizationSso,
  legacyOrganizationSsoRefusal,
  readLegacyOrganizationSsoRequest,
} from './legacy-organization-sso';
import { buildDirectIngestRequest, getOptionalExecutionContext } from './request-helpers';

const createScopedSessionSchema = z
  .object({
    sessionId: containedKiloSessionIdSchema,
    parentSessionId: containedKiloSessionIdSchema.optional(),
  })
  .strict();

type ScopedCreateBody = z.infer<typeof createScopedSessionSchema>;

export const cloudAgentSessionScopeApi = new Hono<ApiContext>();

class ScopedCreateSsoRefusal extends Error {
  constructor(readonly status: 'sso_required' | 'sso_unavailable') {
    super(status);
  }
}

function legacyOrganizationScopeRefusal(
  c: Context<ApiContext>,
  assertedOrganizationId: string | null
): Response | null {
  const legacyOrganizationId = c.get('legacyOrganizationId');
  if (
    legacyOrganizationId !== undefined &&
    (assertedOrganizationId === null ||
      assertedOrganizationId.toLowerCase() !== legacyOrganizationId)
  ) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  return null;
}

type ScopedRequestAssertion =
  | { kind: 'v1'; data: CloudAgentSessionScopeAssertion }
  | { kind: 'v2'; data: CloudAgentSessionScopeV2 }
  | { kind: 'invalid' };

function getScopeAssertion(c: Context<ApiContext>): ScopedRequestAssertion {
  const protocolVersion = c.req.header(cloudAgentSessionScopeHeaders.protocolVersion);
  if (protocolVersion === cloudAgentSessionScopeProtocolVersion) {
    const parsed = cloudAgentSessionScopeAssertionSchema.safeParse({
      cloudAgentSessionId: c.req.header(cloudAgentSessionScopeHeaders.cloudAgentSessionId),
      rootKiloSessionId: c.req.header(cloudAgentSessionScopeHeaders.rootKiloSessionId),
      protocolVersion,
    });
    return parsed.success ? { kind: 'v1', data: parsed.data } : { kind: 'invalid' };
  }
  if (protocolVersion !== cloudAgentSessionScopeProtocolVersionV2) return { kind: 'invalid' };

  const parsed = parseCloudAgentSessionScopeV2Headers({
    worktreeId: c.req.header(cloudAgentSessionScopeV2Headers.worktreeId),
    expectedOrganization: c.req.header(cloudAgentSessionScopeV2Headers.expectedOrganization),
    memberRootKiloSessionIds: c.req.header(
      cloudAgentSessionScopeV2Headers.memberRootKiloSessionIds
    ),
  });
  return parsed.kind === 'ok' ? { kind: 'v2', data: parsed.scope } : { kind: 'invalid' };
}

function invalidAssertion(c: Context<ApiContext>) {
  return c.json({ success: false, error: 'Invalid Cloud Agent session scope assertion' }, 400);
}

async function readCreateCacheEpoch(
  c: Context<ApiContext>,
  kiloUserId: string
): Promise<number | undefined> {
  const deadlineAt = Date.now() + 2_000;
  try {
    return await withCallScope({ deadlineAt }, () =>
      getSessionAccessCacheDO(
        c.env,
        { kiloUserId },
        { retry: stubRetryForDeadline(deadlineAt) }
      ).getInvalidationEpoch()
    );
  } catch {
    return undefined;
  }
}

type CreateCacheEpochRead = {
  promise: Promise<number | undefined>;
  isSettled: () => boolean;
  settledEpoch: () => number | undefined;
};

function startCreateCacheEpochRead(
  c: Context<ApiContext>,
  kiloUserId: string
): CreateCacheEpochRead {
  const deadlineAt = Date.now() + 2_000;
  let settled = false;
  let epoch: number | undefined;
  let resolvePromise!: (value: number | undefined) => void;
  const promise = new Promise<number | undefined>(resolve => {
    resolvePromise = resolve;
  });
  const timer = setTimeout(() => settle(undefined), Math.max(0, deadlineAt - Date.now()));
  const settle = (value: number | undefined) => {
    if (settled) return;
    settled = true;
    epoch = value;
    clearTimeout(timer);
    resolvePromise(value);
  };
  try {
    const epochPromise = getSessionAccessCacheDO(
      c.env,
      { kiloUserId },
      { retry: stubRetryForDeadline(deadlineAt) }
    ).getInvalidationEpoch();
    void Promise.resolve(epochPromise).then(
      value => settle(Date.now() >= deadlineAt ? undefined : value),
      () => settle(undefined)
    );
  } catch {
    settle(undefined);
  }
  return {
    promise,
    isSettled: () => settled,
    settledEpoch: () => (settled ? epoch : undefined),
  };
}

function retainPendingCacheEpoch(c: Context<ApiContext>, epochRead: CreateCacheEpochRead) {
  if (epochRead.isSettled()) return;
  const task = epochRead.promise.then(() => undefined);
  const executionContext = getOptionalExecutionContext(c);
  if (executionContext) executionContext.waitUntil(task);
  else void task;
}

async function handleV1Create(
  c: Context<ApiContext>,
  assertion: CloudAgentSessionScopeAssertion,
  body: ScopedCreateBody
) {
  if (body.sessionId === assertion.rootKiloSessionId) {
    return c.json({ success: false, error: 'Root session must use the public route' }, 400);
  }

  const kiloUserId = c.get('user_id');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const parentSessionId = body.parentSessionId ?? assertion.rootKiloSessionId;
  const epochRead = startCreateCacheEpochRead(c, kiloUserId);
  // Let an already-settled epoch publish before the transaction snapshots it, without
  // holding the transaction open or waiting for an in-flight epoch.
  await Promise.resolve();
  let cacheEpoch: number | undefined;
  let result: Awaited<ReturnType<typeof runV1CreateTransaction>>;
  try {
    result = await runV1CreateTransaction(c, db, {
      assertion,
      body,
      kiloUserId,
      legacyOrganizationId,
      parentSessionId,
      captureCacheEpoch: () => {
        cacheEpoch = epochRead.settledEpoch();
      },
    });
  } catch (error) {
    retainPendingCacheEpoch(c, epochRead);
    if (error instanceof ScopedCreateSsoRefusal) {
      return legacyOrganizationSsoRefusal(
        c,
        error.status === 'sso_required' ? 'sso_required' : 'unavailable'
      ) as Response;
    }
    throw error;
  }
  retainPendingCacheEpoch(c, epochRead);

  if (result.status === 'adopted') {
    try {
      const connection = getUserConnectionDO(c.env, { kiloUserId });
      if (typeof connection.invalidatePersonalRelayLineage === 'function') {
        await connection.invalidatePersonalRelayLineage();
      }
    } catch (error) {
      console.error('Failed to invalidate personal relay lineage after scoped adoption', {
        kiloUserId,
        sessionId: body.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return respondToV1Create(c, assertion, body.sessionId, result, cacheEpoch);
}

function runV1CreateTransaction(
  c: Context<ApiContext>,
  db: ReturnType<typeof getWorkerDb>,
  params: {
    assertion: CloudAgentSessionScopeAssertion;
    body: ScopedCreateBody;
    kiloUserId: string;
    legacyOrganizationId: string | undefined;
    parentSessionId: string;
    captureCacheEpoch?: () => void;
  }
) {
  const { assertion, body, kiloUserId, legacyOrganizationId, parentSessionId } = params;
  return db.transaction(async tx => {
    params.captureCacheEpoch?.();
    const retirement = await sessionRetirementForCreation(tx, {
      kiloUserId,
      sessionId: body.sessionId,
      parentSessionId,
    });
    if (retirement.kind === 'retired') return { status: 'session_deleted' } as const;
    if (!(await canCreateCliSessionForUser(tx, kiloUserId))) {
      return { status: 'user_not_admitted' } as const;
    }

    const [root] = await tx
      .select({
        sessionId: cli_sessions_v2.session_id,
        organizationId: cli_sessions_v2.organization_id,
        cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
        worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, assertion.rootKiloSessionId),
          eq(cli_sessions_v2.kilo_user_id, kiloUserId),
          eq(cli_sessions_v2.cloud_agent_session_id, assertion.cloudAgentSessionId),
          isNull(cli_sessions_v2.parent_session_id),
          legacyOrganizationId !== undefined
            ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
            : undefined,
          or(
            isNull(cli_sessions_v2.cloud_agent_session_scope_id),
            eq(cli_sessions_v2.cloud_agent_session_scope_id, assertion.cloudAgentSessionId)
          )
        )
      )
      .limit(1)
      .for('update');

    if (!root || (root.worktreeId && (await isWorktreeDeleting(tx, root.worktreeId)))) {
      return { status: 'root_not_found' } as const;
    }
    if (
      root.organizationId !== null &&
      !(await hasOrganizationAccess(tx, {
        kiloUserId,
        organizationId: root.organizationId,
      }))
    ) {
      return { status: 'root_not_found' } as const;
    }
    const rootSsoOutcome = await checkLegacyOrganizationSso({
      db: tx,
      kiloUserId,
      organizationId: root.organizationId,
      ...readLegacyOrganizationSsoRequest(c),
    });
    if (rootSsoOutcome === 'sso_required') throw new ScopedCreateSsoRefusal('sso_required');
    if (rootSsoOutcome === 'unavailable') throw new ScopedCreateSsoRefusal('sso_unavailable');

    if (root.cloudAgentSessionScopeId === null) {
      await tx
        .update(cli_sessions_v2)
        .set({ cloud_agent_session_scope_id: assertion.cloudAgentSessionId })
        .where(
          and(
            eq(cli_sessions_v2.session_id, assertion.rootKiloSessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            isNull(cli_sessions_v2.cloud_agent_session_scope_id)
          )
        );
    }

    if (parentSessionId === body.sessionId) return { status: 'conflict' } as const;
    if (parentSessionId !== assertion.rootKiloSessionId) {
      const [parent] = await tx
        .select({ sessionId: cli_sessions_v2.session_id })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, parentSessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            eq(cli_sessions_v2.cloud_agent_session_scope_id, assertion.cloudAgentSessionId),
            root.organizationId === null
              ? isNull(cli_sessions_v2.organization_id)
              : eq(cli_sessions_v2.organization_id, root.organizationId),
            root.worktreeId
              ? eq(cli_sessions_v2.cloud_agent_worktree_id, root.worktreeId)
              : isNull(cli_sessions_v2.cloud_agent_worktree_id)
          )
        )
        .limit(1);
      if (!parent) return { status: 'conflict' } as const;
    }

    const [created] = await tx
      .insert(cli_sessions_v2)
      .values({
        session_id: body.sessionId,
        kilo_user_id: kiloUserId,
        parent_session_id: parentSessionId,
        organization_id: root.organizationId,
        cloud_agent_session_id: null,
        cloud_agent_session_scope_id: assertion.cloudAgentSessionId,
        cloud_agent_worktree_id: root.worktreeId,
      })
      .onConflictDoNothing({
        target: [cli_sessions_v2.session_id, cli_sessions_v2.kilo_user_id],
      })
      .returning();

    if (created) return { status: 'created', row: created } as const;

    const [existing] = await tx
      .select()
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, body.sessionId),
          eq(cli_sessions_v2.kilo_user_id, kiloUserId),
          legacyOrganizationId !== undefined
            ? or(
                eq(cli_sessions_v2.organization_id, legacyOrganizationId),
                isNull(cli_sessions_v2.organization_id)
              )
            : undefined
        )
      )
      .limit(1)
      .for('update');

    if (!existing || existing.cloud_agent_session_id !== null) {
      return { status: 'conflict' } as const;
    }
    if (
      c.req.header(cloudAgentSessionScopeHeaders.trustedLineage) === '1' &&
      body.parentSessionId !== undefined &&
      existing.cloud_agent_session_scope_id === null &&
      existing.cloud_agent_worktree_id === null &&
      (existing.parent_session_id === null || existing.parent_session_id === parentSessionId) &&
      (existing.organization_id === null || existing.organization_id === root.organizationId)
    ) {
      const [adopted] = await tx
        .update(cli_sessions_v2)
        .set({
          parent_session_id: parentSessionId,
          cloud_agent_session_scope_id: assertion.cloudAgentSessionId,
          cloud_agent_worktree_id: root.worktreeId ?? null,
          ...(existing.organization_id !== root.organizationId
            ? { organization_id: root.organizationId }
            : {}),
        })
        .where(
          and(
            eq(cli_sessions_v2.session_id, body.sessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            isNull(cli_sessions_v2.cloud_agent_session_id),
            isNull(cli_sessions_v2.cloud_agent_session_scope_id),
            isNull(cli_sessions_v2.cloud_agent_worktree_id)
          )
        )
        .returning();
      return adopted
        ? ({ status: 'adopted', row: adopted } as const)
        : ({ status: 'conflict' } as const);
    }
    if (
      existing.parent_session_id === null ||
      existing.cloud_agent_session_scope_id !== assertion.cloudAgentSessionId ||
      existing.organization_id !== root.organizationId ||
      (existing.cloud_agent_worktree_id != null &&
        existing.cloud_agent_worktree_id !== (root.worktreeId ?? null))
    ) {
      return { status: 'conflict' } as const;
    }
    if (
      existing.organization_id !== null &&
      !(await hasOrganizationAccess(tx, {
        kiloUserId,
        organizationId: existing.organization_id,
      }))
    ) {
      return { status: 'root_not_found' } as const;
    }
    if (root.worktreeId && existing.cloud_agent_worktree_id === null) {
      const [healed] = await tx
        .update(cli_sessions_v2)
        .set({ cloud_agent_worktree_id: root.worktreeId })
        .where(
          and(
            eq(cli_sessions_v2.session_id, body.sessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            eq(cli_sessions_v2.cloud_agent_session_scope_id, assertion.cloudAgentSessionId),
            isNull(cli_sessions_v2.cloud_agent_worktree_id)
          )
        )
        .returning();
      return healed
        ? ({ status: 'adopted', row: healed } as const)
        : ({ status: 'conflict' } as const);
    }
    return { status: 'existing', row: existing } as const;
  });
}

async function handleV2Create(
  c: Context<ApiContext>,
  assertion: CloudAgentSessionScopeV2,
  body: ScopedCreateBody
) {
  const parentSessionId = body.parentSessionId;
  if (parentSessionId === undefined) {
    return c.json({ success: false, error: 'parentSessionId is required' }, 400);
  }
  if (
    parentSessionId === body.sessionId ||
    assertion.memberRootKiloSessionIds.includes(body.sessionId)
  ) {
    return c.json({ success: false, error: 'session_scope_conflict' }, 409);
  }

  const assertedOrganizationRefusal = legacyOrganizationScopeRefusal(c, assertion.organizationId);
  if (assertedOrganizationRefusal) return assertedOrganizationRefusal;
  const kiloUserId = c.get('user_id');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  const cacheEpochPromise = readCreateCacheEpoch(c, kiloUserId);
  const ssoOutcome = await checkLegacyOrganizationSso({
    connectionString: c.env.HYPERDRIVE.connectionString,
    kiloUserId,
    organizationId: assertion.organizationId,
    ...readLegacyOrganizationSsoRequest(c),
  });
  if (ssoOutcome === 'sso_required' || ssoOutcome === 'unavailable') {
    const executionContext = getOptionalExecutionContext(c);
    if (executionContext) {
      executionContext.waitUntil(cacheEpochPromise.then(() => undefined));
    }
    return legacyOrganizationSsoRefusal(
      c,
      ssoOutcome === 'sso_required' ? 'sso_required' : 'unavailable'
    ) as Response;
  }
  const cacheEpoch = await cacheEpochPromise;
  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const result = await db.transaction(async tx => {
    const retirement = await sessionRetirementForCreation(tx, {
      kiloUserId,
      sessionId: body.sessionId,
      parentSessionId,
    });
    if (retirement.kind === 'retired') return { status: 'session_deleted' } as const;

    const parentResolution = await resolveScopedCreateParent(tx, {
      kiloUserId,
      parentSessionId,
      scope: assertion,
    });
    if (parentResolution.kind !== 'ok') return { status: 'parent_not_found' } as const;
    if (!(await canCreateCliSessionForUser(tx, kiloUserId))) {
      return { status: 'user_not_admitted' } as const;
    }
    const { parent, memberRoot, memberRootScopeId } = parentResolution;
    const childScopeId = parent.cloudAgentSessionScopeId ?? memberRootScopeId;

    const [lockedRoot] = await tx
      .select({ sessionId: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, memberRoot.sessionId),
          worktreeScopeCondition(kiloUserId, assertion),
          isNull(cli_sessions_v2.parent_session_id)
        )
      )
      .limit(1)
      .for('update');
    if (!lockedRoot) return { status: 'root_not_found' } as const;

    if (await isWorktreeDeleting(tx, assertion.worktreeId)) {
      return { status: 'worktree_deleting' } as const;
    }

    if (memberRoot.cloudAgentSessionScopeId === null && memberRoot.cloudAgentSessionId !== null) {
      await tx
        .update(cli_sessions_v2)
        .set({ cloud_agent_session_scope_id: memberRoot.cloudAgentSessionId })
        .where(
          and(
            eq(cli_sessions_v2.session_id, memberRoot.sessionId),
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            isNull(cli_sessions_v2.cloud_agent_session_scope_id)
          )
        );
    }

    const [created] = await tx
      .insert(cli_sessions_v2)
      .values({
        session_id: body.sessionId,
        kilo_user_id: kiloUserId,
        parent_session_id: parentSessionId,
        organization_id: parent.organizationId,
        cloud_agent_session_id: null,
        cloud_agent_session_scope_id: childScopeId,
        cloud_agent_worktree_id: assertion.worktreeId,
      })
      .onConflictDoNothing({
        target: [cli_sessions_v2.session_id, cli_sessions_v2.kilo_user_id],
      })
      .returning();

    if (created) {
      return {
        status: 'created',
        row: created,
        scopeId: childScopeId,
        memberRootSessionId: memberRoot.sessionId,
      } as const;
    }

    const [existing] = await tx
      .select()
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, body.sessionId),
          eq(cli_sessions_v2.kilo_user_id, kiloUserId),
          legacyOrganizationId !== undefined
            ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
            : undefined
        )
      )
      .limit(1)
      .for('update');

    if (!existing || existing.cloud_agent_session_id !== null) {
      return { status: 'conflict' } as const;
    }

    if (
      existing.parent_session_id === null ||
      existing.cloud_agent_session_scope_id !== childScopeId ||
      existing.organization_id !== parent.organizationId ||
      existing.cloud_agent_worktree_id !== assertion.worktreeId
    ) {
      return { status: 'conflict' } as const;
    }
    return {
      status: 'existing',
      row: existing,
      scopeId: childScopeId,
      memberRootSessionId: memberRoot.sessionId,
    } as const;
  });

  if (result.status === 'user_not_admitted') {
    return c.json({ success: false, error: 'User account not found' }, 403);
  }
  if (result.status === 'session_deleted') {
    return c.json({ success: false, error: 'session_deleted' }, 409);
  }
  if (result.status === 'root_not_found' || result.status === 'worktree_deleting') {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  if (result.status === 'parent_not_found' || result.status === 'conflict') {
    return c.json({ success: false, error: 'session_scope_conflict' }, 409);
  }

  await warmScopedCreateCaches(
    c,
    {
      kiloUserId,
      sessionId: body.sessionId,
      organizationId: result.row.organization_id,
      accessScopeId: result.scopeId,
      childScopeId: result.scopeId,
      cloudAgentWorktreeId: assertion.worktreeId,
      memberRootKiloSessionId: result.memberRootSessionId,
    },
    cacheEpoch
  );

  if (result.status === 'created') {
    const session = mapSessionEventRow(result.row);
    notifyUserSessionEvent(
      c.env,
      kiloUserId,
      {
        type: 'session.created',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      },
      getOptionalExecutionContext(c)
    );
  }

  return c.json(
    {
      id: body.sessionId,
      ingestPath: `/api/session/${body.sessionId}/ingest`,
    },
    200
  );
}

type SessionAccessCacheStub = ReturnType<typeof getSessionAccessCacheDO>;

async function writeScopedSessionAccessCache(
  cache: SessionAccessCacheStub,
  params: {
    kiloUserId: string;
    sessionId: string;
    organizationId: string | null;
    cloudAgentSessionScopeId: string | null;
  },
  expectedEpoch?: number
): Promise<void> {
  if (expectedEpoch === undefined) return;
  try {
    await cache.putValidated(
      {
        sessionId: params.sessionId,
        organizationId: params.organizationId,
        cloudAgentSessionScopeId: params.cloudAgentSessionScopeId,
      },
      expectedEpoch
    );
  } catch (error) {
    console.error('Failed to warm session access cache after scoped session bootstrap', {
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function writeScopedChildSessionCache(
  cache: SessionAccessCacheStub,
  params: {
    kiloUserId: string;
    sessionId: string;
    organizationId: string | null;
    cloudAgentSessionScopeId: string;
    cloudAgentWorktreeId: string;
    memberRootKiloSessionId: string;
  },
  expectedEpoch?: number
): Promise<void> {
  if (expectedEpoch === undefined) return;
  try {
    await cache.putScopedChildValidated(
      {
        sessionId: params.sessionId,
        organizationId: params.organizationId,
        cloudAgentSessionScopeId: params.cloudAgentSessionScopeId,
        cloudAgentWorktreeId: params.cloudAgentWorktreeId,
        memberRootKiloSessionId: params.memberRootKiloSessionId,
      },
      expectedEpoch
    );
  } catch (error) {
    console.error('Failed to warm scoped child session cache after scoped session creation', {
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function warmScopedSessionAccessCache(
  c: Context<ApiContext>,
  params: {
    kiloUserId: string;
    sessionId: string;
    organizationId: string | null;
    cloudAgentSessionScopeId: string | null;
  },
  expectedEpoch?: number
): Promise<void> {
  if (expectedEpoch === undefined) return;
  let cache: SessionAccessCacheStub;
  try {
    cache = getSessionAccessCacheDO(c.env, { kiloUserId: params.kiloUserId });
  } catch (error) {
    console.error('Failed to acquire session access cache after scoped session bootstrap', {
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  await writeScopedSessionAccessCache(cache, params, expectedEpoch);
}

async function warmScopedCreateCaches(
  c: Context<ApiContext>,
  params: {
    kiloUserId: string;
    sessionId: string;
    organizationId: string | null;
    accessScopeId: string | null;
    childScopeId: string;
    cloudAgentWorktreeId: string;
    memberRootKiloSessionId: string;
  },
  expectedEpoch?: number
): Promise<void> {
  if (expectedEpoch === undefined) return;
  let cache: SessionAccessCacheStub;
  try {
    cache = getSessionAccessCacheDO(c.env, { kiloUserId: params.kiloUserId });
  } catch (error) {
    console.error('Failed to acquire session access cache after scoped session creation', {
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const warm = Promise.all([
    writeScopedSessionAccessCache(
      cache,
      {
        kiloUserId: params.kiloUserId,
        sessionId: params.sessionId,
        organizationId: params.organizationId,
        cloudAgentSessionScopeId: params.accessScopeId,
      },
      expectedEpoch
    ),
    writeScopedChildSessionCache(
      cache,
      {
        kiloUserId: params.kiloUserId,
        sessionId: params.sessionId,
        organizationId: params.organizationId,
        cloudAgentSessionScopeId: params.childScopeId,
        cloudAgentWorktreeId: params.cloudAgentWorktreeId,
        memberRootKiloSessionId: params.memberRootKiloSessionId,
      },
      expectedEpoch
    ),
  ]).then(() => undefined);
  const executionContext = getOptionalExecutionContext(c);
  if (executionContext) executionContext.waitUntil(warm);
  else await warm;
}

async function respondToV1Create(
  c: Context<ApiContext>,
  assertion: CloudAgentSessionScopeAssertion,
  sessionId: string,
  result:
    | { status: 'user_not_admitted' }
    | { status: 'root_not_found' }
    | { status: 'conflict' }
    | { status: 'session_deleted' }
    | { status: 'created'; row: typeof cli_sessions_v2.$inferSelect }
    | { status: 'adopted'; row: typeof cli_sessions_v2.$inferSelect }
    | { status: 'existing'; row: typeof cli_sessions_v2.$inferSelect },
  cacheEpoch?: number
) {
  if (result.status === 'user_not_admitted') {
    return c.json({ success: false, error: 'User account not found' }, 403);
  }
  if (result.status === 'session_deleted') {
    return c.json({ success: false, error: 'session_deleted' }, 409);
  }
  if (result.status === 'root_not_found') {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  if (result.status === 'conflict') {
    return c.json({ success: false, error: 'session_scope_conflict' }, 409);
  }

  if (cacheEpoch !== undefined) {
    const warm = warmScopedSessionAccessCache(
      c,
      {
        kiloUserId: c.get('user_id'),
        sessionId,
        organizationId: result.row.organization_id,
        cloudAgentSessionScopeId: assertion.cloudAgentSessionId,
      },
      cacheEpoch
    );
    const executionContext = getOptionalExecutionContext(c);
    if (executionContext) executionContext.waitUntil(warm);
    else await warm;
  }

  if (result.status === 'created' || result.status === 'adopted') {
    const session = mapSessionEventRow(result.row);
    notifyUserSessionEvent(
      c.env,
      c.get('user_id'),
      {
        type: result.status === 'created' ? 'session.created' : 'session.updated',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      },
      getOptionalExecutionContext(c)
    );
  }

  return c.json(
    {
      id: sessionId,
      ingestPath: `/api/session/${sessionId}/ingest`,
    },
    200
  );
}

async function handleV1Ingest(c: Context<ApiContext>, assertion: CloudAgentSessionScopeAssertion) {
  const sessionId = containedKiloSessionIdSchema.safeParse(c.req.param('sessionId'));
  if (!sessionId.success || sessionId.data === assertion.rootKiloSessionId) {
    return c.json({ success: false, error: 'Invalid child sessionId' }, 400);
  }

  const kiloUserId = c.get('user_id');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  const accessibleSession = await resolveAccessibleKiloSession(
    c.env,
    {
      kiloUserId,
      kiloSessionId: sessionId.data,
      expectedCloudAgentSessionScopeId: assertion.cloudAgentSessionId,
      ...(legacyOrganizationId !== undefined && {
        expectedOrganizationId: legacyOrganizationId,
      }),
    },
    getOptionalExecutionContext(c)
  );
  if (!accessibleSession) {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const ssoRefusal = await enforceLegacyOrganizationSso(c, accessibleSession.organizationId);
  if (ssoRefusal) return ssoRefusal;

  const result = await handleDirectIngestRequest(
    buildDirectIngestRequest(c, {
      kiloUserId,
      sessionId: sessionId.data,
      ...(legacyOrganizationId !== undefined && {
        expectedOrganizationId: legacyOrganizationId,
      }),
    })
  );

  return c.json(result.body, result.status, result.headers);
}

async function resolveCachedScopedChildSession(
  c: Context<ApiContext>,
  params: { kiloUserId: string; sessionId: string; scope: CloudAgentSessionScopeV2 }
) {
  const { kiloUserId, sessionId, scope } = params;
  const executionContext = getOptionalExecutionContext(c);
  const cache = getSessionAccessCacheDO(c.env, { kiloUserId });
  const retirementSettled = readCommittedSessionRetirement(c.env, kiloUserId, sessionId).then(
    retired => ({ ok: true as const, retired }),
    (error: unknown) => ({ ok: false as const, error })
  );
  try {
    let cached: CachedScopedChildAccess | null = null;
    let cacheEpoch: number | undefined;
    try {
      const lookup = await cache.getScopedChildAccessWithEpoch(sessionId);
      cached = lookup.access;
      cacheEpoch = lookup.epoch;
    } catch (error) {
      console.error('Failed to read scoped child session cache', {
        kiloUserId,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const cacheHit = resolveScopedChildSessionCacheHit(cached, scope);
    if (cacheHit) {
      const retirement = await retirementSettled;
      if (!retirement.ok) throw retirement.error;
      if (retirement.retired) {
        return { kind: 'denied' } as const;
      }
      return cacheHit;
    }

    const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
    const resolution = await resolveScopedChildSession(db, { kiloUserId, sessionId, scope });
    if (resolution.kind === 'ok' && cacheEpoch !== undefined) {
      const cacheWrite = Promise.resolve()
        .then(() =>
          cache.putScopedChildValidated(
            {
              sessionId,
              organizationId: scope.organizationId,
              cloudAgentSessionScopeId: resolution.rootScopeId,
              cloudAgentWorktreeId: scope.worktreeId,
              memberRootKiloSessionId: resolution.memberRootSessionId,
            },
            cacheEpoch
          )
        )
        .catch(error => {
          console.error('Failed to populate scoped child session cache', {
            kiloUserId,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      if (executionContext) executionContext.waitUntil(cacheWrite);
      else await cacheWrite;
    }
    return resolution;
  } finally {
    const drained = retirementSettled.then(() => undefined);
    if (executionContext) executionContext.waitUntil(drained);
    else await drained;
  }
}

async function resolveV2ChildSessionAndSso(
  c: Context<ApiContext>,
  params: { kiloUserId: string; sessionId: string; scope: CloudAgentSessionScopeV2 }
): Promise<
  | { kind: 'denied' }
  | {
      kind: 'ok';
      rootScopeId: string;
      memberRootSessionId: string;
      ssoOutcome: LegacyOrganizationSsoOutcome;
    }
> {
  const executionContext = getOptionalExecutionContext(c);
  const ssoSettled = checkLegacyOrganizationSso({
    connectionString: c.env.HYPERDRIVE.connectionString,
    kiloUserId: params.kiloUserId,
    organizationId: params.scope.organizationId,
    ...readLegacyOrganizationSsoRequest(c),
  }).then(
    outcome => ({ ok: true as const, outcome }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const drainSso = async () => {
    const drained = ssoSettled.then(() => undefined);
    if (executionContext) executionContext.waitUntil(drained);
    else await drained;
  };

  let resolution: Awaited<ReturnType<typeof resolveCachedScopedChildSession>>;
  try {
    resolution = await resolveCachedScopedChildSession(c, params);
  } catch (error) {
    await drainSso();
    throw error;
  }
  if (resolution.kind !== 'ok') {
    await drainSso();
    return { kind: 'denied' } as const;
  }
  const sso = await ssoSettled;
  if (!sso.ok) throw sso.error;
  return {
    kind: 'ok',
    rootScopeId: resolution.rootScopeId,
    memberRootSessionId: resolution.memberRootSessionId,
    ssoOutcome: sso.outcome,
  };
}

async function handleV2Ingest(c: Context<ApiContext>, assertion: CloudAgentSessionScopeV2) {
  const sessionId = containedKiloSessionIdSchema.safeParse(c.req.param('sessionId'));
  if (!sessionId.success) {
    return c.json({ success: false, error: 'Invalid child sessionId' }, 400);
  }

  const assertedOrganizationRefusal = legacyOrganizationScopeRefusal(c, assertion.organizationId);
  if (assertedOrganizationRefusal) return assertedOrganizationRefusal;
  const kiloUserId = c.get('user_id');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  const gate = await resolveV2ChildSessionAndSso(c, {
    kiloUserId,
    sessionId: sessionId.data,
    scope: assertion,
  });
  if (gate.kind !== 'ok') {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const ssoRefusal = legacyOrganizationSsoRefusal(c, gate.ssoOutcome);
  if (ssoRefusal) return ssoRefusal;

  const result = await handleDirectIngestRequest(
    buildDirectIngestRequest(c, {
      kiloUserId,
      sessionId: sessionId.data,
      ...(legacyOrganizationId !== undefined && {
        expectedOrganizationId: legacyOrganizationId,
      }),
    })
  );

  return c.json(result.body, result.status, result.headers);
}

cloudAgentSessionScopeApi.post(
  '/session',
  bodyLimit({ maxSize: 2048 }),
  zodJsonValidator(createScopedSessionSchema),
  async c => {
    const assertion = getScopeAssertion(c);
    if (assertion.kind === 'invalid') return invalidAssertion(c);
    const body = c.req.valid('json');
    if (assertion.kind === 'v1') return handleV1Create(c, assertion.data, body);
    return handleV2Create(c, assertion.data, body);
  }
);

cloudAgentSessionScopeApi.post('/session/:sessionId/ingest', async c => {
  const assertion = getScopeAssertion(c);
  if (assertion.kind === 'invalid') return invalidAssertion(c);
  if (assertion.kind === 'v1') return handleV1Ingest(c, assertion.data);
  return handleV2Ingest(c, assertion.data);
});

cloudAgentSessionScopeApi.get('/session/:sessionId/export', async c => {
  const assertion = getScopeAssertion(c);
  if (assertion.kind !== 'v2') {
    return c.json({ success: false, error: 'Cloud Agent session scope protocol v2 required' }, 400);
  }

  const sessionId = containedKiloSessionIdSchema.safeParse(c.req.param('sessionId'));
  if (!sessionId.success) {
    return c.json({ success: false, error: 'Invalid sessionId' }, 400);
  }

  const assertedOrganizationRefusal = legacyOrganizationScopeRefusal(
    c,
    assertion.data.organizationId
  );
  if (assertedOrganizationRefusal) return assertedOrganizationRefusal;
  const kiloUserId = c.get('user_id');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  const gate = await resolveV2ChildSessionAndSso(c, {
    kiloUserId,
    sessionId: sessionId.data,
    scope: assertion.data,
  });
  if (gate.kind !== 'ok') {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  const ssoRefusal = legacyOrganizationSsoRefusal(c, gate.ssoOutcome);
  if (ssoRefusal) return ssoRefusal;

  const exported = await getSessionExport(c.env, sessionId.data, kiloUserId, {
    executionContext: getOptionalExecutionContext(c),
    verifiedSession: {
      kiloSessionId: sessionId.data,
      organizationId: assertion.data.organizationId,
      cloudAgentSessionScopeId: gate.rootScopeId,
    },
    ...(legacyOrganizationId !== undefined && {
      expectedOrganizationId: legacyOrganizationId,
    }),
  });
  if (exported.status === 'sso_required' || exported.status === 'unavailable') {
    return legacyOrganizationSsoRefusal(
      c,
      exported.status === 'sso_required' ? 'sso_required' : 'unavailable'
    ) as Response;
  }
  if (exported.status !== 'ok') {
    return c.json({ success: false, error: 'session_not_found' }, 404);
  }
  return c.body(exported.stream, 200, {
    'content-type': 'application/json; charset=utf-8',
  });
});

cloudAgentSessionScopeApi.post(
  '/session/:sessionId/title',
  bodyLimit({ maxSize: 1024 }),
  async c => {
    const assertion = getScopeAssertion(c);
    if (assertion.kind !== 'v2') {
      return c.json(
        { success: false, error: 'Cloud Agent session scope protocol v2 required' },
        400
      );
    }

    const sessionId = containedKiloSessionIdSchema.safeParse(c.req.param('sessionId'));
    if (!sessionId.success) {
      return c.json({ success: false, error: 'Invalid sessionId' }, 400);
    }

    const bodyParse = reportSessionTitleSchema.safeParse(await c.req.json().catch(() => null));
    if (!bodyParse.success) {
      return c.json({ success: false, error: 'Invalid body', issues: bodyParse.error.issues }, 400);
    }

    const assertedOrganizationRefusal = legacyOrganizationScopeRefusal(
      c,
      assertion.data.organizationId
    );
    if (assertedOrganizationRefusal) return assertedOrganizationRefusal;
    const kiloUserId = c.get('user_id');
    const legacyOrganizationId = c.get('legacyOrganizationId');
    const gate = await resolveV2ChildSessionAndSso(c, {
      kiloUserId,
      sessionId: sessionId.data,
      scope: assertion.data,
    });
    if (gate.kind !== 'ok') {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    const ssoRefusal = legacyOrganizationSsoRefusal(c, gate.ssoOutcome);
    if (ssoRefusal) return ssoRefusal;
    const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);

    const scope = and(
      scopedSessionCondition(kiloUserId, assertion.data, gate.rootScopeId),
      legacyOrganizationId !== undefined
        ? eq(cli_sessions_v2.organization_id, legacyOrganizationId)
        : undefined
    );

    const result = await applyReportedSessionTitle(db, {
      sessionId: sessionId.data,
      kiloUserId,
      input: bodyParse.data,
      scope,
    });
    if (result.kind === 'sso_required' || result.kind === 'unavailable') {
      return legacyOrganizationSsoRefusal(
        c,
        result.kind === 'sso_required' ? 'sso_required' : 'unavailable'
      ) as Response;
    }
    if (result.kind === 'not_found') {
      return c.json({ success: false, error: 'session_not_found' }, 404);
    }
    if (result.kind === 'refused') {
      return c.json({ applied: false }, 200);
    }

    const session = mapSessionEventRow(result.row);
    notifyUserSessionEvent(
      c.env,
      kiloUserId,
      {
        type: 'session.updated',
        data: { source: 'v2', session, changedAt: session.updatedAt },
      },
      getOptionalExecutionContext(c)
    );

    return c.json({ title: session.title ?? bodyParse.data.title, applied: true }, 200);
  }
);
