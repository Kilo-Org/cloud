import {
  SENSITIVE_PATHS,
  isSharedSessionPath,
} from '@kilocode/web-shared/lib/sanitize-analytics-url';

const CLOUD_AGENT_ORG_PATH = /^\/organizations\/[^/]+\/cloud(?:\/|$)/;

const RESTRICTED_PATH_PREFIXES = [
  '/admin',
  '/app-shell',
  '/users/accept-invite',
  '/device-auth',
  '/passkey-approval',
  '/kfactory-workflow-approval',
] as const;
const MAX_PERCENT_DECODING_LAYERS = 4;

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

function decodePercentGroup(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded.replace(/%[0-9a-fA-F]{2}/g, escape =>
      String.fromCharCode(parseInt(escape.slice(1), 16))
    );
  }
}

function decodePercentLayers(pathname: string): string {
  let decoded = pathname;
  for (let layer = 0; layer < MAX_PERCENT_DECODING_LAYERS; layer++) {
    const next = decoded.replace(/(?:%[0-9a-fA-F]{2})+/g, decodePercentGroup);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function normalizeRestrictedPathname(pathname: string): string {
  const decoded = decodePercentLayers(pathname).toLowerCase();
  const segments: string[] = [];
  for (const segment of decoded.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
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

export function shouldDisablePostHog(pathname: string): boolean {
  if (!pathname) return false;
  const normalized = normalizeRestrictedPathname(pathname);
  if (SENSITIVE_PATHS.has(normalized) || isSharedSessionPath(normalized)) return true;
  return RESTRICTED_PATH_PREFIXES.some(
    prefix => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

export function shouldDisableSessionRecording(pathname: string): boolean {
  return shouldDisablePostHog(pathname) || isCloudAgentPath(pathname);
}
