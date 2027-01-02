import 'server-only';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_MANAGE_ROLES,
} from '@kilocode/app-shared/organizations';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  buildBrowserSsoContext,
  handleStatefulPlatformOAuthConnect,
  invalidOrganizationIdResponse,
  OrganizationIdSchema,
  startStatefulOAuthConnect,
  type HandleStatefulOAuthConnectOptions,
} from '@/lib/integrations/oauth/common';
import type { ActiveAppShellSession } from '@/lib/app-shell/session';
import type { StandardOAuthPlatform } from '@/lib/integrations/oauth/paths';

type StatefulOAuthConnectRouteConfig = Omit<
  HandleStatefulOAuthConnectOptions,
  'platform' | 'buildOAuthUrl'
> & {
  loadBuildOAuthUrl: () => Promise<HandleStatefulOAuthConnectOptions['buildOAuthUrl']>;
};

const statefulOAuthConnectRouteConfigEntries = [
  [
    PLATFORM.DISCORD,
    {
      source: 'discord_oauth',
      loadBuildOAuthUrl: async () =>
        (await import('@/lib/integrations/discord-service')).getDiscordOAuthUrl,
      organizationRoles: ORGANIZATION_BILLING_ROLES,
    },
  ],
  [
    PLATFORM.DOLTHUB,
    {
      source: 'dolthub_oauth',
      loadBuildOAuthUrl: async () =>
        (await import('@/lib/integrations/dolthub-service')).getDoltHubOAuthUrl,
      organizationRoles: ORGANIZATION_MANAGE_ROLES,
    },
  ],
  [
    PLATFORM.LINEAR,
    {
      source: 'linear_oauth',
      loadBuildOAuthUrl: async () =>
        (await import('@/lib/integrations/linear-service')).getLinearOAuthUrl,
      organizationRoles: ORGANIZATION_MANAGE_ROLES,
      requireActiveOrganizationSubscription: true,
    },
  ],
  [
    PLATFORM.SLACK,
    {
      source: 'slack_oauth',
      loadBuildOAuthUrl: async () =>
        (await import('@/lib/integrations/slack-service')).getSlackOAuthUrl,
      organizationRoles: ORGANIZATION_MANAGE_ROLES,
    },
  ],
] as const satisfies readonly (readonly [StandardOAuthPlatform, StatefulOAuthConnectRouteConfig])[];

const statefulOAuthConnectRouteConfigs = new Map<string, StatefulOAuthConnectRouteConfig>(
  statefulOAuthConnectRouteConfigEntries
);

function isStatefulOAuthConnectPlatform(platform: string): platform is StandardOAuthPlatform {
  return statefulOAuthConnectRouteConfigs.has(platform);
}

function unsupportedOAuthRoute(platform: string, action: 'connect' | 'callback'): Response {
  return NextResponse.json(
    { error: `OAuth ${action} is not supported for platform '${platform}'` },
    { status: 404 }
  );
}

export async function handlePlatformOAuthConnect(
  request: NextRequest,
  platform: string,
  options?: { organizationId?: string }
): Promise<Response> {
  if (platform === PLATFORM.BITBUCKET) {
    return (
      await import('@/lib/integrations/oauth/platforms/bitbucket-connect')
    ).handleBitbucketOAuthConnect(request);
  }

  if (platform === PLATFORM.GITLAB) {
    return (
      await import('@/lib/integrations/oauth/platforms/gitlab-connect')
    ).handleGitLabOAuthConnect(request);
  }

  if (!isStatefulOAuthConnectPlatform(platform)) {
    return unsupportedOAuthRoute(platform, 'connect');
  }

  const config = statefulOAuthConnectRouteConfigs.get(platform);
  if (!config) {
    return unsupportedOAuthRoute(platform, 'connect');
  }

  const { loadBuildOAuthUrl, ...connectOptions } = config;
  const buildOAuthUrl = await loadBuildOAuthUrl();
  return handleStatefulPlatformOAuthConnect(request, {
    ...connectOptions,
    platform,
    buildOAuthUrl,
    ...(options?.organizationId !== undefined ? { organizationId: options.organizationId } : {}),
  });
}

