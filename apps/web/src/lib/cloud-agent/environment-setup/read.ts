import { createHash } from 'node:crypto';
import {
  cloud_agent_environment_setup_runs as runsTable,
  cloud_agent_environment_vars as varsTable,
  cloud_agent_environments as environmentsTable,
  environmentSetupRunDataSchema,
  type CloudAgentEnvironmentSetupRun,
} from '@kilocode/db/schema';
import { and, desc, eq, getTableColumns, inArray, or, sql, type SQL } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  getEnvironmentNames,
  getEnvironments,
  isOpenSetupRunStatus,
  type EnvironmentOwner,
  type EnvironmentResponse,
  type EnvironmentSetupRunStatus,
} from '@kilocode/cloud-agent-profile';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  toSetupRunListResponse,
  toSetupRunResponse,
  type SetupRunAgentState,
  type SetupRunResponse,
} from './response';
import {
  readEnvironmentSetupUtsSession,
  usesEnvironmentSetupUtsRead,
  userCloudAgentClient,
} from './worker';

async function readEnvironments(
  ids: Array<string | null>,
  owner: EnvironmentOwner
): Promise<Map<string, EnvironmentResponse>> {
  const environmentIds = ids.filter((id): id is string => id !== null);
  if (environmentIds.length === 0) return new Map();
  return getEnvironments(db, environmentIds, owner);
}

function environmentIdOf(
  run: CloudAgentEnvironmentSetupRun,
  slot: 'draft' | 'target'
): string | null {
  return slot === 'draft'
    ? run.draft_environment_id
    : (run.published_environment_id ?? run.target_environment_id);
}

export async function setupRunResponses(
  runs: CloudAgentEnvironmentSetupRun[],
  owner: EnvironmentOwner,
  ctx?: TRPCContext,
  organizationId?: string
) {
  const environmentIds = new Set<string>();
  for (const run of runs) {
    for (const slot of ['draft', 'target'] as const) {
      const id = environmentIdOf(run, slot);
      if (id) environmentIds.add(id);
    }
  }
  const environments = await readEnvironments([...environmentIds], owner);
  return Promise.all(
    runs.map(async run => {
      const draftId = environmentIdOf(run, 'draft');
      const targetId = environmentIdOf(run, 'target');
      const draft = draftId ? (environments.get(draftId) ?? null) : null;
      const target = targetId ? (environments.get(targetId) ?? null) : null;
      return setupRunResponseWithEnvironments(run, draft, target, ctx, organizationId);
    })
  );
}

export async function setupRunResponse(
  run: CloudAgentEnvironmentSetupRun,
  owner: EnvironmentOwner,
  ctx?: TRPCContext,
  organizationId?: string
) {
  const [response] = await setupRunResponses([run], owner, ctx, organizationId);
  return response;
}

function environmentNameOf(
  run: CloudAgentEnvironmentSetupRun,
  names: ReadonlyMap<string, string>
): string | null {
  const draftId = environmentIdOf(run, 'draft');
  if (draftId) {
    const draftName = names.get(draftId);
    if (draftName !== undefined) return draftName;
  }
  const targetId = environmentIdOf(run, 'target');
  if (targetId) {
    const targetName = names.get(targetId);
    if (targetName !== undefined) return targetName;
  }
  return null;
}

/**
 * List responses only need environment names and never expose diffs or agent
 * state, so they read names without loading variables or computing diffs.
 */
export async function setupRunListResponses(
  runs: CloudAgentEnvironmentSetupRun[],
  owner: EnvironmentOwner
): Promise<SetupRunResponse[]> {
  if (runs.length === 0) return [];

  const environmentIds = new Set<string>();
  for (const run of runs) {
    for (const slot of ['draft', 'target'] as const) {
      const id = environmentIdOf(run, slot);
      if (id) environmentIds.add(id);
    }
  }

  if (environmentIds.size === 0) {
    return runs.map(run => toSetupRunListResponse(run, null));
  }

  const names = await getEnvironmentNames(db, [...environmentIds], owner);
  return runs.map(run => toSetupRunListResponse(run, environmentNameOf(run, names)));
}

