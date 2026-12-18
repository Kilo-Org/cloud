export const NON_RETRYABLE_SECURITY_AGENT_QUERY_ERROR_CODES = [
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'BAD_REQUEST',
] as const;

export type SecurityAgentQueryOperation = 'permission' | 'config';

export type SecurityAgentQueryErrorPresentation = {
  kind: 'unauthorized' | 'forbidden' | 'not_found' | 'bad_request' | 'unavailable';
  title: string;
  description: string;
  guidance: string;
  retryable: boolean;
};

export function getSecurityAgentQueryErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;

  const directCode = Reflect.get(error, 'code');
  if (typeof directCode === 'string') return directCode;

  const data = Reflect.get(error, 'data');
  if (typeof data === 'object' && data !== null) {
    const dataCode = Reflect.get(data, 'code');
    if (typeof dataCode === 'string') return dataCode;
  }

  const shape = Reflect.get(error, 'shape');
  if (typeof shape === 'object' && shape !== null) {
    const shapeData = Reflect.get(shape, 'data');
    if (typeof shapeData === 'object' && shapeData !== null) {
      const shapeCode = Reflect.get(shapeData, 'code');
      if (typeof shapeCode === 'string') return shapeCode;
    }
  }

  return undefined;
}

export function isNonRetryableSecurityAgentQueryError(error: unknown): boolean {
  const code = getSecurityAgentQueryErrorCode(error);
  return (
    code !== undefined &&
    (NON_RETRYABLE_SECURITY_AGENT_QUERY_ERROR_CODES as readonly string[]).includes(code)
  );
}

export function shouldRetrySecurityAgentQuery(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && !isNonRetryableSecurityAgentQueryError(error);
}

export function getSecurityAgentQueryErrorPresentation(
  error: unknown,
  operation: SecurityAgentQueryOperation
): SecurityAgentQueryErrorPresentation {
  const code = getSecurityAgentQueryErrorCode(error);

  if (code === 'UNAUTHORIZED') {
    return {
      kind: 'unauthorized',
      title: 'Sign in to view Security Agent',
      description: 'Your session does not currently grant access to this Security Agent workspace.',
      guidance: 'Sign in again with an authorized account, then reopen this page.',
      retryable: false,
    };
  }

  if (code === 'FORBIDDEN') {
    return {
      kind: 'forbidden',
      title: 'You do not have access to Security Agent',
      description:
        'Your workspace role cannot view Security Agent settings or GitHub connection status.',
      guidance: 'Ask an organization owner or admin to grant access, then reopen this page.',
      retryable: false,
    };
  }

  if (code === 'NOT_FOUND') {
    return {
      kind: 'not_found',
      title: 'Security Agent workspace not found',
      description: 'The organization or workspace for this page is no longer available.',
      guidance:
        'Return to your dashboard and reopen Security Agent from a workspace you can access.',
      retryable: false,
    };
  }

  if (code === 'BAD_REQUEST') {
    return {
      kind: 'bad_request',
      title: 'Security Agent request could not be completed',
      description: 'The page requested invalid workspace context for Security Agent.',
      guidance:
        'Reopen Security Agent from the navigation. If the problem continues, contact support.',
      retryable: false,
    };
  }

  return {
    kind: 'unavailable',
    title:
      operation === 'permission'
        ? 'GitHub connection status could not load'
        : 'Security Agent settings could not load',
    description:
      operation === 'permission'
        ? 'Security Agent could not reach the server to check whether GitHub is connected.'
        : 'Security Agent could not reach the server to load workspace settings.',
    guidance: 'Check your connection and try again.',
    retryable: true,
  };
}
