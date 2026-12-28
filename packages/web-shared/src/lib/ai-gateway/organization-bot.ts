/**
 * The `botId` the Gateway sets on an organization bot key's account. The key proves the
 * organization, never a person, so every personal path (a member's ChatGPT plan, payment history,
 * custom routers, allowance and block state) must skip a caller marked with it.
 */
export const ORGANIZATION_BOT_ID = 'organization-bot-key';

export function isOrganizationBot(botId: string | undefined): boolean {
  return botId === ORGANIZATION_BOT_ID;
}

/**
 * The usage row a bot key's organization publishes under: a stable, non-human id, so the
 * member-allowance upsert finds no direct membership and an organization bot never spends a
 * member's daily allowance. The organization charge rides on `organization_id` as usual.
 */
export function organizationBotUsageUserId(organizationId: string): string {
  return `org-bot-key:${organizationId}`;
}

/** Gateway personal-accounting principal: organization bot usage id, else user id. */
export function resolveGatewayPrincipalUserId(params: {
  userId: string;
  organizationId: string | null | undefined;
  botId?: string;
}): string {
  return isOrganizationBot(params.botId) && params.organizationId
    ? organizationBotUsageUserId(params.organizationId)
    : params.userId;
}
