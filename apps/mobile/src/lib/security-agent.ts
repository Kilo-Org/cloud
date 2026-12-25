import {
  isActiveSecurityCommand,
  isPersonalSecurityScope,
} from '@kilocode/app-shared/security-agent';
import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';
import { type Href } from 'expo-router';
import { z } from 'zod';

import { parseParam } from '@/lib/route-params';

type RouterInputs = inferRouterInputs<MobileRouter>;
type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type SecurityAgentConfig = RouterOutputs['securityAgent']['getConfig'];
export type SecurityAgentConfigPatch = RouterInputs['securityAgent']['saveConfig'];
/**
 * Flattened form of the discriminated-union config. `getConfig` returns a
 * union on `hasConfig`/`configRevision`; optimistic-update spreads and
 * dirty-state refs need a single object shape, so this collapses the union.
 */
export type FlattenedSecurityAgentConfig = {
  [K in keyof SecurityAgentConfig]: SecurityAgentConfig[K];
};
export type SecurityFinding = RouterOutputs['securityAgent']['getFinding'];
export type SecurityAnalysis = RouterOutputs['securityAgent']['getAnalysis'];
export type SecurityCommand = NonNullable<RouterOutputs['securityAgent']['getCommandStatus']>;
export type SecurityCommandBatch = RouterOutputs['securityAgent']['getCommandStatuses'];

export function getSecurityAgentPath(scope: string, suffix = ''): Href {
  const path = `/(app)/security-agent/${scope}`;
  return (suffix ? `${path}/${suffix}` : path) as Href;
}

const ORGANIZATION_SCOPE_SCHEMA = z.uuid();

/**
 * Runtime validation for the `[scope]` segment shared by every Security Agent
 * route. `parseParam` alone accepts any non-empty segment, and every read
 * branches on `isPersonalSecurityScope`, so an unrecognized segment falls
 * through to the organization procedures carrying a non-uuid owner id: the
 * server rejects it, and the screens render a load failure whose Retry can
 * never succeed. That state is reachable without a hand-built link — a
 * navigation that lost its param serializes it as the literal `undefined`.
 *
 * A scope is the personal scope or an organization id.
 */
export function parseSecurityScope(rawScope: string | string[] | undefined): string | null {
  const scope = parseParam(rawScope);
  if (scope === null) {
    return null;
  }
  if (isPersonalSecurityScope(scope)) {
    return scope;
  }
  return ORGANIZATION_SCOPE_SCHEMA.safeParse(scope).success ? scope : null;
}

// The server batch procedure is bounded to 100 ids. The recovery source is
// limited server-side, but the tracked-id merge unions in-session mutation ids
// on top, so the total can exceed this cap.
export const BATCH_COMMAND_LIMIT = 100;

// The tRPC procedure-missing signature: a NOT_FOUND whose message matches
// `No "query"-procedure`. A bare NOT_FOUND is the per-command purge path and
// must never engage the old-server fallback.
export function isMissingBatchProcedureError(error: unknown): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the tRPC client error is an untyped boundary value; decode its shape before branching
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const err = error as { message?: unknown; data?: { code?: unknown } };
  return (
    err.data?.code === 'NOT_FOUND' &&
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decode the message field before matching the signature
    typeof err.message === 'string' &&
    err.message.includes('No "query"-procedure')
  );
}

export function chunkTrackedCommandIds(trackedIds: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < trackedIds.length; index += BATCH_COMMAND_LIMIT) {
    chunks.push(trackedIds.slice(index, index + BATCH_COMMAND_LIMIT));
  }
  return chunks;
}

export type CommandStatusQueryResult = {
  data?: SecurityCommand;
  error?: { data?: { code?: string } | null } | null;
};

/** One per-command result travelling with the id its query was made for. */
export type PerCommandStatusResult = { id: string; result: CommandStatusQueryResult };

/** One bounded batch chunk's result and the ids that chunk requested. */
export type BatchCommandStatusResult = {
  commandIds: readonly string[];
  commands: SecurityCommandBatch | undefined;
  settled: boolean;
};

export type CommandStatusReconciliation = {
  terminalCommands: SecurityCommand[];
  unavailableIds: string[];
};

// Builds a Map<id, command> from the batch chunks plus per-command results,
// then splits the tracked ids into terminal commands (present and inactive)
// and unavailable ids (absent once their chunk settled, or NOT_FOUND). Each
// per-command result travels with its id, and each batch tracks settlement per
// chunk, so the purge decision never depends on array position and ids in a
// still-loading chunk are never purged prematurely.
export function reconcileCommandStatuses(args: {
  trackedIds: readonly string[];
  batchResults: readonly BatchCommandStatusResult[];
  perCommandResults: readonly PerCommandStatusResult[];
  processedTerminalIds: ReadonlySet<string>;
}): CommandStatusReconciliation {
  const { trackedIds, batchResults, perCommandResults, processedTerminalIds } = args;
  const commandsById = new Map<string, SecurityCommand>();
  const batchIds = new Set<string>();
  const settledBatchIds = new Set<string>();
  for (const batch of batchResults) {
    for (const id of batch.commandIds) {
      batchIds.add(id);
      if (batch.settled) {
        settledBatchIds.add(id);
      }
    }
    for (const command of batch.commands ?? []) {
      commandsById.set(command.id, command);
    }
  }
  const perCommandResultById = new Map(perCommandResults.map(entry => [entry.id, entry.result]));
  for (const result of perCommandResults) {
    if (result.result.data) {
      commandsById.set(result.result.data.id, result.result.data);
    }
  }

  const terminalCommands: SecurityCommand[] = [];
  for (const command of commandsById.values()) {
    if (!isActiveSecurityCommand(command) && !processedTerminalIds.has(command.id)) {
      terminalCommands.push(command);
    }
  }

  const unavailableIds = trackedIds.flatMap(id => {
    if (commandsById.has(id) || processedTerminalIds.has(id)) {
      return [];
    }
    if (batchIds.has(id)) {
      // The batch omits unknown ids; purge only once its chunk settled without them.
      return settledBatchIds.has(id) ? [id] : [];
    }
    return perCommandResultById.get(id)?.error?.data?.code === 'NOT_FOUND' ? [id] : [];
  });

  return { terminalCommands, unavailableIds };
}

/**
 * Whether the finding's row offers the Analyze action: an open finding that was
 * never analyzed or whose analysis failed, and whose remediation has not opened
 * a PR (that row shows View PR instead). Eligibility only — whether the action
 * can run right now is the separate capacity state.
 */
export function isSecurityFindingAnalyzable(finding: SecurityFinding): boolean {
  const remediationPrUrl =
    finding.remediationSummary?.status === 'pr_opened' ? finding.remediationSummary.prUrl : null;
  return (
    !remediationPrUrl &&
    finding.status === 'open' &&
    (!finding.analysis_status || finding.analysis_status === 'failed')
  );
}