async function setupRunResponseWithEnvironments(
  run: CloudAgentEnvironmentSetupRun,
  draft: EnvironmentResponse | null,
  target: EnvironmentResponse | null,
  ctx?: TRPCContext,
  organizationId?: string
) {
  let agentState: SetupRunAgentState | null = null;
  if (
    ctx &&
    run.cloud_agent_session_id &&
    isOpenSetupRunStatus(run.status) &&
    !['needs_input', 'publish_conflict'].includes(run.status)
  ) {
    agentState = { kind: 'unknown' };
    try {
      const session = usesEnvironmentSetupUtsRead(ctx, organizationId)
        ? await readEnvironmentSetupUtsSession(ctx, run.cloud_agent_session_id)
        : await (
            await userCloudAgentClient(ctx, organizationId)
          ).getSession(run.cloud_agent_session_id, organizationId);
      if (session.latestPreparation?.status === 'running' && session.execution === null) {
        agentState = { kind: 'working' };
      } else if (session.latestPreparation?.status === 'failed' && session.execution === null) {
        agentState = {
          kind: 'stopped',
          reason: session.latestPreparation.safeError ?? 'Session preparation failed',
        };
      } else if (session.execution === null) {
        if (run.status === 'running' || run.status === 'verifying') agentState = { kind: 'idle' };
      } else {
        switch (session.execution?.status) {
          case 'pending':
          case 'running':
            agentState = { kind: 'working' };
            break;
          case 'failed':
            agentState = { kind: 'stopped', reason: session.execution?.error ?? 'failed' };
            break;
          case 'interrupted':
            agentState = { kind: 'stopped', reason: 'interrupted' };
            break;
          case 'completed':
            if (run.status === 'running' || run.status === 'verifying')
              agentState = { kind: 'idle' };
        }
      }
    } catch {
      agentState = { kind: 'unknown' };
    }
  }
  return toSetupRunResponse(run, draft, target, agentState);
}

export type SetupRunCompact = {
  id: string;
  status: EnvironmentSetupRunStatus;
  draftEnvironmentId: string | null;
  targetEnvironmentId: string | null;
  publishedEnvironmentId: string | null;
  cloudAgentSessionId: string | null;
  token: string;
};

export type SetupRunListCompact = {
  token: string;
  runs: SetupRunCompact[];
};

export type SetupRunCompactTokenParts = {
  runId: string;
  runToken: string;
  draftEnvironmentId: string | null;
  draftEnvironmentToken: string | null;
  targetEnvironmentId: string | null;
  targetEnvironmentToken: string | null;
};

function hashTokenParts(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u001f')).digest('hex');
}

/**
 * Combines the run row with both environments that shape a full setup response.
 * A missing environment is part of the token, so deletion changes it too.
 */
export function setupRunCompactToken(parts: SetupRunCompactTokenParts): string {
  return hashTokenParts([
    parts.runId,
    parts.runToken,
    parts.draftEnvironmentId ?? 'no-draft',
    parts.draftEnvironmentToken ?? 'missing-environment',
    parts.targetEnvironmentId ?? 'no-target',
    parts.targetEnvironmentToken ?? 'missing-environment',
  ]);
}

export function setupRunListCompactToken(
  runs: readonly Pick<SetupRunCompact, 'id' | 'token'>[]
): string {
  return hashTokenParts(runs.flatMap(run => [run.id, run.token]));
}

function setupRunOwnerCondition(owner: EnvironmentOwner) {
  return owner.type === 'user'
    ? eq(runsTable.owned_by_user_id, owner.id)
    : eq(runsTable.owned_by_organization_id, owner.id);
}

function environmentOwnerCondition(owner: EnvironmentOwner) {
  return owner.type === 'user'
    ? eq(environmentsTable.owned_by_user_id, owner.id)
    : eq(environmentsTable.owned_by_organization_id, owner.id);
}

const runTokenSql = sql<string>`encode(sha256(convert_to(concat_ws(E'\x1f',
  ${runsTable.id}::text,
  ${runsTable.status}::text,
  coalesce(${runsTable.draft_environment_id}::text, ''),
  coalesce(${runsTable.target_environment_id}::text, ''),
  coalesce(${runsTable.published_environment_id}::text, ''),
  coalesce(${runsTable.cloud_agent_session_id}, ''),
  ${runsTable.data}::text,
  ${runsTable.verification_count}::text,
  ${runsTable.verification_limit}::text,
  ${runsTable.created_at}::text,
  ${runsTable.updated_at}::text,
  coalesce(${runsTable.completed_at}::text, '')
), 'UTF8')), 'hex')`;

const environmentVariablesTokenSql = sql<string>`coalesce((
  select encode(sha256(convert_to(string_agg(
    concat_ws(E'\x1e',
      ${varsTable.key},
      coalesce(${varsTable.value}, ''),
      ${varsTable.is_secret}::text,
      ${varsTable.delivery}::text,
      coalesce(${varsTable.allowed_hosts}::text, ''),
      coalesce(${varsTable.injection_locations}::text, ''),
      ${varsTable.created_at}::text,
      ${varsTable.updated_at}::text
    ),
    E'\x1d' ORDER BY ${varsTable.key}
  ), 'UTF8')), 'hex')
  from ${varsTable}
  where ${varsTable.environment_id} = ${environmentsTable.id}
), '')`;

