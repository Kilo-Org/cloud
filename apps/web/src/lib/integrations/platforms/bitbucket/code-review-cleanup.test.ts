jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    cancelReview: jest.fn(),
  },
}));

jest.mock('@/lib/code-reviews/db/code-reviews', () => ({
  disableBitbucketCodeReviewerForIntegration: jest.fn(),
}));

jest.mock('./code-review-grant', () => ({
  revokeBitbucketCodeReviewGrants: jest.fn(),
}));

jest.mock('./code-review-webhooks', () => ({
  deleteBitbucketCodeReviewWorkspaceWebhooksBestEffort: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn() },
}));

jest.mock('../git-forge-grants', () => ({
  retireBitbucketWorkspaceAccessTokenGrant: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import {
  disableBitbucketCodeReviewerForIntegration,
  type CancelledReviewRow,
} from '@/lib/code-reviews/db/code-reviews';
import { retireBitbucketWorkspaceAccessTokenGrant } from '../git-forge-grants';
import {
  cleanupBitbucketCodeReviewerForIntegration,
  cleanupBitbucketCodeReviewerForOrganization,
} from './code-review-cleanup';
import { revokeBitbucketCodeReviewGrants } from './code-review-grant';
import { deleteBitbucketCodeReviewWorkspaceWebhooksBestEffort } from './code-review-webhooks';

const mockCancelReview = codeReviewWorkerClient.cancelReview as jest.Mock;
const mockDisable = disableBitbucketCodeReviewerForIntegration as jest.Mock;
const mockRevoke = revokeBitbucketCodeReviewGrants as jest.Mock;
const mockDeleteWebhooks = deleteBitbucketCodeReviewWorkspaceWebhooksBestEffort as jest.Mock;
const mockSelect = db.select as jest.Mock;
const mockRetireWorkspaceGrant = retireBitbucketWorkspaceAccessTokenGrant as jest.Mock;

const input = {
  organizationId: 'org-1',
  integrationId: 'int-1',
  workspace: { uuid: 'ws-uuid', slug: 'ws-slug' },
};

function makeCancelledReview(overrides: Partial<CancelledReviewRow> = {}): CancelledReviewRow {
  return {
    id: 'review-1',
    prevStatus: 'running',
    sessionId: null,
    latestActiveAttemptId: null,
    checkRunId: null,
    headSha: 'head-sha',
    headRef: 'feature',
    prNumber: 1,
    platform: 'bitbucket',
    platformProjectId: null,
    platformIntegrationId: 'int-1',
    triggerSource: null,
    ...overrides,
  };
}

const runningReview = makeCancelledReview({
  id: 'review-1',
  prevStatus: 'running',
  latestActiveAttemptId: 'attempt-1',
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDisable.mockResolvedValue([]);
  mockCancelReview.mockResolvedValue(undefined);
  mockDeleteWebhooks.mockResolvedValue(undefined);
  mockRevoke.mockResolvedValue(undefined);
  mockSelect.mockReset();
  mockRetireWorkspaceGrant.mockReset().mockResolvedValue(undefined);
});

it('starts webhook deletion while review cancellation is still pending', async () => {
  const cancel = deferred<void>();
  const webhookStarted = deferred<void>();
  mockDisable.mockResolvedValue([runningReview]);
  mockCancelReview.mockReturnValue(cancel.promise);
  mockDeleteWebhooks.mockImplementation(async () => {
    webhookStarted.resolve();
  });

  const cleanup = cleanupBitbucketCodeReviewerForIntegration(input);

  await webhookStarted.promise;
  expect(mockDeleteWebhooks).toHaveBeenCalledTimes(1);
  expect(mockRevoke).not.toHaveBeenCalled();

  cancel.resolve();
  await cleanup;
  expect(mockRevoke).toHaveBeenCalledWith('org-1', 'int-1');
});

it('waits for disable before starting either cleanup leg and aborts on disable failure', async () => {
  const disable = deferred<CancelledReviewRow[]>();
  mockDisable.mockReturnValue(disable.promise);

  const cleanup = cleanupBitbucketCodeReviewerForIntegration(input);
  expect(mockCancelReview).not.toHaveBeenCalled();
  expect(mockDeleteWebhooks).not.toHaveBeenCalled();
  expect(mockRevoke).not.toHaveBeenCalled();

  disable.reject(new Error('disable failed'));
  await expect(cleanup).rejects.toThrow('disable failed');
  expect(mockCancelReview).not.toHaveBeenCalled();
  expect(mockDeleteWebhooks).not.toHaveBeenCalled();
  expect(mockRevoke).not.toHaveBeenCalled();
});

it('only cancels queued and running reviews and isolates cancel failures', async () => {
  mockDisable.mockResolvedValue([
    runningReview,
    makeCancelledReview({
      id: 'review-2',
      prevStatus: 'queued',
      latestActiveAttemptId: null,
    }),
    makeCancelledReview({ id: 'review-3', prevStatus: 'pending' }),
  ]);
  mockCancelReview.mockRejectedValueOnce(new Error('cancel failed'));

  await cleanupBitbucketCodeReviewerForIntegration(input);

  expect(mockCancelReview).toHaveBeenCalledTimes(2);
  expect(mockCancelReview).toHaveBeenCalledWith(
    'review-1',
    'Bitbucket Code Reviewer disabled',
    'attempt-1',
    'user_cancelled'
  );
  expect(mockCancelReview).toHaveBeenCalledWith(
    'review-2',
    'Bitbucket Code Reviewer disabled',
    undefined,
    'user_cancelled'
  );
  expect(mockDeleteWebhooks).toHaveBeenCalledTimes(1);
  expect(mockRevoke).toHaveBeenCalledWith('org-1', 'int-1');
});

it('revokes grants after webhook deletion settles and skips webhook deletion without a workspace', async () => {
  const webhook = deferred<void>();
  const webhookStarted = deferred<void>();
  mockDeleteWebhooks.mockImplementation(() => {
    webhookStarted.resolve();
    return webhook.promise;
  });

  const withWorkspace = cleanupBitbucketCodeReviewerForIntegration(input);
  await webhookStarted.promise;
  expect(mockRevoke).not.toHaveBeenCalled();
  webhook.resolve();
  await withWorkspace;
  expect(mockDeleteWebhooks).toHaveBeenCalledWith({
    organizationId: 'org-1',
    workspace: {
      integrationId: 'int-1',
      workspaceUuid: 'ws-uuid',
      workspaceSlug: 'ws-slug',
    },
  });
  expect(mockRevoke).toHaveBeenCalledWith('org-1', 'int-1');

  jest.clearAllMocks();
  mockDisable.mockResolvedValue([runningReview]);
  await cleanupBitbucketCodeReviewerForIntegration({
    organizationId: 'org-1',
    integrationId: 'int-1',
  });
  expect(mockCancelReview).toHaveBeenCalledTimes(1);
  expect(mockDeleteWebhooks).not.toHaveBeenCalled();
  expect(mockRevoke).toHaveBeenCalledWith('org-1', 'int-1');
});

it('cleans up every Bitbucket integration and retires workspace grants best-effort', async () => {
  const grantId = crypto.randomUUID();
  mockSelect.mockReturnValue({
    from: () => ({
      where: async () => [
        {
          id: 'int-workspace',
          integrationType: 'workspace_access_token',
          workspaceUuid: 'ws-uuid',
          workspaceSlug: 'ws-slug',
          metadata: { workflowGrantId: grantId },
        },
        {
          id: 'int-oauth',
          integrationType: 'oauth',
          workspaceUuid: null,
          workspaceSlug: null,
          metadata: {},
        },
      ],
    }),
  });
  mockDisable
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('transient disable failure'));
  mockRetireWorkspaceGrant.mockRejectedValueOnce(new Error('UTS unavailable'));

  await expect(
    cleanupBitbucketCodeReviewerForOrganization({ organizationId: 'org-delete' })
  ).resolves.toBeUndefined();

  expect(mockDisable).toHaveBeenCalledWith({
    organizationId: 'org-delete',
    integrationId: 'int-workspace',
  });
  expect(mockDisable).toHaveBeenCalledWith({
    organizationId: 'org-delete',
    integrationId: 'int-oauth',
  });
  expect(mockDeleteWebhooks).toHaveBeenCalledWith({
    organizationId: 'org-delete',
    workspace: {
      integrationId: 'int-workspace',
      workspaceUuid: 'ws-uuid',
      workspaceSlug: 'ws-slug',
    },
  });
  expect(mockRevoke).toHaveBeenCalledWith('org-delete', 'int-workspace');
  expect(mockRevoke).toHaveBeenCalledWith('org-delete', 'int-oauth');
  expect(mockRetireWorkspaceGrant).toHaveBeenCalledWith(grantId, 'org-delete');
});
