import 'server-only';
import { createHash } from 'node:crypto';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';
import { OAUTH_STATE_TTL_SECONDS } from '@/lib/integrations/oauth-state';
import { z } from 'zod';

export type VerifiedGitHubBotLinkState = {
  userId: string;
  installationId: string;
  callbackPath: string;
  githubAppType?: 'standard' | 'lite';
  platformIntegrationId?: string;
};

function parseGitHubBotLinkState(
  payload: Record<string, unknown>
): VerifiedGitHubBotLinkState | null {
  if (typeof payload.userId !== 'string') return null;
  if (typeof payload.installationId !== 'string' || payload.installationId.length === 0) {
    return null;
  }
  if (typeof payload.callbackPath !== 'string' || !payload.callbackPath.startsWith('/')) {
    return null;
  }
  if (
    payload.githubAppType !== undefined &&
    payload.githubAppType !== 'standard' &&
    payload.githubAppType !== 'lite'
  ) {
    return null;
  }
  if (
    payload.platformIntegrationId !== undefined &&
    !z.uuid().safeParse(payload.platformIntegrationId).success
  ) {
    return null;
  }
  return {
    userId: payload.userId,
    installationId: payload.installationId,
    callbackPath: payload.callbackPath,
    githubAppType: payload.githubAppType,
    platformIntegrationId: payload.platformIntegrationId as string | undefined,
  };
}

export async function createGitHubBotLinkState(
  userId: string,
  installationId: string,
  callbackPath = '/github/link',
  githubAppType?: 'standard' | 'lite',
  platformIntegrationId?: string
): Promise<string> {
  return await createSignedToken({
    userId,
    installationId,
    callbackPath,
    githubAppType,
    platformIntegrationId,
  });
}

export async function verifyGitHubBotLinkState(
  state: string | null
): Promise<VerifiedGitHubBotLinkState | null> {
  return await verifySignedToken(state, {
    ttlSeconds: OAUTH_STATE_TTL_SECONDS,
    parse: parseGitHubBotLinkState,
  });
}

const gitHubBotConsentSchema = z.strictObject({
  organizationId: z.uuid().nullable(),
});

function parseGitHubBotConsent(raw: unknown): z.infer<typeof gitHubBotConsentSchema> | null {
  if (typeof raw !== 'string') return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  return gitHubBotConsentSchema.safeParse(decoded).data ?? null;
}

export async function rememberGitHubBotConsent(
  state: string,
  organizationId: string | null
): Promise<void> {
  const redis = await getRedisClient();
  await redis.set(
    `github-bot-consent:${createHash('sha256').update(state).digest('hex')}`,
    JSON.stringify({ organizationId }),
    { ex: OAUTH_STATE_TTL_SECONDS }
  );
}

export async function consumeGitHubBotConsent(
  state: string,
  organizationId: string | null
): Promise<boolean> {
  const redis = await getRedisClient();
  const raw = await redis.getdel<string>(
    `github-bot-consent:${createHash('sha256').update(state).digest('hex')}`
  );
  const consent = parseGitHubBotConsent(raw);
  return consent !== null && consent.organizationId === organizationId;
}
