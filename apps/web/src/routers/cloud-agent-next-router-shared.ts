import 'server-only';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import {
  readCloudAgentErrorFields,
  WORKER_SESSION_NOT_FOUND_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';
import {
  createCloudAgentNextClient,
  rethrowCloudAgentError,
  type CloudAgentNextClient,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { createCloudAgentControlToken } from '@/lib/cloud-agent-next/request-control-token';
import {
  fetchRepositoryUsageByKey,
  filterRepositoriesBySearch,
  paginateRepositories,
  sortRepositoriesByUsage,
} from '@/lib/cloud-agent/order-repositories';
import { mintTerminalTicket, type EntryTicketAuth } from '@/lib/cloud-agent/uts-entry-ticket';
import { CLOUD_AGENT_READ_ERRORS, passiveSessionReadTrpcError } from '@/lib/session-trpc-errors';
import {
  withControlPlaneReadBudget,
  controlPlaneReadBudgetMs,
  type ControlPlaneReadClock,
} from '@/lib/control-plane-read-budget';
import {
  WORKER_CALL_REPLAY_DEADLINE_MS,
  type WorkerCallBudget,
} from '@/lib/cloud-agent-next/worker-call-scope';

type RepositoryListingInput = { search?: string; limit?: number; offset?: number };
type RepositoryWithFullName = { fullName: string };

export function hasRepositoryQuery(input: RepositoryListingInput): boolean {
  return (
    input.search !== undefined ||
    input.limit !== undefined ||
    (input.offset !== undefined && input.offset !== 0)
  );
}

export function buildTerminalUrl(params: {
  cloudAgentSessionId: string;
  ptyId: string;
  ticket: string;
}): string {
  const search = new URLSearchParams({
    cloudAgentSessionId: params.cloudAgentSessionId,
    ptyId: params.ptyId,
    ticket: params.ticket,
  });
  return `/terminal?${search.toString()}`;
}

export async function createTerminalTicket(params: {
  headers: Headers | undefined;
  userId: string;
  organizationId?: string;
  cloudAgentSessionId: string;
  ptyId: string;
  auth?: EntryTicketAuth;
}) {
  const signed = await mintTerminalTicket(params);

  return {
    wsUrl: buildTerminalUrl({
      cloudAgentSessionId: params.cloudAgentSessionId,
      ptyId: params.ptyId,
      ticket: signed.ticket,
    }),
    ticket: signed.ticket,
    expiresAt: signed.expiresAt,
  };
}

/**
 * Maps one hosted workspace Worker failure onto the tRPC answer clients
 * already retry, preserving the Worker's not-found and refusal codes.
 */
export function rethrowHostedWorkspaceError(error: unknown): never {
  if (error instanceof TRPCClientError) {
    const { code, httpStatus } = readCloudAgentErrorFields(error);
    if (code === 'SERVICE_UNAVAILABLE' || httpStatus === 503) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: CLOUD_AGENT_READ_ERRORS.hostedWorkspaceData,
        cause: error,
      });
    }
  }
  rethrowCloudAgentError(error);
}

/**
 * Reads one passive session inventory from the Worker under the caller's
 * control-plane budget, forwarding the procedure's abort signal and mapping
 * failure through the shared session read errors.
 */
export async function readPassiveSessionInventory<TResult>(params: {
  ctx: ControlPlaneReadClock;
  ingressAt: number;
  signal?: AbortSignal;
  read: (options: WorkerCallBudget) => Promise<TResult>;
  mapError?: (error: unknown) => TRPCError | undefined;
}): Promise<TResult> {
  const readBudgetMs = controlPlaneReadBudgetMs(params.ctx);
  const readStartedAt = performance.now();
  try {
    return await withControlPlaneReadBudget({
      clock: params.ctx,
      message: CLOUD_AGENT_READ_ERRORS.sessionState,
      read: () =>
        params.read({
          ...(params.signal === undefined ? {} : { signal: params.signal }),
          ...(readBudgetMs === null
            ? { replayDeadlineAt: params.ingressAt + WORKER_CALL_REPLAY_DEADLINE_MS }
            : { deadlineAt: Date.now() + readBudgetMs }),
        }),
    });
  } catch (error) {
    const messages = {
      notFound: WORKER_SESSION_NOT_FOUND_MESSAGE,
      unavailable: CLOUD_AGENT_READ_ERRORS.sessionState,
    };
    throw (
      params.mapError?.(error) ??
      passiveSessionReadTrpcError(error, messages, {
        path: params.ctx.trpcPath,
        startedAt: readStartedAt,
      }) ??
      error
    );
  }
}

export async function withHostedWorkspaceClient<T>(
  ctx: { user: Parameters<typeof createCloudAgentControlToken>[0]; headersList?: Headers },
  organizationId: string | undefined,
  call: (client: CloudAgentNextClient) => Promise<T>
): Promise<T> {
  const authToken =
    organizationId === undefined
      ? await createCloudAgentControlToken(ctx.user, ctx.headersList)
      : await createCloudAgentControlToken(ctx.user, ctx.headersList, { organizationId });
  const client = createCloudAgentNextClient(authToken);
  try {
    return await call(client);
  } catch (error) {
    rethrowHostedWorkspaceError(error);
  }
}

export async function filterAndLoadOrganizationRepositoryUsage<
  T extends RepositoryWithFullName,
>(params: {
  repositories: T[];
  search?: string;
  userId: string;
  organizationId: string;
  headersList?: Headers;
}): Promise<{
  repositories: T[];
  usageByKey: Awaited<ReturnType<typeof fetchRepositoryUsageByKey>>;
}> {
  const filteredRepositories =
    params.search === undefined
      ? params.repositories
      : filterRepositoriesBySearch(params.repositories, params.search);
  const usageByKey =
    filteredRepositories.length <= 1
      ? null
      : await fetchRepositoryUsageByKey({
          userId: params.userId,
          organizationId: params.organizationId,
          ...(params.headersList === undefined ? {} : { headersList: params.headersList }),
        });
  return { repositories: filteredRepositories, usageByKey };
}

export function sortAndPaginateRepositoryListing<T extends RepositoryWithFullName>(params: {
  platform: 'github' | 'gitlab';
  repositories: T[];
  usageByKey: Awaited<ReturnType<typeof fetchRepositoryUsageByKey>>;
  gitlabInstanceUrl?: string;
  input: RepositoryListingInput;
}): { repositories: T[]; pagination: { totalCount: number; hasMore: boolean } | null } {
  const sortedRepositories = sortRepositoriesByUsage({
    platform: params.platform,
    repositories: params.repositories,
    usageByKey: params.usageByKey,
    ...(params.gitlabInstanceUrl === undefined
      ? {}
      : { gitlabInstanceUrl: params.gitlabInstanceUrl }),
  });
  const page = hasRepositoryQuery(params.input)
    ? paginateRepositories({
        repositories: sortedRepositories,
        ...(params.input.limit === undefined ? {} : { limit: params.input.limit }),
        ...(params.input.offset === undefined ? {} : { offset: params.input.offset }),
      })
    : null;
  return {
    repositories: page === null ? sortedRepositories : page.repositories,
    pagination: page === null ? null : { totalCount: page.totalCount, hasMore: page.hasMore },
  };
}
