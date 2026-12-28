import { getQueryErrorCode, NON_RETRYABLE_QUERY_ERROR_CODES } from '@/lib/trpc/query-error';

export type SecurityAgentQueryOperation = 'permission' | 'config';

export type SecurityAgentQueryErrorPresentation = {
  kind:
    | 'unauthorized'
    | 'forbidden'
    | 'not_found'
    | 'bad_request'
    | 'method_not_supported'
    | 'payload_too_large'
    | 'unavailable';
  title: string;
  description: string;
  guidance: string;
  retryable: boolean;
};

function getStructuredErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;

  const directCode = Reflect.get(error, 'code');
  if (typeof directCode === 'string') return directCode;

  return getQueryErrorCode(error);
}

function getErrorHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;

  const meta = Reflect.get(error, 'meta');
  if (typeof meta === 'object' && meta !== null) {
    const response = Reflect.get(meta, 'response');
    if (typeof response === 'object' && response !== null) {
      const status = Reflect.get(response, 'status');
      if (typeof status === 'number' && Number.isFinite(status)) return status;
    }
  }

  const data = Reflect.get(error, 'data');
  if (typeof data === 'object' && data !== null) {
    const status = Reflect.get(data, 'httpStatus');
    if (typeof status === 'number' && Number.isFinite(status)) return status;
  }

  const shape = Reflect.get(error, 'shape');
  if (typeof shape === 'object' && shape !== null) {
    const shapeData = Reflect.get(shape, 'data');
    if (typeof shapeData === 'object' && shapeData !== null) {
      const status = Reflect.get(shapeData, 'httpStatus');
      if (typeof status === 'number' && Number.isFinite(status)) return status;
    }
  }

  return undefined;
}

function codeForHttpStatus(status: number | undefined): string | undefined {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 405:
      return 'METHOD_NOT_SUPPORTED';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    default:
      return undefined;
  }
}

function isAuthRequiredError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;

  const data = Reflect.get(error, 'data');
  if (typeof data === 'object' && data !== null && Reflect.get(data, 'authRequired') === true) {
    return true;
  }

  const shape = Reflect.get(error, 'shape');
  if (typeof shape === 'object' && shape !== null) {
    const shapeData = Reflect.get(shape, 'data');
    if (
      typeof shapeData === 'object' &&
      shapeData !== null &&
      Reflect.get(shapeData, 'authRequired') === true
    ) {
      return true;
    }
  }

  return false;
}

export function getSecurityAgentQueryErrorCode(error: unknown): string | undefined {
  return getStructuredErrorCode(error) ?? codeForHttpStatus(getErrorHttpStatus(error));
}

export function isNonRetryableSecurityAgentQueryError(error: unknown): boolean {
  const code = getSecurityAgentQueryErrorCode(error);
  return code !== undefined && NON_RETRYABLE_QUERY_ERROR_CODES.has(code);
}

export function shouldRetrySecurityAgentQuery(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && !isNonRetryableSecurityAgentQueryError(error);
}

export function getSecurityAgentQueryErrorPresentation(
  error: unknown,
  operation: SecurityAgentQueryOperation,
  isOrg = false
): SecurityAgentQueryErrorPresentation {
  const code = getSecurityAgentQueryErrorCode(error);
  const isHttpAuthFailure = getStructuredErrorCode(error) === undefined && code === 'UNAUTHORIZED';

  if (isAuthRequiredError(error) || isHttpAuthFailure) {
    return {
      kind: 'unauthorized',
      title: 'Sign in to view Security Agent',
      description: 'Your session does not currently grant access to this Security Agent workspace.',
      guidance: 'Sign in again with an authorized account, then reopen this page.',
      retryable: false,
    };
  }

  if (code === 'UNAUTHORIZED') {
    if (isOrg) {
      return {
        kind: 'unauthorized',
        title: 'You do not have access to Security Agent',
        description:
          'Your organization membership does not grant access to Security Agent settings or GitHub connection status.',
        guidance:
          'Ask an organization owner or admin to add you to the organization or grant access, then reopen this page.',
        retryable: false,
      };
    }

    return {
      kind: 'unauthorized',
      title: 'You do not have access to Security Agent',
      description: 'This account cannot view Security Agent settings or GitHub connection status.',
      guidance:
        'Switch to an account with access to this workspace, or contact support if you believe this is a mistake.',
      retryable: false,
    };
  }

  if (code === 'FORBIDDEN') {
    if (isOrg) {
      return {
        kind: 'forbidden',
        title: 'You do not have access to Security Agent',
        description:
          'Your organization role, SSO session, or credential does not grant access to Security Agent settings or GitHub connection status.',
        guidance:
          'Sign in again with an SSO account for this organization, or ask an organization owner or admin to grant access, then reopen this page.',
        retryable: false,
      };
    }

    return {
      kind: 'forbidden',
      title: 'You do not have access to Security Agent',
      description:
        'This account cannot view Security Agent settings or GitHub connection status in your personal workspace.',
      guidance:
        'Switch to an account with access to this workspace, or contact support if you believe this is a mistake.',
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

  if (code === 'METHOD_NOT_SUPPORTED') {
    return {
      kind: 'method_not_supported',
      title: 'Security Agent request is not supported',
      description: 'This Security Agent action is not available in the current environment.',
      guidance: 'Reopen Security Agent from the navigation or contact support if this continues.',
      retryable: false,
    };
  }

  if (code === 'PAYLOAD_TOO_LARGE') {
    return {
      kind: 'payload_too_large',
      title: 'Security Agent response could not be loaded',
      description: 'The Security Agent response was too large to display on this page.',
      guidance:
        'Reload the page or narrow the workspace scope, then contact support if this continues.',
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
