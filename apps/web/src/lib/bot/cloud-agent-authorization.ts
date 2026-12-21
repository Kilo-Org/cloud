import 'server-only';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import type { BotPlatform } from '@/lib/bot-grants';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import { exchangeUtsWorkGrant } from './uts-work-grant-exchange';

const audience = 'cloud-agent-next';
const sessions = {
  slack: {
    launch: 'cloud-agent-next:slack.session.launch',
    continue: 'cloud-agent-next:slack.session.continue',
  },
  github: {
    launch: 'cloud-agent-next:github-bot.session.launch',
    continue: 'cloud-agent-next:github-bot.session.continue',
  },
  discord: {
    launch: 'cloud-agent-next:discord.session.launch',
    continue: 'cloud-agent-next:discord.session.continue',
  },
} as const satisfies Record<BotPlatform, { launch: string; continue: string }>;

export class BotCloudAgentReconnectRequired extends Error {
  constructor() {
    super('Reconnect your Kilo account for this installation, then mention Kilo again.');
  }
}

function unavailable(): Error {
  return new Error('Bot Cloud Agent authorization is unavailable. Please try again.');
}

/**
 * Mint the single-use Cloud Agent bearer for one bot launch or continuation.
 * A launch token is minted once and presented unchanged to both prepare and
 * initiate: the receiver derives the workspace from its signed token ID, so
 * reminting between the two calls would start a different session.
 * Returns null for a platform without a Cloud Agent bot grant (Linear), which
 * keeps the workflow-token sender.
 */
type BotCloudAgentTokenInput = {
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
  operation: 'launch' | 'continue';
};

/** A platform with a Cloud Agent bot grant always mints one. */
export async function botCloudAgentToken(
  input: BotCloudAgentTokenInput & { platform: 'slack' | 'github' | 'discord' }
): Promise<string>;
/** Any other platform keeps the workflow-token sender, so the mint returns null. */
export async function botCloudAgentToken(
  input: BotCloudAgentTokenInput & { platform: string }
): Promise<string | null>;
export async function botCloudAgentToken(input: {
  platform: string;
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
  operation: 'launch' | 'continue';
}): Promise<string | null> {
  const { platform, integrationId, providerAccountId, subject, organizationId, operation } = input;
  if (platform !== 'slack' && platform !== 'github' && platform !== 'discord') return null;
  const config = sessions[platform];
  if ((process.env.KILO_STS_WORKLOAD ?? 'web') !== 'web') {
    throw unavailable();
  }
  const environment = utsDeploymentEnvironment();
  if (environment === null) throw unavailable();
  const resource = resourceOriginOf(environment, audience) ?? '';
  if (!resource) throw unavailable();
  if (!providerAccountId) throw new BotCloudAgentReconnectRequired();
  const scope = config[operation];
  const target = `installation:${integrationId}`;
  const signal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  const { accessToken } = await exchangeUtsWorkGrant({
    binding: { platform, integrationId, providerAccountId, subject, organizationId },
    environment,
    resource,
    scope,
    target,
    audience,
    clientId: 'kilo-web',
    subject,
    organizationId,
    signal,
    reconnectRequired: BotCloudAgentReconnectRequired,
    unavailable,
  });
  return accessToken;
}
