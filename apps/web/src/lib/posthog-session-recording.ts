import {
  SENSITIVE_PATHS,
  isSharedSessionPath,
} from '@kilocode/web-shared/lib/sanitize-analytics-url';

const CLOUD_AGENT_ORG_PATH = /^\/organizations\/[^/]+\/cloud(?:\/|$)/;

function stripTrailingSlash(pathname: string): string {
  return pathname.replace(/\/+$/, '') || '/';
}

function decodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function matchesCloudAgentPath(pathname: string): boolean {
  return (
    pathname === '/cloud' || pathname.startsWith('/cloud/') || CLOUD_AGENT_ORG_PATH.test(pathname)
  );
}

function isCloudAgentPath(pathname: string): boolean {
  const raw = stripTrailingSlash(pathname);
  if (matchesCloudAgentPath(raw)) return true;
  const decoded = stripTrailingSlash(decodePathname(pathname));
  return decoded !== raw && matchesCloudAgentPath(decoded);
}

export function shouldDisableSessionRecording(pathname: string): boolean {
  return (
    SENSITIVE_PATHS.has(pathname) ||
    isSharedSessionPath(pathname) ||
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    isCloudAgentPath(pathname)
  );
}
