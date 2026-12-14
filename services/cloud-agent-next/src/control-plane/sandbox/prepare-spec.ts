import {
  sandboxPrepareSpecSchema,
  type SandboxPrepareCredentials,
  type SandboxPrepareSpec,
} from '../../shared/control-plane-protocol.js';

/**
 * The Git side of a workspace preparation spec: its repository URLs, the check that they carry no
 * credential, whether a set of credentials covers every host it clones from, and reading back the
 * spec a workspace persisted (which never holds a token).
 */

export function safeGitHost(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

export function workspaceGitUrls(spec: Pick<SandboxPrepareSpec, 'git' | 'roots'>): string[] {
  return [
    ...(spec.git === undefined ? [] : [spec.git.url]),
    ...(spec.roots ?? []).map(root => root.git.url),
  ];
}

export function validateWorkspaceGitUrls(spec: Pick<SandboxPrepareSpec, 'git' | 'roots'>): void {
  if (spec.git?.token !== undefined)
    throw new Error('The preparation spec must not carry a Git token');
  for (const url of workspaceGitUrls(spec)) {
    const parsed = URL.parse(url);
    if (
      parsed === null ||
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error('The workspace Git URL must be a credential-free HTTP URL');
  }
}

export function safeGitRepositoryUrl(persisted: string | null | undefined): string | undefined {
  return persisted == null ? undefined : parsePersistedPrepareSpec(persisted)?.git?.url;
}

export function workspaceCloneCredentialsAvailable(
  spec: SandboxPrepareSpec,
  credentials: SandboxPrepareCredentials | undefined
): boolean {
  if (spec.git === undefined && spec.roots === undefined) return true;
  if (credentials === undefined || (credentials.expiresAt ?? Infinity) <= Date.now()) return false;
  const hosts = new Set(credentials.gitCredentials?.map(git => safeGitHost(git.url)));
  if (credentials.git?.token && spec.git !== undefined) hosts.add(safeGitHost(spec.git.url));
  return workspaceGitUrls(spec).every(url => hosts.has(safeGitHost(url)));
}

export function parsePersistedPrepareSpec(value: string): SandboxPrepareSpec | null {
  try {
    const parsed = sandboxPrepareSpecSchema.safeParse(JSON.parse(value));
    if (!parsed.success || parsed.data.retainedAllocationId !== undefined) return null;
    validateWorkspaceGitUrls(parsed.data);
    return parsed.data;
  } catch {
    return null;
  }
}
