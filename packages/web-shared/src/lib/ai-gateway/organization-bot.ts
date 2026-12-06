/**
 * The `botId` the Gateway sets on an organization bot key's account. The key proves the
 * organization, never a person, so every personal path (a member's ChatGPT plan, payment history,
 * custom routers, allowance and block state) must skip a caller marked with it.
 */
export const ORGANIZATION_BOT_ID = 'organization-bot-key';

export function isOrganizationBot(botId: string | undefined): boolean {
  return botId === ORGANIZATION_BOT_ID;
}
