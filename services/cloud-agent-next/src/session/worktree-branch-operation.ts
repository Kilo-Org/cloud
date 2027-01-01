import type { TRPCError } from '@trpc/server';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { WorktreeBranchOperationResult } from '../shared/worktree-git-operations.js';
import { withStackedWorkspaceInstruction } from './stacked-workspace-instruction.js';

/** Platform failure codes emitted by the Session DO for Sync/Restack. */
export type WorktreeBranchOperationErrorCode =
  | 'not_a_worktree_session'
  | 'sandbox_not_ready'
  | 'operation_outcome_unknown'
  | 'operation_failed'
  | 'invalid_result';

/** Platform failure codes emitted by the Session DO for base adoption. */
export type AdoptWorktreeBaseErrorCode = 'worktree_mismatch' | 'invalid_metadata';

export function worktreeBranchOperationTRPCCode(
  code: WorktreeBranchOperationErrorCode
): TRPCError['code'] {
  switch (code) {
    case 'not_a_worktree_session':
      return 'BAD_REQUEST';
    case 'sandbox_not_ready':
      return 'SERVICE_UNAVAILABLE';
    case 'operation_outcome_unknown':
    case 'operation_failed':
    case 'invalid_result':
      return 'INTERNAL_SERVER_ERROR';
    default: {
      const exhaustive: never = code;
      throw new Error(`Unexpected worktree branch operation error code: ${String(exhaustive)}`);
    }
  }
}

export function adoptWorktreeBaseTRPCCode(code: AdoptWorktreeBaseErrorCode): TRPCError['code'] {
  switch (code) {
    case 'worktree_mismatch':
      return 'BAD_REQUEST';
    case 'invalid_metadata':
      return 'INTERNAL_SERVER_ERROR';
    default: {
      const exhaustive: never = code;
      throw new Error(`Unexpected adopt worktree base error code: ${String(exhaustive)}`);
    }
  }
}

/**
 * Flat, session-addressed input for the Worker Sync/Restack routes. The target
 * worktree, branch and sandbox are derived from the session; a caller can only
 * override the base branch and the recorded fork point.
 */
export type WorktreeBranchOperationInput = {
  baseBranch?: string;
  upstreamSha?: string;
};

/**
 * A branch operation that could not run at all (no worktree session, sandbox
 * not ready, invalid sandbox result). These are platform failures, not the
 * wrapper's `refused` status. The Worker maps the code to a bounded tRPC error
 * and never retries: a transport failure may mean the operation completed.
 */
export class WorktreeBranchOperationError extends Error {
  readonly code: WorktreeBranchOperationErrorCode;
  readonly retryable: boolean;

