import type { PlatformIntegration, User } from '@kilocode/db/schema';
import type { Thread } from 'chat';
import {
  canKiloUserAccessPlatformIntegration,
  isBotUserAccountAvailable,
  startBotAccessOrganizationRoleLookup,
} from '@/lib/bot/platform-helpers';
import { authorizeGitLabProject } from '@/lib/bot/gitlab-project-permission';
import { gitLabInstanceUrlFromIntegration } from '@/lib/cloud-agent/gitlab-integration-helpers';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import { getIntegrationForOrganization } from '@/lib/integrations/db/platform-integrations';

export type AuthorizedCallbackUser = User;

export type OriginalPlatformMessage = Awaited<
  ReturnType<NonNullable<Thread['adapter']['fetchMessage']>>
>;

export type OriginalPlatformMessageLookup = Promise<OriginalPlatformMessage | null>;

type FetchableThread = Pick<Thread, 'id' | 'adapter'>;

type AuthContextPlatform = {
  withAuthContext<T>(params: {
    platformIntegration: PlatformIntegration;
    fn: () => Promise<T>;
  }): Promise<T>;
};

/**
 * Fetch the platform message that originally triggered the bot request.
 * A failed fetch is logged and treated as a missing message so the caller can
 * fall back to the synthetic callback author.
 */
export async function fetchOriginalPlatformMessage(params: {
  thread: FetchableThread;
  platformIntegration: Pick<PlatformIntegration, 'platform'>;
  messageId: string;
}): Promise<OriginalPlatformMessage | null> {
  try {
    return (
      (await (params.thread.adapter.fetchMessage?.(params.thread.id, params.messageId) ?? null)) ??
      null
    );
  } catch {
    console.warn('[BotSessionCallback] Failed to fetch original platform message:', {
      platform: params.platformIntegration.platform,
      threadId: params.thread.id,
      messageId: params.messageId,
    });
    return null;
  }
}

/**
 * Start the original platform message lookup ahead of continuation setup. The
 * lookup runs in the platform auth context and keeps its rejection observable
 * to the continuation path; the attached catch only prevents an unhandled
 * rejection when an early exit never consumes the result.
 */
export function startOriginalPlatformMessageLookup(params: {
  platform: AuthContextPlatform;
  platformIntegration: PlatformIntegration;
  thread: FetchableThread;
  messageId: string;
}): OriginalPlatformMessageLookup {
  const lookup = params.platform.withAuthContext({
    platformIntegration: params.platformIntegration,
    fn: () =>
      fetchOriginalPlatformMessage({
        thread: params.thread,
        platformIntegration: params.platformIntegration,
        messageId: params.messageId,
      }),
  });
  lookup.catch(() => undefined);
  return lookup;
}

export type CallbackAuthorizationResult = {
  user: AuthorizedCallbackUser;
  originalMessageLookup: OriginalPlatformMessageLookup | undefined;
};

async function hasGitLabProjectAccess(params: {
  organizationId: string;
  gitlabProjects: readonly (string | null | undefined)[];
  requesterUserId: string;
}): Promise<boolean> {
  const seen = new Set<string>();
  const projects: string[] = [];
  for (const raw of params.gitlabProjects) {
    const project = raw?.trim();
    if (!project) continue;
    const key = project.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    projects.push(project);
  }
  if (projects.length === 0) {
    return true;
  }

  const gitlabIntegration = await getIntegrationForOrganization(
    params.organizationId,
    PLATFORM.GITLAB
  );
  if (!gitlabIntegration || !isPlatformIntegrationHealthy(gitlabIntegration)) {
    return false;
  }

  const projectInstanceUrl = gitLabInstanceUrlFromIntegration(gitlabIntegration);
  const results = await Promise.allSettled(
    projects.map(project =>
      authorizeGitLabProject({
        project,
        projectInstanceUrl,
        organizationOwned: true,
        requesterUserId: params.requesterUserId,
      })
    )
  );

  let firstRejection: unknown;
  let hasRejection = false;
  for (const result of results) {
    if (result.status === 'fulfilled') {
      if (!result.value.allowed) {
        return false;
      }
    } else if (!hasRejection) {
      hasRejection = true;
      firstRejection = result.reason;
    }
  }
  if (hasRejection) {
    throw firstRejection;
  }
  return true;
}

/**
 * Authorize the callback requester while overlapping independent lookups:
 * the organization-role lookup and an optional background lookup (the original
 * platform message fetch) start before awaiting the user snapshot.
 */
export async function resolveAuthorizedCallbackUser(params: {
  requestRow: { created_by: string };
  platformIntegration: PlatformIntegration;
  findUser: () => Promise<AuthorizedCallbackUser | null | undefined>;
  startBackgroundLookup?: () => OriginalPlatformMessageLookup;
  gitlabProjects?: readonly (string | null | undefined)[];
}): Promise<CallbackAuthorizationResult | null> {
  const organizationRoleLookup = startBotAccessOrganizationRoleLookup(
    params.platformIntegration,
    params.requestRow.created_by
  );
  // Early returns for a missing or unavailable user discard this lookup; keep
  // its rejection from becoming unhandled.
  organizationRoleLookup?.catch(() => undefined);
  const originalMessageLookup = params.startBackgroundLookup?.();
  originalMessageLookup?.catch(() => undefined);

  const user = await params.findUser();
  if (!user) {
    return null;
  }
  if (!isBotUserAccountAvailable(user)) {
    return null;
  }
  if (
    !(organizationRoleLookup
      ? await canKiloUserAccessPlatformIntegration(
          params.platformIntegration,
          user.id,
          user,
          organizationRoleLookup
        )
      : await canKiloUserAccessPlatformIntegration(params.platformIntegration, user.id, user))
  ) {
    return null;
  }
  if (params.platformIntegration.owned_by_organization_id && params.gitlabProjects?.length) {
    const allowed = await hasGitLabProjectAccess({
      organizationId: params.platformIntegration.owned_by_organization_id,
      gitlabProjects: params.gitlabProjects,
      requesterUserId: user.id,
    });
    if (!allowed) {
      return null;
    }
  }
  return { user, originalMessageLookup };
}
