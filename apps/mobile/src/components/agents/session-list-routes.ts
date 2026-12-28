export const NEW_SESSION_ROUTE_NAME = 'agent-chat/new';
export const NEW_SESSION_PATH = `/(app)/${NEW_SESSION_ROUTE_NAME}`;

export type NewAgentSessionPathOptions = {
  preselectRunOn?: string;
};

export function getNewAgentSessionPath(
  organizationId: string | null,
  options?: NewAgentSessionPathOptions
): string {
  const params: string[] = [];
  if (organizationId) {
    params.push(`organizationId=${organizationId}`);
  }
  if (options?.preselectRunOn) {
    params.push(`preselectRunOn=${options.preselectRunOn}`);
  }
  return params.length > 0 ? `${NEW_SESSION_PATH}?${params.join('&')}` : NEW_SESSION_PATH;
}