  constructor(code: WorktreeBranchOperationErrorCode, message: string, retryable: boolean) {
    super(message);
    this.name = 'WorktreeBranchOperationError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** DO-returned union: a wrapper result, or a platform failure the Worker surfaces. */
export type WorktreeBranchOperationResponse =
  | { ok: true; result: WorktreeBranchOperationResult }
  | {
      ok: false;
      code: WorktreeBranchOperationErrorCode;
      message: string;
      retryable: boolean;
    };

export function nextRepositoryBase(input: {
  current: { baseBranch?: string; baseSha?: string };
  result: { baseBranch: string | null; baseSha: string | null };
}): { baseBranch?: string; baseSha?: string } {
  const baseBranch = input.result.baseBranch ?? input.current.baseBranch;
  const baseSha = input.result.baseSha ?? input.current.baseSha;
  return {
    ...(baseBranch === undefined ? {} : { baseBranch }),
    ...(baseSha === undefined ? {} : { baseSha }),
  };
}

/** Flat input for the internal `adoptWorktreeBase` metadata mutation. */
export type AdoptWorktreeBaseRequest = {
  expectedWorktreeId: string;
  baseBranch: string;
  baseSha: string;
};

/** DO-returned union for `adoptWorktreeBase`; adoption is metadata only. */
export type AdoptWorktreeBaseResponse =
  | { ok: true }
  | { ok: false; code: AdoptWorktreeBaseErrorCode; message: string };

/** A session may adopt a base only for the worktree it actually belongs to. */
export function matchesExpectedWorktree(
  metadata: SessionMetadata | null,
  expectedWorktreeId: string
): boolean {
  return metadata?.workspace?.worktreeId === expectedWorktreeId;
}

const UNCHANGED_BASE_CACHE_MAX_ENTRIES = 256;
const UNCHANGED_BASE_CACHE_TTL_MS = 60_000;

type UnchangedBaseCacheEntry = {
  baseBranch: string | undefined;
  baseSha: string | undefined;
  fallbackBranch: string | undefined;
  repository: SessionMetadata['repository'];
  repositoryBaseBranch: string | undefined;
  repositoryBaseSha: string | undefined;
  upstreamBranch: string | undefined;
  workspace: SessionMetadata['workspace'];
  workspaceBranchName: string | undefined;
  agent: SessionMetadata['agent'];
  appendSystemPrompt: string | undefined;
  sessionId: string;
  expiresAt: number;
};

const unchangedBaseCache = new Map<SessionMetadata, UnchangedBaseCacheEntry>();

function readUnchangedBaseCache(
  metadata: SessionMetadata,
  base: { baseBranch?: string; baseSha?: string },
  fallbackBranch: string | undefined
): boolean {
  const cached = unchangedBaseCache.get(metadata);
  if (cached === undefined) return false;
  const repository = metadata.repository;
  if (
    cached.expiresAt <= Date.now() ||
    cached.baseBranch !== base.baseBranch ||
    cached.baseSha !== base.baseSha ||
    cached.fallbackBranch !== fallbackBranch ||
    cached.repository !== repository ||
    cached.repositoryBaseBranch !== repository?.baseBranch ||
    cached.repositoryBaseSha !== repository?.baseSha ||
    cached.upstreamBranch !== repository?.upstreamBranch ||
    cached.workspace !== metadata.workspace ||
    cached.workspaceBranchName !== metadata.workspace?.branchName ||
    cached.agent !== metadata.agent ||
    cached.appendSystemPrompt !== metadata.agent?.appendSystemPrompt ||
    cached.sessionId !== metadata.identity.sessionId
  ) {
    unchangedBaseCache.delete(metadata);
    return false;
  }
  return true;
}

function rememberUnchangedBase(
  metadata: SessionMetadata,
  base: { baseBranch?: string; baseSha?: string },
  fallbackBranch: string | undefined
): void {
  if (unchangedBaseCache.size >= UNCHANGED_BASE_CACHE_MAX_ENTRIES) {
    const oldest = unchangedBaseCache.keys().next().value;
    if (oldest !== undefined) unchangedBaseCache.delete(oldest);
  }
  const repository = metadata.repository;
  unchangedBaseCache.set(metadata, {
    baseBranch: base.baseBranch,
    baseSha: base.baseSha,
    fallbackBranch,
    repository,
    repositoryBaseBranch: repository?.baseBranch,
    repositoryBaseSha: repository?.baseSha,
    upstreamBranch: repository?.upstreamBranch,
    workspace: metadata.workspace,
    workspaceBranchName: metadata.workspace?.branchName,
    agent: metadata.agent,
    appendSystemPrompt: metadata.agent?.appendSystemPrompt,
    sessionId: metadata.identity.sessionId,
    expiresAt: Date.now() + UNCHANGED_BASE_CACHE_TTL_MS,
  });
}

/**
 * Applies an effective base to grouped metadata and the stacked instruction.
 *
 * Shared only by operation persistence and sibling base adoption so a sibling
 * session's next Changes capture and system prompt cannot keep the old base.
 */
export function withRepositoryBase(
  metadata: SessionMetadata,
  base: { baseBranch?: string; baseSha?: string },
  fallbackBranch?: string
): SessionMetadata {
  if (metadata.repository === undefined) return metadata;
  if (readUnchangedBaseCache(metadata, base, fallbackBranch)) return metadata;
  const branch =
    metadata.workspace?.branchName ??
    fallbackBranch ??
    metadata.repository.upstreamBranch ??
    metadata.identity.sessionId;
  const effectiveBaseBranch = base.baseBranch ?? metadata.repository.baseBranch;
  const repository = { ...metadata.repository, ...base };
  const appendSystemPrompt =
    metadata.agent === undefined
      ? undefined
      : withStackedWorkspaceInstruction(
          metadata.agent.appendSystemPrompt,
          effectiveBaseBranch,
          branch
        );
  const repositoryUnchanged =
    repository.baseBranch === metadata.repository.baseBranch &&
    repository.baseSha === metadata.repository.baseSha;
  const instructionUnchanged =
    metadata.agent === undefined || appendSystemPrompt === metadata.agent.appendSystemPrompt;
  if (repositoryUnchanged && instructionUnchanged) {
    rememberUnchangedBase(metadata, base, fallbackBranch);
    return metadata;
  }
  const next: SessionMetadata = {
    ...metadata,
    repository,
  };
  if (metadata.agent !== undefined) {
    next.agent = {
      ...metadata.agent,
      appendSystemPrompt,
    };
  }
  return next;
}
