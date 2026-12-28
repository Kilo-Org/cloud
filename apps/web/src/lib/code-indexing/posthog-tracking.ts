/**
 * PostHog tracking utilities for code-indexing feature
 *
 * This module provides wide-event style tracking for all code-indexing operations.
 * Every payload is built from an explicit allowlist of non-sensitive properties:
 * search text, repository paths, branch names, file paths, and user emails must
 * never leave the process through analytics or error tracking.
 */

import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { captureException } from '@sentry/nextjs';

const posthogClient = PostHogClient();

type BaseCodeIndexingEvent = {
  organizationId: string;
  userId: string;
  projectId?: string;
};

type CodeIndexingSearchEvent = BaseCodeIndexingEvent & {
  hasQuery: boolean;
  hasPath: boolean;
  hasPreferBranch: boolean;
  hasFallbackBranch: boolean;
  excludeFilesCount: number;
  resultsCount: number;
  hasResults: boolean;
};

type CodeIndexingDeleteEvent = BaseCodeIndexingEvent & {
  projectId: string;
  hasGitBranch: boolean;
  filePathsCount?: number;
  deletedFiles: number;
  success: boolean;
};

type CodeIndexingManifestEvent = BaseCodeIndexingEvent & {
  projectId: string;
  hasGitBranch: boolean;
  totalFiles: number;
};

type CodeIndexingStatsEvent = BaseCodeIndexingEvent & {
  projectsCount: number;
  totalChunks: number;
  totalFiles: number;
  totalSizeKb: number;
  isAdminOverride: boolean;
};

type CodeIndexingProjectFilesEvent = BaseCodeIndexingEvent & {
  projectId: string;
  page: number;
  pageSize: number;
  totalFiles: number;
  totalPages: number;
  isAdminOverride: boolean;
};

type CodeIndexingDeleteBeforeDateEvent = BaseCodeIndexingEvent & {
  beforeDate: string;
  success: boolean;
};

type CodeIndexingUpsertEvent = BaseCodeIndexingEvent & {
  projectId: string;
  hasGitBranch: boolean;
  isBaseBranch: boolean;
  chunksProcessed: number;
  fileSizeBytes: number;
  success: boolean;
};

type SanitizedProperties = Record<string, string | number | boolean | undefined>;

function captureCodeIndexingEvent(params: {
  event: string;
  source: string;
  distinctId: string;
  properties: SanitizedProperties;
}): void {
  try {
    posthogClient.capture({
      distinctId: params.distinctId,
      event: params.event,
      properties: params.properties,
    });
  } catch (error) {
    captureException(error, {
      tags: { source: params.source },
      extra: { properties: params.properties },
    });
  }
}

export function trackCodeIndexingSearch(properties: CodeIndexingSearchEvent): void {
  captureCodeIndexingEvent({
    event: 'code_indexing_search',
    source: 'posthog_code_indexing_search',
    distinctId: properties.userId,
    properties: {
      organizationId: properties.organizationId,
      userId: properties.userId,
      projectId: properties.projectId,
      hasQuery: properties.hasQuery,
      hasPath: properties.hasPath,
      hasPreferBranch: properties.hasPreferBranch,
      hasFallbackBranch: properties.hasFallbackBranch,
      excludeFilesCount: properties.excludeFilesCount,
      resultsCount: properties.resultsCount,
      hasResults: properties.hasResults,
      feature: 'code-indexing',
      operation: 'search',
    },
  });
}

export function trackCodeIndexingDelete(properties: CodeIndexingDeleteEvent): void {
  const deleteType = properties.hasGitBranch
    ? properties.filePathsCount
      ? 'files'
      : 'branch'
    : 'project';

  captureCodeIndexingEvent({
    event: 'code_indexing_delete',
    source: 'posthog_code_indexing_delete',
    distinctId: properties.userId,
    properties: {
      organizationId: properties.organizationId,
      userId: properties.userId,
      projectId: properties.projectId,
      hasGitBranch: properties.hasGitBranch,
      filePathsCount: properties.filePathsCount,
      deletedFiles: properties.deletedFiles,
      success: properties.success,
      deleteType,
      feature: 'code-indexing',
      operation: 'delete',
    },
  });
}

export function trackCodeIndexingManifest(properties: CodeIndexingManifestEvent): void {
  captureCodeIndexingEvent({
    event: 'code_indexing_manifest',
    source: 'posthog_code_indexing_manifest',
    distinctId: properties.userId,
    properties: {
      organizationId: properties.organizationId,
      userId: properties.userId,
      projectId: properties.projectId,
      hasGitBranch: properties.hasGitBranch,
      totalFiles: properties.totalFiles,
      feature: 'code-indexing',
      operation: 'get_manifest',
    },
  });
}

export function trackCodeIndexingStats(properties: CodeIndexingStatsEvent): void {
  captureCodeIndexingEvent({
    event: 'code_indexing_stats',
    source: 'posthog_code_indexing_stats',
    distinctId: properties.userId,
    properties: {
      organizationId: properties.organizationId,
      userId: properties.userId,
      projectsCount: properties.projectsCount,
      totalChunks: properties.totalChunks,
      totalFiles: properties.totalFiles,
      totalSizeKb: properties.totalSizeKb,
      isAdminOverride: properties.isAdminOverride,
      feature: 'code-indexing',
      operation: 'get_stats',
    },
  });
}

export function trackCodeIndexingProjectFiles(properties: CodeIndexingProjectFilesEvent): void {
  captureCodeIndexingEvent({
    event: 'code_indexing_project_files',
    source: 'posthog_code_indexing_project_files',
    distinctId: properties.userId,
    properties: {
      organizationId: properties.organizationId,
      userId: properties.userId,
      projectId: properties.projectId,
      page: properties.page,
      pageSize: properties.pageSize,
      totalFiles: properties.totalFiles,
      totalPages: properties.totalPages,
      isAdminOverride: properties.isAdminOverride,
      feature: 'code-indexing',
      operation: 'get_project_files',
    },
  });
}

export function trackCodeIndexingDeleteBeforeDate(
  properties: CodeIndexingDeleteBeforeDateEvent
): void {
  captureCodeIndexingEvent({
    event: 'code_indexing_delete_before_date',
    source: 'posthog_code_indexing_delete_before_date',
    distinctId: properties.userId,
    properties: {
      organizationId: properties.organizationId,
      userId: properties.userId,
      beforeDate: properties.beforeDate,
      success: properties.success,
      feature: 'code-indexing',
      operation: 'delete_before_date',
    },
  });
}

export function trackCodeIndexingUpsert(properties: CodeIndexingUpsertEvent): void {
  captureCodeIndexingEvent({
    event: 'code_indexing_upsert',
    source: 'posthog_code_indexing_upsert',
    distinctId: properties.userId,
    properties: {
      organizationId: properties.organizationId,
      userId: properties.userId,
      projectId: properties.projectId,
      hasGitBranch: properties.hasGitBranch,
      isBaseBranch: properties.isBaseBranch,
      chunksProcessed: properties.chunksProcessed,
      fileSizeBytes: properties.fileSizeBytes,
      success: properties.success,
      feature: 'code-indexing',
      operation: 'upsert',
    },
  });
}