const environmentTokenSql = sql<string>`encode(sha256(convert_to(concat_ws(E'\x1f',
  ${environmentsTable.id}::text,
  ${environmentsTable.name},
  ${environmentsTable.platform}::text,
  coalesce(${environmentsTable.repo_full_name}, ''),
  coalesce(${environmentsTable.gitlab_clone_url}, ''),
  coalesce(${environmentsTable.bitbucket_workspace_uuid}::text, ''),
  coalesce(${environmentsTable.bitbucket_repository_uuid}::text, ''),
  coalesce(${environmentsTable.repositories}::text, ''),
  coalesce(${environmentsTable.commands}::text, ''),
  coalesce(${environmentsTable.start_commands}::text, ''),
  ${environmentsTable.configuration_revision}::text,
  coalesce(${environmentsTable.sandbox_allocation}, ''),
  coalesce(${environmentsTable.egress_mode}::text, ''),
  coalesce(${environmentsTable.egress_allowlist}::text, ''),
  ${environmentsTable.is_draft}::text,
  coalesce(${environmentsTable.egress_required_hosts}::text, ''),
  ${environmentsTable.created_at}::text,
  ${environmentsTable.updated_at}::text,
  ${environmentVariablesTokenSql}
), 'UTF8')), 'hex')`;

type CompactRunRow = {
  id: string;
  status: EnvironmentSetupRunStatus;
  draftEnvironmentId: string | null;
  targetEnvironmentId: string | null;
  publishedEnvironmentId: string | null;
  cloudAgentSessionId: string | null;
  runToken: string;
};

const compactRunSelection = {
  id: runsTable.id,
  status: runsTable.status,
  draftEnvironmentId: runsTable.draft_environment_id,
  targetEnvironmentId: runsTable.target_environment_id,
  publishedEnvironmentId: runsTable.published_environment_id,
  cloudAgentSessionId: runsTable.cloud_agent_session_id,
  runToken: runTokenSql,
};

function effectiveTargetEnvironmentId(
  run: Pick<CompactRunRow, 'targetEnvironmentId' | 'publishedEnvironmentId'>
): string | null {
  return run.publishedEnvironmentId ?? run.targetEnvironmentId;
}

async function readEnvironmentTokens(
  ids: readonly (string | null)[],
  owner: EnvironmentOwner
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(ids.filter((id): id is string => id !== null))];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({ id: environmentsTable.id, token: environmentTokenSql })
    .from(environmentsTable)
    .where(and(inArray(environmentsTable.id, uniqueIds), environmentOwnerCondition(owner)));
  return new Map(rows.map(row => [row.id, row.token]));
}

async function toCompactRuns(
  rows: readonly CompactRunRow[],
  owner: EnvironmentOwner
): Promise<SetupRunCompact[]> {
  if (rows.length === 0) return [];
  const environmentTokens = await readEnvironmentTokens(
    rows.flatMap(row => [row.draftEnvironmentId, effectiveTargetEnvironmentId(row)]),
    owner
  );
  return rows.map(row => {
    const targetEnvironmentId = effectiveTargetEnvironmentId(row);
    return {
      id: row.id,
      status: row.status,
      draftEnvironmentId: row.draftEnvironmentId,
      targetEnvironmentId: row.targetEnvironmentId,
      publishedEnvironmentId: row.publishedEnvironmentId,
      cloudAgentSessionId: row.cloudAgentSessionId,
      token: setupRunCompactToken({
        runId: row.id,
        runToken: row.runToken,
        draftEnvironmentId: row.draftEnvironmentId,
        draftEnvironmentToken: row.draftEnvironmentId
          ? (environmentTokens.get(row.draftEnvironmentId) ?? null)
          : null,
        targetEnvironmentId,
        targetEnvironmentToken: targetEnvironmentId
          ? (environmentTokens.get(targetEnvironmentId) ?? null)
          : null,
      }),
    };
  });
}

export async function setupRunCompact(
  runId: string,
  owner: EnvironmentOwner
): Promise<SetupRunCompact> {
  const [row] = await db
    .select(compactRunSelection)
    .from(runsTable)
    .where(and(eq(runsTable.id, runId), setupRunOwnerCondition(owner)))
    .limit(1);
  if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Setup run not found' });
  const [compact] = await toCompactRuns([row], owner);
  if (!compact) throw new Error('Setup run compact projection was not built');
  return compact;
}

function environmentTokenSubquery(
  environmentIdSql: SQL,
  owner: EnvironmentOwner
): SQL<string | null> {
  return sql<string | null>`(select ${environmentTokenSql}
    from ${environmentsTable}
    where ${environmentsTable.id} = ${environmentIdSql}
      and ${environmentOwnerCondition(owner)})`;
}

