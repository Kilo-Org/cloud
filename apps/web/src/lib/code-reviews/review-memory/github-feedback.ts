import type { PlatformIntegration } from '@kilocode/db/schema';

import {
  getCollaboratorPermissionLevel,
  getGitHubReviewComment,
  type CollaboratorPermission,
  type GitHubAppType,
} from '@/lib/integrations/platforms/github/adapter';
import type { PullRequestReviewCommentPayload } from '@/lib/integrations/platforms/github/webhook-schemas';
import { isKiloGitHubBotLogin, isKiloReviewBotAuthor } from '@/lib/code-reviews/kilo-bot-logins';
import { recordReplyFeedbackEvent, type ReviewMemoryOwner } from './db';
import { isReviewMemoryEnabled } from './settings';

export const REVIEW_MEMORY_FEEDBACK_EXCERPT_MAX_LENGTH = 2_000;
const REVIEW_MEMORY_DENIED_PERMISSION_CACHE_TTL_MS = 5 * 60_000;
const REVIEW_MEMORY_UNAVAILABLE_PERMISSION_CACHE_TTL_MS = 60_000;
const REVIEW_MEMORY_LOOKUP_WINDOW_MS = 60_000;
/** GitHub lookups one author can cause in one repository per window. */
export const REVIEW_MEMORY_LOOKUP_LIMIT = 30;
const REVIEW_MEMORY_CACHE_MAX_ENTRIES = 5_000;

/** Only refusals are cached: a grant is read again for every reply, so a removed collaborator loses it at once. */
type DeniedPermissionCacheEntry = {
  value: CollaboratorPermission | null;
  expiresAtMs: number;
};

const deniedPermissionCache = new Map<string, DeniedPermissionCacheEntry>();
const lookupWindows = new Map<string, { count: number; expiresAtMs: number }>();
const repositoryPermissionInFlight = new Map<string, Promise<CollaboratorPermission | null>>();

export type FetchParentReviewComment = (input: {
  installationId: string;
  appType: GitHubAppType;
  owner: string;
  repo: string;
  commentId: number;
}) => Promise<{
  id: number;
  body: string;
  userLogin: string | null;
  userType: string | null;
  userId: number | null;
} | null>;

export type FetchRepositoryPermission = (input: {
  installationId: string;
  appType: GitHubAppType;
  owner: string;
  repo: string;
  username: string;
}) => Promise<CollaboratorPermission | null>;

export async function handleGitHubReviewCommentReply(input: {
  payload: PullRequestReviewCommentPayload;
  integration: PlatformIntegration;
  deliveryId: string;
  fetchParentComment?: FetchParentReviewComment;
  fetchRepositoryPermission?: FetchRepositoryPermission;
}): Promise<{ recorded: boolean; reason?: string; eventId?: string }> {
  if (input.payload.action !== 'created') return { recorded: false, reason: 'comment-not-created' };

  const parentCommentId = input.payload.comment.in_reply_to_id ?? null;
  if (!parentCommentId) return { recorded: false, reason: 'not-review-comment-reply' };

  if (isKiloGitHubBotLogin(input.payload.comment.user.login)) {
    return { recorded: false, reason: 'bot-authored-comment' };
  }

  const owner = ownerFromIntegration(input.integration);
  if (!owner) return { recorded: false, reason: 'missing-owner' };

  if (!(await isReviewMemoryEnabled({ owner, platform: 'github' }))) {
    return { recorded: false, reason: 'review-memory-disabled' };
  }

  const [repoOwner, repo] = input.payload.repository.full_name.split('/');
  if (!repoOwner || !repo) return { recorded: false, reason: 'invalid-repo-name' };

  const installationId = input.payload.installation.id.toString();
  const appType = input.integration.github_app_type ?? 'standard';
  const permissionInput = {
    installationId,
    appType,
    owner: repoOwner,
    repo,
    username: input.payload.comment.user.login,
  };
  const authorKey = repositoryPermissionCacheKey(permissionInput);
  // Anyone can reply on a public pull request, so a known refusal and the
  // lookup limit are applied before the first GitHub request.
  const denied = deniedPermissionCache.get(authorKey);
  if (denied && denied.expiresAtMs > Date.now()) return permissionRefusal(denied.value);
  if (!reserveLookup(authorKey)) return { recorded: false, reason: 'lookup-rate-limited' };

  const fetchParentComment = input.fetchParentComment ?? defaultFetchParentComment;
  const fetchRepositoryPermission =
    input.fetchRepositoryPermission ?? defaultFetchRepositoryPermission;
  const parent = await fetchParentComment({
    installationId,
    appType,
    owner: repoOwner,
    repo,
    commentId: parentCommentId,
  });

  if (!parent) return { recorded: false, reason: 'parent-comment-not-found' };
  if (
    !isKiloReviewBotAuthor({
      type: parent.userType ?? '',
      id: parent.userId,
    })
  ) {
    return { recorded: false, reason: 'not-kilo-comment' };
  }

  const repositoryPermission = await fetchLiveRepositoryPermission(
    fetchRepositoryPermission,
    permissionInput,
    authorKey
  );
  if (repositoryPermission !== 'admin' && repositoryPermission !== 'write') {
    return permissionRefusal(repositoryPermission);
  }

  const result = await recordReplyFeedbackEvent({
    owner,
    platform: 'github',
    repoFullName: input.payload.repository.full_name,
    prNumber: input.payload.pull_request.number,
    kiloCommentId: String(parentCommentId),
    replyExcerpt: truncateReviewMemoryFeedbackExcerpt(input.payload.comment.body),
    kiloCommentExcerpt: truncateReviewMemoryFeedbackExcerpt(parent.body),
    occurredAt: input.payload.comment.created_at ?? new Date().toISOString(),
  });

  return { recorded: result.created, eventId: result.event.id };
}

