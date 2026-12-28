import { beforeEach, describe, expect, test } from '@jest/globals';

// Jest also runs these factories while generating automatic mocks, so share
// one mock instance across calls.
// eslint-disable-next-line no-var
var mockPosthogCapture: jest.Mock;
// eslint-disable-next-line no-var
var mockCaptureException: jest.Mock;

jest.mock('@kilocode/web-shared/lib/posthog', () => {
  mockPosthogCapture ??= jest.fn();
  const capture = mockPosthogCapture;
  return {
    __esModule: true,
    default: jest.fn(() => ({ capture })),
  };
});

jest.mock('@sentry/nextjs', () => {
  mockCaptureException ??= jest.fn();
  return { captureException: mockCaptureException };
});

import {
  trackCodeIndexingSearch,
  trackCodeIndexingDelete,
  trackCodeIndexingManifest,
  trackCodeIndexingStats,
  trackCodeIndexingProjectFiles,
  trackCodeIndexingDeleteBeforeDate,
  trackCodeIndexingUpsert,
} from './posthog-tracking';

const USER_ID = 'synthetic-user-0001';
const ORGANIZATION_ID = 'synthetic-org-0001';

const CANARIES = {
  query: 'SYNTHETIC_CANARY_QUERY_MARKER_7f3a',
  path: 'SYNTHETIC_CANARY_PATH_MARKER_9c2b',
  preferBranch: 'SYNTHETIC_CANARY_PREFER_BRANCH_MARKER_4d1e',
  fallbackBranch: 'SYNTHETIC_CANARY_FALLBACK_BRANCH_MARKER_8a6f',
  gitBranch: 'SYNTHETIC_CANARY_GIT_BRANCH_MARKER_2b5c',
  filePath: 'SYNTHETIC_CANARY_FILE_PATH_MARKER_6e0d',
  distinctId: 'SYNTHETIC_CANARY_DISTINCT_ID_MARKER@example.invalid',
  email: 'SYNTHETIC_CANARY_EMAIL_MARKER@example.invalid',
  googleUserEmail: 'SYNTHETIC_CANARY_GOOGLE_EMAIL_MARKER@example.invalid',
};

const CANARY_MARKERS = Object.values(CANARIES);

const rawCanaryFields = {
  query: CANARIES.query,
  path: CANARIES.path,
  preferBranch: CANARIES.preferBranch,
  fallbackBranch: CANARIES.fallbackBranch,
  gitBranch: CANARIES.gitBranch,
  filePath: CANARIES.filePath,
  distinctId: CANARIES.distinctId,
  email: CANARIES.email,
  google_user_email: CANARIES.googleUserEmail,
};

const base = {
  organizationId: ORGANIZATION_ID,
  userId: USER_ID,
};

type TrackingInvocation = {
  event: string;
  operation: string;
  source: string;
  run: () => void;
  expectedProperties: Record<string, string | number | boolean>;
};