type RunWithCompactTokens = CloudAgentEnvironmentSetupRun & {
  runToken: string;
  draftEnvironmentToken: string | null;
  targetEnvironmentToken: string | null;
};

function runWithCompactTokensSelection(owner: EnvironmentOwner) {
  return {
    ...getTableColumns(runsTable),
    runToken: runTokenSql,
    draftEnvironmentToken: environmentTokenSubquery(sql`${runsTable.draft_environment_id}`, owner),
    targetEnvironmentToken: environmentTokenSubquery(
      sql`coalesce(${runsTable.published_environment_id}, ${runsTable.target_environment_id})`,
      owner
    ),
  };
}

function compactRunFromTokens(row: RunWithCompactTokens): SetupRunCompact {
  const targetEnvironmentId = row.published_environment_id ?? row.target_environment_id;
  return {
    id: row.id,
    status: row.status,
    draftEnvironmentId: row.draft_environment_id,
    targetEnvironmentId: row.target_environment_id,
    publishedEnvironmentId: row.published_environment_id,
    cloudAgentSessionId: row.cloud_agent_session_id,
    token: setupRunCompactToken({
      runId: row.id,
      runToken: row.runToken,
      draftEnvironmentId: row.draft_environment_id,
      draftEnvironmentToken: row.draft_environment_id ? row.draftEnvironmentToken : null,
      targetEnvironmentId,
      targetEnvironmentToken: targetEnvironmentId ? row.targetEnvironmentToken : null,
    }),
  };
}

function setupRunFromTokens(row: RunWithCompactTokens): CloudAgentEnvironmentSetupRun {
  const {
    runToken: _runToken,
    draftEnvironmentToken: _draft,
    targetEnvironmentToken: _target,
    ...run
  } = row;
  return { ...run, data: environmentSetupRunDataSchema.parse(run.data) };
}

export async function setupRunBySessionWithCompact(
  cloudAgentSessionId: string,
  owner: EnvironmentOwner,
  ctx?: TRPCContext,
  organizationId?: string
): Promise<{ run: SetupRunResponse | null; compact: SetupRunCompact | null }> {
  const [row] = await db
    .select(runWithCompactTokensSelection(owner))
    .from(runsTable)
    .where(
      and(eq(runsTable.cloud_agent_session_id, cloudAgentSessionId), setupRunOwnerCondition(owner))
    )
    .limit(1);
  if (!row) return { run: null, compact: null };
  const run = setupRunFromTokens(row as RunWithCompactTokens);
  return {
    run: await setupRunResponse(run, owner, ctx, organizationId),
    compact: compactRunFromTokens(row as RunWithCompactTokens),
  };
}

export async function setupRunBySessionCompact(
  cloudAgentSessionId: string,
  owner: EnvironmentOwner
): Promise<SetupRunCompact | null> {
  const [row] = await db
    .select(compactRunSelection)
    .from(runsTable)
    .where(
      and(eq(runsTable.cloud_agent_session_id, cloudAgentSessionId), setupRunOwnerCondition(owner))
    )
    .limit(1);
  if (!row) return null;
  const [compact] = await toCompactRuns([row], owner);
  return compact ?? null;
}

export async function setupRunsForEnvironmentWithCompact(
  environmentId: string,
  owner: EnvironmentOwner
): Promise<{ runs: SetupRunResponse[]; compact: SetupRunListCompact }> {
  const rows = await db
    .select(runWithCompactTokensSelection(owner))
    .from(runsTable)
    .where(
      and(
        setupRunOwnerCondition(owner),
        or(
          eq(runsTable.target_environment_id, environmentId),
          eq(runsTable.draft_environment_id, environmentId),
          eq(runsTable.published_environment_id, environmentId)
        )
      )
    )
    .orderBy(desc(runsTable.created_at))
    .limit(20);
  const runs = rows.map(row => setupRunFromTokens(row as RunWithCompactTokens));
  const compactRuns = rows.map(row => compactRunFromTokens(row as RunWithCompactTokens));
  return {
    runs: await setupRunListResponses(runs, owner),
    compact: { token: setupRunListCompactToken(compactRuns), runs: compactRuns },
  };
}

export async function setupRunsForEnvironmentCompact(
  environmentId: string,
  owner: EnvironmentOwner
): Promise<SetupRunListCompact> {
  const rows = await db
    .select(compactRunSelection)
    .from(runsTable)
    .where(
      and(
        setupRunOwnerCondition(owner),
        or(
          eq(runsTable.target_environment_id, environmentId),
          eq(runsTable.draft_environment_id, environmentId),
          eq(runsTable.published_environment_id, environmentId)
        )
      )
    )
    .orderBy(desc(runsTable.created_at))
    .limit(20);
  const runs = await toCompactRuns(rows, owner);
  return { token: setupRunListCompactToken(runs), runs };
}
