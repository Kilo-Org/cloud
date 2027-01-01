import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import {
  SECURITY_COMMAND_ACTIVE_STATUSES,
  SECURITY_COMMAND_ACTIVE_STATUS_SQL,
  SECURITY_COMMAND_FAILURE_RESULT_CODE,
  SECURITY_COMMAND_TERMINAL_STATUS_SQL,
  isTerminalSecurityCommandStatus,
} from '@kilocode/app-shared/security-agent';
import type { WorkerDb } from './client';
import {
  security_agent_commands,
  type SecurityAgentCommand,
  type SecurityAgentCommandOrigin,
  type SecurityAgentCommandStatus,
  type SecurityAgentCommandType,
} from './schema';

export type SecurityAgentCommandOwner = { type: 'org'; id: string } | { type: 'user'; id: string };

type SecurityAgentCommandDb = Pick<WorkerDb, 'delete' | 'insert' | 'select' | 'update'>;

export type CreateSecurityAgentCommandInput = {
  id?: string;
  commandType: SecurityAgentCommandType;
  origin: SecurityAgentCommandOrigin;
  owner: SecurityAgentCommandOwner;
  findingId?: string;
  repoFullName?: string;
  resultMetadata?: Record<string, unknown>;
};

export type CreateOrFindSecurityAgentCommandResult = {
  command: SecurityAgentCommand;
  /** False when a same-key request already created the command row. */
  created: boolean;
};

export type TransitionSecurityAgentCommandInput = {
  commandId: string;
  fromStatuses: readonly SecurityAgentCommandStatus[];
  status: SecurityAgentCommandStatus;
  resultCode?: string | null;
  lastErrorRedacted?: string | null;
  resultMetadata?: Record<string, unknown> | null;
};

export type SecurityAgentCommandTransitionOutcome =
  | { transitioned: true; command: SecurityAgentCommand }
  | { transitioned: false; command: SecurityAgentCommand | null };

export function isTerminalSecurityAgentCommandTransitionOutcome(
  outcome: SecurityAgentCommandTransitionOutcome
): outcome is { transitioned: false; command: SecurityAgentCommand } {
  return (
    !outcome.transitioned &&
    Boolean(outcome.command && isTerminalSecurityCommandStatus(outcome.command.status))
  );
}

export function requireSecurityAgentCommandTransitionOrTerminal(
  outcome: SecurityAgentCommandTransitionOutcome,
  transition: 'running' | 'terminal'
): 'transitioned' | 'terminal' {
  if (outcome.transitioned) return 'transitioned';
  if (isTerminalSecurityAgentCommandTransitionOutcome(outcome)) return 'terminal';
  throw new Error(`Security Agent command ${transition} transition rejected`);
}

function ownerValues(owner: SecurityAgentCommandOwner) {
  return {
    owned_by_organization_id: owner.type === 'org' ? owner.id : null,
    owned_by_user_id: owner.type === 'user' ? owner.id : null,
  };
}

function ownerWhere(owner: SecurityAgentCommandOwner) {
  return owner.type === 'org'
    ? eq(security_agent_commands.owned_by_organization_id, owner.id)
    : eq(security_agent_commands.owned_by_user_id, owner.id);
}

function commandInsertValues(input: CreateSecurityAgentCommandInput, operationKey?: string) {
  return {
    id: input.id,
    command_type: input.commandType,
    origin: input.origin,
    ...ownerValues(input.owner),
    finding_id: input.findingId,
    repo_full_name: input.repoFullName,
    operation_key: operationKey,
    result_metadata: input.resultMetadata,
    status: 'accepted' as const,
  };
}

export async function createSecurityAgentCommand(
  db: SecurityAgentCommandDb,
  input: CreateSecurityAgentCommandInput
): Promise<SecurityAgentCommand> {
  const [command] = await db
    .insert(security_agent_commands)
    .values(commandInsertValues(input))
    .returning();

  if (!command) throw new Error('Failed to create security agent command');
  return command;
}

/**
 * Creates the command for `operationKey`, or returns the command a same-key
 * request already created. The partial unique indexes on
 * `(owner, operation_key)` arbitrate concurrent inserts, so the loser reads the
 * committed winner instead of raising a unique violation, and a conflict always
 * implies the same owner. The caller must inspect an existing command whose
 * initial queue admission failed before it returns an accepted response.
 */
export async function createOrFindSecurityAgentCommandByOperationKey(
  db: SecurityAgentCommandDb,
  input: CreateSecurityAgentCommandInput & { operationKey: string }
): Promise<CreateOrFindSecurityAgentCommandResult> {
  const [created] = await db
    .insert(security_agent_commands)
    .values(commandInsertValues(input, input.operationKey))
    .onConflictDoNothing()
    .returning();

  if (created) return { command: created, created: true };

  const [existing] = await db
    .select()
    .from(security_agent_commands)
    .where(
      and(ownerWhere(input.owner), eq(security_agent_commands.operation_key, input.operationKey))
    )
    .limit(1);

  if (!existing) {
    throw new Error('Security Agent command vanished after a conflict-safe insert');
  }
  if (existing.command_type !== input.commandType) {
    throw new Error(
      `Security Agent command operation key ${input.operationKey} was reused for another command type`
    );
  }
  return { command: existing, created: false };
}

