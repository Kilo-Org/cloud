import {
  type CloudAgentWorktreeId,
  cloudAgentWorktreeIdSchema,
} from '@kilocode/session-ingest-contracts';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { NEW_SESSION_PATH } from '@/components/agents/session-list-routes';
import { readTrpcErrorField } from '@/lib/trpc-error';

/** The server's stacked-workspace source answer. */
export type StackedWorkspaceSource =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getStackedWorkspaceSource'];

/**
 * The parent workspace a new session is stacked on. `repository` and
 * `prNumber` only label the target before the authoritative source resolves.
 */
export type StackedWorkspaceTarget = {
  worktreeId: CloudAgentWorktreeId;
  branch: string;
  repository: string;
  prNumber: number | null;
};

/** One phase at a time: loading, ready, a refusal, IP allow-list, or generic error. */
export type StackedWorkspaceState =
  | { kind: 'idle' }
  | { kind: 'loading'; target: StackedWorkspaceTarget }
  | { kind: 'ready'; target: StackedWorkspaceTarget; source: StackedWorkspaceSource }
  | { kind: 'refused'; target: StackedWorkspaceTarget; message: string }
  | { kind: 'ip-allow-list'; target: StackedWorkspaceTarget; message: string }
  | { kind: 'error'; target: StackedWorkspaceTarget };

const GITHUB_IP_ALLOW_LIST_UPSTREAM_CODE = 'github_ip_allow_list';
const USER_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);

function firstParam(raw: Record<string, string | string[] | undefined>, key: string): string {
  const value = raw[key];
  if (Array.isArray(value)) {
    return value[0] ?? '';
  }
  return value ?? '';
}

function parsePrNumber(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Read the stack target from the new-session route params, or null when absent/invalid. */
export function readStackedWorkspaceTarget(
  raw: Record<string, string | string[] | undefined>
): StackedWorkspaceTarget | null {
  const worktreeId = firstParam(raw, 'stackOnWorktreeId');
  const branch = firstParam(raw, 'stackBranch');
  if (worktreeId === '' || branch === '') {
    return null;
  }
  const parsedWorktreeId = cloudAgentWorktreeIdSchema.safeParse(worktreeId);
  if (!parsedWorktreeId.success) {
    return null;
  }
  const repository = firstParam(raw, 'stackRepository');
  const prNumber = parsePrNumber(firstParam(raw, 'stackPrNumber'));
  return {
    worktreeId: parsedWorktreeId.data,
    branch,
    repository,
    prNumber,
  };
}

/** Build the new-session route link that prefills a stacked workspace target. */
export function buildStackedNewSessionHref(target: StackedWorkspaceTarget): string {
  const params = new URLSearchParams();
  params.set('stackOnWorktreeId', target.worktreeId);
  params.set('stackBranch', target.branch);
  if (target.repository.trim().length > 0) {
    params.set('stackRepository', target.repository);
  }
  if (target.prNumber !== null) {
    params.set('stackPrNumber', String(target.prNumber));
  }
  return `${NEW_SESSION_PATH}?${params.toString()}`;
}

/**
 * The stack action is personal Cloud Agent only: organization-scoped stacking
 * is not routed by the mobile UTS link, and a session without a worktree or
 * branch has nothing to stack on.
 */
export function resolveSessionStackedWorkspaceTarget(input: {
  organizationId: string | undefined;
  cloudAgentSessionId: string | null;
  worktreeId: string | null | undefined;
  branch: string | null | undefined;
  repository: string | null | undefined;
}): StackedWorkspaceTarget | null {
  if (
    input.organizationId !== undefined ||
    input.cloudAgentSessionId === null ||
    !input.worktreeId ||
    !input.branch
  ) {
    return null;
  }
  const parsedWorktreeId = cloudAgentWorktreeIdSchema.safeParse(input.worktreeId);
  if (!parsedWorktreeId.success) {
    return null;
  }
  return {
    worktreeId: parsedWorktreeId.data,
    branch: input.branch,
    repository: input.repository ?? '',
    prNumber: null,
  };
}

type StackedWorkspaceErrorClassification = {
  kind: 'refused' | 'ip-allow-list' | 'error';
  message: string;
};

/** Classify a source-read rejection into the user-actionable states the UI renders. */
function classifyStackedWorkspaceError(error: unknown): StackedWorkspaceErrorClassification {
  const upstreamCode = readTrpcErrorField(error, 'upstreamCode');
  if (upstreamCode === GITHUB_IP_ALLOW_LIST_UPSTREAM_CODE) {
    return {
      kind: 'ip-allow-list',
      message: readTrpcErrorField(error, 'message') ?? '',
    };
  }
  const code = readTrpcErrorField(error, 'code');
  if (code !== undefined && USER_REFUSAL_CODES.has(code)) {
    return {
      kind: 'refused',
      message: readTrpcErrorField(error, 'message') ?? '',
    };
  }
  return { kind: 'error', message: '' };
}

/** Resolve the query outcome into one state; the caller preserves prior data on refetch. */
export function resolveStackedWorkspaceState(input: {
  target: StackedWorkspaceTarget | null;
  data: StackedWorkspaceSource | undefined;
  error: unknown;
  isPending: boolean;
}): StackedWorkspaceState {
  const { target } = input;
  if (target === null) {
    return { kind: 'idle' };
  }
  if (input.data !== undefined) {
    return { kind: 'ready', target, source: input.data };
  }
  if (input.error !== null && input.error !== undefined) {
    const classified = classifyStackedWorkspaceError(input.error);
    if (classified.kind === 'ip-allow-list') {
      return { kind: 'ip-allow-list', target, message: classified.message };
    }
    if (classified.kind === 'refused') {
      return { kind: 'refused', target, message: classified.message };
    }
    return { kind: 'error', target };
  }
  return { kind: 'loading', target };
}
