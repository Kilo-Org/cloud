import { isGitHubTaskDestination, prepareGitHubTaskRequest } from '../github-task-outbound.js';
import { getSafeRequestLogFields, logDiagnostic } from './diagnostics.js';

/**
 * Forwards a request that carries no managed capability. GitHub task destinations
 * accept only an anonymous read, so a guest credential never reaches them.
 */
export async function forwardUnmanagedScmRequest(
  request: Request,
  githubAuthorization: 'task' | undefined
): Promise<Response> {
  if (githubAuthorization !== 'task' || !isGitHubTaskDestination(new URL(request.url)))
    return fetch(request);
  const hasGuestAuthorization =
    request.headers.has('Authorization') || request.headers.has('PRIVATE-TOKEN');
  if (!hasGuestAuthorization && ['GET', 'HEAD'].includes(request.method)) {
    const prepared = await prepareGitHubTaskRequest(request);
    if (prepared.ok) return fetch(new Request(prepared.request, { redirect: 'manual' }));
    logDiagnostic(
      'warn',
      {
        ...getSafeRequestLogFields(request),
        failureStage: 'task-request',
        reason: prepared.reason,
      },
      'Unmanaged GitHub request is outside the task policy'
    );
  }
  return new Response('Use the managed GitHub task credential', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="GitHub task"' },
  });
}
