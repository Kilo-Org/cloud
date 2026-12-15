import { STANDARD_GIT_DOMAINS } from './standard-git-domains.js';

const SNAPSHOT_PATH = /^\/s\/([A-Za-z0-9._~-]{1,512})\/repo\.git$/;
const DNS_HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type ReplaySnapshotSource = {
  url: string;
  host: string;
  capability: string;
};

function validatedHttpsHost(value: string): { url: URL; host: string } | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!DNS_HOST.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  if ((STANDARD_GIT_DOMAINS as readonly string[]).includes(host)) return null;
  return { url, host };
}

/**
 * Validate the configured snapshot worker origin. Only an HTTPS origin with
 * no path, query or credentials is valid; the replay allowlist and admission
 * accept snapshot URLs only from this exact origin.
 */
export function parseReplaySnapshotOrigin(value: string | undefined): string | null {
  if (value === undefined || value.length === 0) return null;
  const parsed = validatedHttpsHost(value);
  if (
    parsed === null ||
    parsed.url.pathname !== '/' ||
    parsed.url.search !== '' ||
    parsed.url.hash !== ''
  ) {
    return null;
  }
  return parsed.url.origin;
}

/**
 * Validate the sealed snapshot transport URL used by the internal replay
 * origin. Only an HTTPS capability URL from the configured eval snapshot
 * origin is a snapshot source; its host is the one host the replay allowlist
 * may add beside the facade and session sync.
 */
export function parseReplaySnapshotUrl(
  value: string | undefined,
  snapshotOrigin: string | undefined
): ReplaySnapshotSource | null {
  const expectedOrigin = parseReplaySnapshotOrigin(snapshotOrigin);
  if (expectedOrigin === null || value === undefined || value.length === 0) return null;
  const parsed = validatedHttpsHost(value);
  if (parsed === null || parsed.url.origin !== expectedOrigin) return null;
  if (parsed.url.search !== '' || parsed.url.hash !== '') return null;
  const match = SNAPSHOT_PATH.exec(parsed.url.pathname);
  if (!match?.[1] || match[1] === '.' || match[1] === '..') return null;
  return {
    url: parsed.url.toString(),
    host: parsed.host,
    capability: match[1],
  };
}

/** The capability path segment of a snapshot URL, if it has one. */
export function replaySnapshotCapabilityFromUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const match = /(?:^|\/)s\/([A-Za-z0-9._~-]{1,512})\/repo\.git$/.exec(url.pathname);
    if (!match?.[1] || match[1] === '.' || match[1] === '..') return null;
    return match[1];
  } catch {
    return null;
  }
}
