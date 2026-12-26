export const NEW_SESSION_ROUTE_NAME = 'agent-chat/new';
export const NEW_SESSION_PATH = `/(app)/${NEW_SESSION_ROUTE_NAME}`;

export function getNewAgentSessionPath(organizationId: string | null): string {
  return organizationId ? `${NEW_SESSION_PATH}?organizationId=${organizationId}` : NEW_SESSION_PATH;
}