const invocations: TrackingInvocation[] = [
  {
    event: 'code_indexing_search',
    operation: 'search',
    source: 'posthog_code_indexing_search',
    run: () =>
      trackCodeIndexingSearch({
        ...base,
        ...rawCanaryFields,
        projectId: 'synthetic-project-search',
        hasQuery: true,
        hasPath: true,
        hasPreferBranch: true,
        hasFallbackBranch: true,
        excludeFilesCount: 2,
        resultsCount: 3,
        hasResults: true,
      } as never),
    expectedProperties: {
      projectId: 'synthetic-project-search',
      hasQuery: true,
      hasPath: true,
      hasPreferBranch: true,
      hasFallbackBranch: true,
      excludeFilesCount: 2,
      resultsCount: 3,
      hasResults: true,
    },
  },
  {
    event: 'code_indexing_delete',
    operation: 'delete',
    source: 'posthog_code_indexing_delete',
    run: () =>
      trackCodeIndexingDelete({
        ...base,
        ...rawCanaryFields,
        projectId: 'synthetic-project-delete',
        hasGitBranch: true,
        filePathsCount: 2,
        deletedFiles: 2,
        success: true,
      } as never),
    expectedProperties: {
      projectId: 'synthetic-project-delete',
      hasGitBranch: true,
      filePathsCount: 2,
      deletedFiles: 2,
      success: true,
      deleteType: 'files',
    },
  },
  {
    event: 'code_indexing_delete',
    operation: 'delete',
    source: 'posthog_code_indexing_delete',
    run: () =>
      trackCodeIndexingDelete({
        ...base,
        ...rawCanaryFields,
        projectId: 'synthetic-project-delete',
        hasGitBranch: true,
        deletedFiles: 0,
        success: true,
      } as never),
    expectedProperties: {
      hasGitBranch: true,
      deletedFiles: 0,
      success: true,
      deleteType: 'branch',
    },
  },
  {
    event: 'code_indexing_delete',
    operation: 'delete',
    source: 'posthog_code_indexing_delete',
    run: () =>
      trackCodeIndexingDelete({
        ...base,
        ...rawCanaryFields,
        projectId: 'synthetic-project-delete',
        hasGitBranch: false,
        deletedFiles: 4,
        success: true,
      } as never),
    expectedProperties: {
      hasGitBranch: false,
      deletedFiles: 4,
      success: true,
      deleteType: 'project',
    },
  },
  {
    event: 'code_indexing_manifest',
    operation: 'get_manifest',
    source: 'posthog_code_indexing_manifest',
    run: () =>
      trackCodeIndexingManifest({
        ...base,
        ...rawCanaryFields,
        projectId: 'synthetic-project-manifest',
        hasGitBranch: true,
        totalFiles: 12,
      } as never),
    expectedProperties: {
      projectId: 'synthetic-project-manifest',
      hasGitBranch: true,
      totalFiles: 12,
    },
  },
  {
    event: 'code_indexing_stats',
    operation: 'get_stats',
    source: 'posthog_code_indexing_stats',
    run: () =>
      trackCodeIndexingStats({
        ...base,
        ...rawCanaryFields,
        projectsCount: 1,
        totalChunks: 20,
        totalFiles: 5,
        totalSizeKb: 100,
        isAdminOverride: false,
      } as never),
    expectedProperties: {
      projectsCount: 1,
      totalChunks: 20,
      totalFiles: 5,
      totalSizeKb: 100,
      isAdminOverride: false,
    },
  },
  {
    event: 'code_indexing_project_files',
    operation: 'get_project_files',
    source: 'posthog_code_indexing_project_files',
    run: () =>
      trackCodeIndexingProjectFiles({
        ...base,
        ...rawCanaryFields,
        projectId: 'synthetic-project-files',
        page: 2,
        pageSize: 20,
        totalFiles: 5,
        totalPages: 3,
        isAdminOverride: true,
      } as never),
    expectedProperties: {
      projectId: 'synthetic-project-files',
      page: 2,
      pageSize: 20,
      totalFiles: 5,
      totalPages: 3,
      isAdminOverride: true,
    },
  },
  {
    event: 'code_indexing_delete_before_date',
    operation: 'delete_before_date',
    source: 'posthog_code_indexing_delete_before_date',
    run: () =>
      trackCodeIndexingDeleteBeforeDate({
        ...base,
        ...rawCanaryFields,
        beforeDate: '2026-01-01T00:00:00.000Z',
        success: true,
      } as never),
    expectedProperties: {
      beforeDate: '2026-01-01T00:00:00.000Z',
      success: true,
    },
  },
  {
    event: 'code_indexing_upsert',
    operation: 'upsert',
    source: 'posthog_code_indexing_upsert',
    run: () =>
      trackCodeIndexingUpsert({
        ...base,
        ...rawCanaryFields,
        projectId: 'synthetic-project-upsert',
        hasGitBranch: true,
        isBaseBranch: false,
        chunksProcessed: 4,
        fileSizeBytes: 1234,
        success: false,
      } as never),
    expectedProperties: {
      projectId: 'synthetic-project-upsert',
      hasGitBranch: true,
      isBaseBranch: false,
      chunksProcessed: 4,
      fileSizeBytes: 1234,
      success: false,
    },
  },
];

function expectNoCanaryMarkers(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const marker of CANARY_MARKERS) {
    expect(serialized).not.toContain(marker);
  }
}

describe('code-indexing PostHog tracking', () => {
  beforeEach(() => {
    mockPosthogCapture.mockReset();
    mockCaptureException.mockReset();
  });

  test('builds every PostHog payload from the allowlist and uses the Kilo user ID', () => {
    for (const invocation of invocations) {
      invocation.run();
    }

    expect(mockPosthogCapture).toHaveBeenCalledTimes(invocations.length);

    for (const [index, invocation] of invocations.entries()) {
      const capturePayload = mockPosthogCapture.mock.calls[index]?.[0];
      expectNoCanaryMarkers(capturePayload);
      expect(capturePayload).toMatchObject({
        distinctId: USER_ID,
        event: invocation.event,
        properties: {
          organizationId: ORGANIZATION_ID,
          userId: USER_ID,
          feature: 'code-indexing',
          operation: invocation.operation,
          ...invocation.expectedProperties,
        },
      });
    }

    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  test('uses only the sanitized payload in Sentry extras when capture throws', () => {
    for (const invocation of invocations) {
      mockPosthogCapture.mockReset();
      mockCaptureException.mockReset();
      mockPosthogCapture.mockImplementationOnce(() => {
        throw new Error('synthetic capture failure');
      });

      invocation.run();

      expect(mockPosthogCapture).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);

      const capturePayload = mockPosthogCapture.mock.calls[0]?.[0];
      expectNoCanaryMarkers(capturePayload);

      const sentryOptions = mockCaptureException.mock.calls[0]?.[1];
      expectNoCanaryMarkers(sentryOptions);
      expect(sentryOptions).toMatchObject({
        tags: { source: invocation.source },
        extra: {
          properties: {
            ...invocation.expectedProperties,
          },
        },
      });
      expect(sentryOptions.extra.properties).toEqual(capturePayload.properties);
    }
  });
});