/**
 * The organization-scoped connect entry point. Validates the route segment
 * before authentication and passes it directly to the shared connect flow so
 * query parameters cannot override the target organization.
 */
export async function handleOrganizationPlatformOAuthConnect(
  request: NextRequest,
  platform: string,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const { id } = await context.params;
  const parsedId = OrganizationIdSchema.safeParse(id);
  if (!parsedId.success) return invalidOrganizationIdResponse();
  return handlePlatformOAuthConnect(request, platform, { organizationId: parsedId.data });
}

/**
 * The app shell's connect entry point. The shell already resolved its own
 * session, so this supplies the user instead of reading a web session, and the
 * state it mints keeps the callback inside the shell.
 */
export async function handlePlatformOAuthConnectForAppShell(
  request: NextRequest,
  platform: string,
  { user, session, browserSso }: ActiveAppShellSession
): Promise<Response> {
  if (platform === PLATFORM.GITLAB) {
    return (
      await import('@/lib/integrations/oauth/platforms/gitlab-connect')
    ).startGitLabOAuthConnect(request, {
      user,
      shellSession: session,
      ssoContext: buildBrowserSsoContext(browserSso),
    });
  }

  if (!isStatefulOAuthConnectPlatform(platform)) {
    return unsupportedOAuthRoute(platform, 'connect');
  }

  const config = statefulOAuthConnectRouteConfigs.get(platform);
  if (!config) {
    return unsupportedOAuthRoute(platform, 'connect');
  }

  const { loadBuildOAuthUrl, ...connectOptions } = config;
  const buildOAuthUrl = await loadBuildOAuthUrl();
  return startStatefulOAuthConnect(request, {
    ...connectOptions,
    platform,
    buildOAuthUrl,
    user,
    shellSession: session,
    ssoContext: buildBrowserSsoContext(browserSso),
  });
}

/** The app shell's self-hosted GitLab start; the shell already resolved its user. */
export async function handlePlatformOAuthConnectPostForAppShell(
  request: NextRequest,
  platform: string,
  { user, session, browserSso }: ActiveAppShellSession
): Promise<Response> {
  if (platform === PLATFORM.GITLAB) {
    return (
      await import('@/lib/integrations/oauth/platforms/gitlab-connect')
    ).startGitLabOAuthConnectPost(request, {
      user,
      shellSession: session,
      ssoContext: buildBrowserSsoContext(browserSso),
    });
  }
  return unsupportedOAuthRoute(platform, 'connect');
}

export async function handlePlatformOAuthConnectPost(
  request: NextRequest,
  platform: string
): Promise<Response> {
  switch (platform) {
    case PLATFORM.GITLAB:
      return (
        await import('@/lib/integrations/oauth/platforms/gitlab-connect')
      ).handleGitLabOAuthConnectPost(request);
    default:
      return unsupportedOAuthRoute(platform, 'connect');
  }
}

export async function handlePlatformOAuthCallback(
  request: NextRequest,
  platform: string
): Promise<Response> {
  switch (platform) {
    case PLATFORM.BITBUCKET:
      return (
        await import('@/lib/integrations/oauth/platforms/bitbucket-callback')
      ).handleBitbucketOAuthCallback(request);
    case PLATFORM.DISCORD:
      return (
        await import('@/lib/integrations/oauth/platforms/discord-callback')
      ).handleDiscordOAuthCallback(request);
    case PLATFORM.DOLTHUB:
      return (
        await import('@/lib/integrations/oauth/platforms/dolthub-callback')
      ).handleDoltHubOAuthCallback(request);
    case PLATFORM.GITLAB:
      return (
        await import('@/lib/integrations/oauth/platforms/gitlab-callback')
      ).handleGitLabOAuthCallback(request);
    case PLATFORM.LINEAR:
      return (
        await import('@/lib/integrations/oauth/platforms/linear-callback')
      ).handleLinearOAuthCallback(request);
    case PLATFORM.SLACK:
      return (
        await import('@/lib/integrations/oauth/platforms/slack-callback')
      ).handleSlackOAuthCallback(request);
    default:
      return unsupportedOAuthRoute(platform, 'callback');
  }
}
