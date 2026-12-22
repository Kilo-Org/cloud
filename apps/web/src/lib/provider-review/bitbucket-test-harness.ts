// Shared helpers for the Bitbucket provider-review suites. The workspace access-token
// repository-cache mock factory is loaded via jest.requireActual inside each jest.mock
// factory so hoisting behavior is unchanged.

import { jest } from '@jest/globals';
import type { BitbucketReviewError, BitbucketReviewOwner } from './bitbucket-authorization';

type WorkspaceAccessTokenStatusFixture = {
  status: string;
  integrationId?: string | null;
  workspace?: { uuid: string; slug: string; displayName?: string } | null;
};

type CachedRepositoriesFixture = {
  status: string;
  repositories: Array<{
    id: string;
    workspaceUuid: string;
    name: string;
    fullName: string;
    private: boolean;
    defaultBranch: string;
  }>;
  syncedAt: string;
};

export const mockGetBitbucketWorkspaceAccessTokenStatus =
  jest.fn<(...args: unknown[]) => Promise<WorkspaceAccessTokenStatusFixture>>();
export const mockReadCachedRepositories =
  jest.fn<(input: unknown) => Promise<CachedRepositoriesFixture>>();

export function createWorkspaceAccessTokenRepositoryCacheMock() {
  return {
    getBitbucketWorkspaceAccessTokenStatus: (...args: unknown[]) =>
      mockGetBitbucketWorkspaceAccessTokenStatus(...args),
    readCachedBitbucketWorkspaceAccessTokenRepositories: (input: unknown) =>
      mockReadCachedRepositories(input),
    loadBitbucketWorkspaceAuthorizationSnapshot: async (input: {
      expectedWorkspaceSlug?: string;
    }) => {
      const status = await mockGetBitbucketWorkspaceAccessTokenStatus('org_1');
      const grantRow = {
        metadata: {
          displayName: 'Fixture',
          workflowGrantId: '12345678-1234-4234-9234-123456789abc',
        },
        parsedMetadata: {
          displayName: 'Fixture',
          workflowGrantId: '12345678-1234-4234-9234-123456789abc',
        },
        createdByUserId: 'user_1',
        member: true,
        integrationEligible: true,
      };
      if (status.status === 'not_connected') {
        return {
          status: 'not_connected',
          integrationId: null,
          workspace: null,
          repositories: null,
          grantRow: null,
        };
      }
      const workspace = status.workspace
        ? { uuid: status.workspace.uuid, slug: status.workspace.slug }
        : null;
      if (status.status !== 'connected' || !workspace) {
        return {
          status: 'reconnect_required',
          integrationId: status.integrationId ?? null,
          workspace,
          repositories: null,
          grantRow,
        };
      }
      const expected = input.expectedWorkspaceSlug?.toLowerCase();
      const repositories =
        expected === undefined || expected === workspace.slug.toLowerCase()
          ? await mockReadCachedRepositories({
              organizationId: 'org_1',
              expectedIntegrationId: status.integrationId,
            })
          : null;
      return {
        status: 'connected',
        integrationId: status.integrationId,
        workspace,
        repositories,
        grantRow,
      };
    },
  };
}

export const ORG_OWNER = {
  type: 'organization',
  organizationId: 'org_1',
  userId: 'user_1',
} satisfies BitbucketReviewOwner;

export const WORKSPACE = { uuid: '12345678-1234-1234-1234-123456789012', slug: 'acme' };

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Await a rejection and return it typed, without a success-branch union. */
export async function captureRejection(promise: Promise<unknown>): Promise<BitbucketReviewError> {
  try {
    await promise;
  } catch (reason) {
    return reason as BitbucketReviewError;
  }
  throw new Error('Expected the call to reject.');
}

/** Yield the event loop until a concurrent-call predicate holds. */
export async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error('Condition was not met.');
}

/** Drain pending microtasks and stream reads. */
export async function drainTasks(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
