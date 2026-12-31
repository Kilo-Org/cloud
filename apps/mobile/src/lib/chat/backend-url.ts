import { isLocalNetworkHost } from '@kilocode/app-shared/utils';

export type BackendUrlProblem = 'invalidUrl' | 'publicHttp' | 'httpApprovalRequired';

export class BackendUrlError extends Error {
  readonly problem: BackendUrlProblem;

  constructor(problem: BackendUrlProblem) {
    super(problem);
    this.problem = problem;
  }
}

export function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 32 || code === 127)) {
      return true;
    }
  }
  return false;
}

function parsedBackendUrl(input: string): URL {
  const trimmed = input.trim();
  if (hasControlCharacters(trimmed) || /\s/u.test(trimmed)) {
    throw new BackendUrlError('invalidUrl');
  }
  try {
    return new URL(trimmed);
  } catch {
    throw new BackendUrlError('invalidUrl');
  }
}

export function normalizeBackendUrl(input: string, allowLocalHttp: boolean): string {
  const url = parsedBackendUrl(input);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    input.includes('?') ||
    input.includes('#') ||
    !url.hostname ||
    !['https:', 'http:'].includes(url.protocol)
  ) {
    throw new BackendUrlError('invalidUrl');
  }
  if (url.protocol === 'http:') {
    if (!isLocalNetworkHost(url.hostname)) {
      throw new BackendUrlError('publicHttp');
    }
    if (!allowLocalHttp) {
      throw new BackendUrlError('httpApprovalRequired');
    }
  }
  return url.href.replace(/\/+$/, '');
}
