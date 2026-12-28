import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getSecurityAgentCommandForOwner,
  getSecurityAgentCommandsForOwner,
  listActiveSecurityAgentCommandsForOwner,
  markSecurityAgentCommandQueueAdmissionFailed,
} from '@kilocode/db';
import type { SecurityAgentCommand } from '@kilocode/db/schema';
import { toSecurityAgentCommandOwner } from '@kilocode/worker-utils/security-auto-analysis-policy';
import type { SecurityReviewOwner } from '../core/types';

function toIsoString(value: string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

export type SecurityAgentCommandStatusResponse = ReturnType<typeof serializeSecurityAgentCommand>;

function serializeSecurityAgentCommand(command: SecurityAgentCommand) {
  return {
    id: command.id,
    commandType: command.command_type,
    origin: command.origin,
    findingId: command.finding_id,
    repoFullName: command.repo_full_name,
    status: command.status,
    resultCode: command.result_code,
    resultMetadata: command.result_metadata,
    lastErrorRedacted: command.last_error_redacted,
    acceptedAt: toIsoString(command.accepted_at),
    startedAt: toIsoString(command.started_at),
    completedAt: toIsoString(command.completed_at),
    updatedAt: toIsoString(command.updated_at),
  };
}

export async function getSecurityAgentCommandStatus(
  owner: SecurityReviewOwner,
  commandId: string
): Promise<SecurityAgentCommandStatusResponse | null> {
  const command = await getSecurityAgentCommandForOwner(
    db,
    toSecurityAgentCommandOwner(owner),
    commandId
  );
  return command ? serializeSecurityAgentCommand(command) : null;
}

export async function getSecurityAgentCommandStatuses(
  owner: SecurityReviewOwner,
  commandIds: string[]
): Promise<SecurityAgentCommandStatusResponse[]> {
  const commands = await getSecurityAgentCommandsForOwner(
    db,
    toSecurityAgentCommandOwner(owner),
    commandIds
  );
  return commands.map(serializeSecurityAgentCommand);
}

export async function listActiveSecurityAgentCommands(
  owner: SecurityReviewOwner
): Promise<SecurityAgentCommandStatusResponse[]> {
  const commands = await listActiveSecurityAgentCommandsForOwner(
    db,
    toSecurityAgentCommandOwner(owner)
  );
  return commands.map(serializeSecurityAgentCommand);
}

export async function markApplyAutoRemediationCommandAdmissionFailed(
  commandId: string,
  lastErrorRedacted?: string
) {
  await markSecurityAgentCommandQueueAdmissionFailed(db, commandId, lastErrorRedacted);
}