export async function transitionSecurityAgentCommand(
  db: SecurityAgentCommandDb,
  input: TransitionSecurityAgentCommandInput
): Promise<SecurityAgentCommand | null> {
  if (input.fromStatuses.length === 0) return null;

  const [command] = await db
    .update(security_agent_commands)
    .set({
      status: input.status,
      result_code: input.resultCode,
      result_metadata: input.resultMetadata,
      last_error_redacted: input.lastErrorRedacted,
      started_at:
        input.status === 'running'
          ? sql`COALESCE(${security_agent_commands.started_at}, now())`
          : undefined,
      completed_at: isTerminalSecurityCommandStatus(input.status) ? sql`now()` : null,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_agent_commands.id, input.commandId),
        inArray(security_agent_commands.status, input.fromStatuses)
      )
    )
    .returning();

  return command ?? null;
}

export async function transitionSecurityAgentCommandWithCurrentState(
  db: SecurityAgentCommandDb,
  input: TransitionSecurityAgentCommandInput
): Promise<SecurityAgentCommandTransitionOutcome> {
  const transitioned = await transitionSecurityAgentCommand(db, input);
  if (transitioned) return { transitioned: true, command: transitioned };

  const [command] = await db
    .select()
    .from(security_agent_commands)
    .where(eq(security_agent_commands.id, input.commandId))
    .limit(1);

  return { transitioned: false, command: command ?? null };
}

export async function markSecurityAgentCommandQueueAdmissionFailed(
  db: SecurityAgentCommandDb,
  commandId: string,
  lastErrorRedacted?: string
): Promise<SecurityAgentCommand | null> {
  return transitionSecurityAgentCommand(db, {
    commandId,
    fromStatuses: ['accepted'],
    status: 'failed',
    resultCode: SECURITY_COMMAND_FAILURE_RESULT_CODE.QUEUE_ADMISSION_FAILED,
    lastErrorRedacted,
  });
}

export async function markSecurityAgentCommandRetriesExhausted(
  db: SecurityAgentCommandDb,
  commandId: string
): Promise<SecurityAgentCommandTransitionOutcome> {
  return transitionSecurityAgentCommandWithCurrentState(db, {
    commandId,
    fromStatuses: SECURITY_COMMAND_ACTIVE_STATUSES,
    status: 'failed',
    resultCode: SECURITY_COMMAND_FAILURE_RESULT_CODE.QUEUE_RETRIES_EXHAUSTED,
    lastErrorRedacted: 'Queue command failed after maximum delivery attempts',
  });
}

export async function getSecurityAgentCommandForOwner(
  db: SecurityAgentCommandDb,
  owner: SecurityAgentCommandOwner,
  commandId: string
): Promise<SecurityAgentCommand | null> {
  const [command] = await db
    .select()
    .from(security_agent_commands)
    .where(and(eq(security_agent_commands.id, commandId), ownerWhere(owner)))
    .limit(1);

  return command ?? null;
}

export async function getSecurityAgentCommandsForOwner(
  db: SecurityAgentCommandDb,
  owner: SecurityAgentCommandOwner,
  ids: string[]
): Promise<SecurityAgentCommand[]> {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(security_agent_commands)
    .where(and(ownerWhere(owner), inArray(security_agent_commands.id, ids)));
}

export async function listActiveSecurityAgentCommandsForOwner(
  db: SecurityAgentCommandDb,
  owner: SecurityAgentCommandOwner,
  limit = 100
): Promise<SecurityAgentCommand[]> {
  return db
    .select()
    .from(security_agent_commands)
    .where(
      and(
        ownerWhere(owner),
        sql`${security_agent_commands.status} IN (${sql.raw(SECURITY_COMMAND_ACTIVE_STATUS_SQL)})`
      )
    )
    .orderBy(desc(security_agent_commands.created_at))
    .limit(limit);
}

export async function reconcileStaleSecurityAgentCommands(
  db: SecurityAgentCommandDb,
  input: { acceptedBefore: Date; runningBefore: Date }
): Promise<{ staleAccepted: SecurityAgentCommand[]; staleRunning: SecurityAgentCommand[] }> {
  const staleAccepted = await db
    .update(security_agent_commands)
    .set({
      status: 'failed',
      result_code: SECURITY_COMMAND_FAILURE_RESULT_CODE.COMMAND_STALLED,
      last_error_redacted: 'Queue command did not start before reconciliation timeout',
      completed_at: sql`now()`,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_agent_commands.status, 'accepted'),
        lt(security_agent_commands.updated_at, input.acceptedBefore.toISOString())
      )
    )
    .returning();

  const staleRunning = await db
    .update(security_agent_commands)
    .set({
      status: 'failed',
      result_code: SECURITY_COMMAND_FAILURE_RESULT_CODE.COMMAND_STALLED,
      last_error_redacted: 'Queue command did not complete before reconciliation timeout',
      completed_at: sql`now()`,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_agent_commands.status, 'running'),
        lt(security_agent_commands.updated_at, input.runningBefore.toISOString())
      )
    )
    .returning();

  return { staleAccepted, staleRunning };
}

export const DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT = 1_000;

export async function deleteRetainedSecurityAgentCommands(
  db: SecurityAgentCommandDb,
  terminalBefore: Date,
  limit = DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT
): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit <= 0) return 0;

  const result = await db.delete(security_agent_commands).where(sql`
    ${security_agent_commands.id} IN (
      SELECT id
      FROM security_agent_commands
      WHERE status IN (${sql.raw(SECURITY_COMMAND_TERMINAL_STATUS_SQL)})
        AND updated_at < ${terminalBefore.toISOString()}
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
  `);

  return result.rowCount ?? 0;
}
