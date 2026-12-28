import 'server-only';
import {
  BOT_SESSION_APPLICATIONS,
  BOT_WORK_GRANT_AUDIENCE,
  botSessionScope,
  type BotSessionApplication,
} from '@kilocode/uts-contracts';
import type { BotPlatform } from '@/lib/bot-grants';
import { exchangeBotWorkGrant } from './work-grant-authorization';

const audience = BOT_WORK_GRANT_AUDIENCE;
const sessions = Object.fromEntries(
  (Object.keys(BOT_SESSION_APPLICATIONS) as BotSessionApplication[]).map(application => [
    BOT_SESSION_APPLICATIONS[application].platform,
    {
      launch: botSessionScope(application, 'session.launch'),
      continue: botSessionScope(application, 'session.continue'),
    },
  ])
) as Record<BotPlatform, { launch: string; continue: string }>;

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
  if (!Object.hasOwn(sessions, platform)) return null;
  const botPlatform = platform as BotPlatform;
  const config = sessions[botPlatform];
  const { value } = await exchangeBotWorkGrant({
    platform: botPlatform,
    integrationId,
    providerAccountId,
    subject,
    organizationId,
    audience,
    scope: config[operation],
    reconnectError: BotCloudAgentReconnectRequired,
    unavailableError: unavailable,
  });
  return value;
}
