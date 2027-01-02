export const ALREADY_OWNS_DEMO = 'ALREADY_OWNS_DEMO';

const ALREADY_OWNS_DEMO_PREFIX = `${ALREADY_OWNS_DEMO}:`;

export type AlreadyOwnsDemoPayload = {
  organizationId: string;
  organizationName: string;
};

export function formatAlreadyOwnsDemoMessage(payload: AlreadyOwnsDemoPayload): string {
  return `${ALREADY_OWNS_DEMO_PREFIX}${payload.organizationId}:${payload.organizationName}`;
}

export function parseAlreadyOwnsDemoMessage(message: string): AlreadyOwnsDemoPayload | null {
  if (!message.startsWith(ALREADY_OWNS_DEMO_PREFIX)) {
    return null;
  }
  const rest = message.slice(ALREADY_OWNS_DEMO_PREFIX.length);
  const firstColon = rest.indexOf(':');
  if (firstColon === -1) {
    return null;
  }
  return {
    organizationId: rest.slice(0, firstColon),
    organizationName: rest.slice(firstColon + 1),
  };
}
