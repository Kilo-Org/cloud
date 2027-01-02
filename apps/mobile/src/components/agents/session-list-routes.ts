export const NEW_SESSION_ROUTE_NAME = 'agent-chat/new';
export const NEW_SESSION_PATH = `/(app)/${NEW_SESSION_ROUTE_NAME}`;

export type NewAgentSessionPathOptions = {
  preselectRunOn?: string;
};

/**
 * A new-session path that is also a valid typed expo-router `Href`, so callers
 * can pass it to `router.push` without casting while still treating it as a
 * plain string when appending query params.
 */
export type NewAgentSessionPath = typeof NEW_SESSION_PATH | `${typeof NEW_SESSION_PATH}?${string}`;

export function getNewAgentSessionPath(
  organizationId: string | null,
  options?: NewAgentSessionPathOptions
): NewAgentSessionPath {
  const params: string[] = [];
  if (organizationId) {
    params.push(`organizationId=${encodeURIComponent(organizationId)}`);
  }
  if (options?.preselectRunOn) {
    params.push(`preselectRunOn=${encodeURIComponent(options.preselectRunOn)}`);
  }
  return params.length > 0 ? `${NEW_SESSION_PATH}?${params.join('&')}` : NEW_SESSION_PATH;
}