function ownerFromIntegration(integration: PlatformIntegration): ReviewMemoryOwner | null {
  if (integration.owned_by_organization_id) {
    return { type: 'org', id: integration.owned_by_organization_id };
  }
  if (integration.owned_by_user_id) {
    return { type: 'user', id: integration.owned_by_user_id };
  }
  return null;
}

function truncateReviewMemoryFeedbackExcerpt(value: string): string {
  return value.slice(0, REVIEW_MEMORY_FEEDBACK_EXCERPT_MAX_LENGTH);
}

function permissionRefusal(permission: CollaboratorPermission | null) {
  return {
    recorded: false,
    reason:
      permission === null
        ? 'repository-permission-unavailable'
        : 'insufficient-repository-permission',
  };
}

function reserveLookup(authorKey: string): boolean {
  const now = Date.now();
  const current = lookupWindows.get(authorKey);
  if (current && current.expiresAtMs > now) {
    if (current.count >= REVIEW_MEMORY_LOOKUP_LIMIT) return false;
    current.count += 1;
    return true;
  }
  setBounded(lookupWindows, authorKey, {
    count: 1,
    expiresAtMs: now + REVIEW_MEMORY_LOOKUP_WINDOW_MS,
  });
  return true;
}

/** Stores an entry as the newest one and evicts the oldest past the size bound. */
function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= REVIEW_MEMORY_CACHE_MAX_ENTRIES) return;
  const oldest = map.keys().next();
  if (!oldest.done) map.delete(oldest.value);
}

async function fetchLiveRepositoryPermission(
  fetchRepositoryPermission: FetchRepositoryPermission,
  input: Parameters<FetchRepositoryPermission>[0],
  cacheKey: string
): Promise<CollaboratorPermission | null> {
  const inFlight = repositoryPermissionInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const promise = (async () => {
    const permission = await fetchRepositoryPermission(input);
    if (permission !== 'admin' && permission !== 'write') {
      setBounded(deniedPermissionCache, cacheKey, {
        value: permission,
        expiresAtMs:
          Date.now() +
          (permission === null
            ? REVIEW_MEMORY_UNAVAILABLE_PERMISSION_CACHE_TTL_MS
            : REVIEW_MEMORY_DENIED_PERMISSION_CACHE_TTL_MS),
      });
    }
    return permission;
  })();

  repositoryPermissionInFlight.set(cacheKey, promise);

  try {
    return await promise;
  } finally {
    repositoryPermissionInFlight.delete(cacheKey);
  }
}

function repositoryPermissionCacheKey(input: Parameters<FetchRepositoryPermission>[0]): string {
  return JSON.stringify([
    normalizeCacheKeyComponent(input.installationId),
    normalizeCacheKeyComponent(input.appType),
    normalizeCacheKeyComponent(input.owner),
    normalizeCacheKeyComponent(input.repo),
    normalizeCacheKeyComponent(input.username),
  ]);
}

function normalizeCacheKeyComponent(value: string): string {
  return value.trim().toLowerCase();
}

const defaultFetchParentComment: FetchParentReviewComment = async input => {
  const comment = await getGitHubReviewComment(
    input.installationId,
    input.owner,
    input.repo,
    input.commentId,
    input.appType
  );
  if (!comment) return null;
  return {
    id: comment.id,
    body: comment.body,
    userLogin: comment.userLogin,
    userType: comment.userType,
    userId: comment.userId,
  };
};

const defaultFetchRepositoryPermission: FetchRepositoryPermission = async input => {
  return getCollaboratorPermissionLevel(
    input.installationId,
    input.owner,
    input.repo,
    input.username,
    input.appType
  );
};
