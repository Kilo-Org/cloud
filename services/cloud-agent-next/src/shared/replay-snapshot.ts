import { STANDARD_GIT_DOMAINS } from './standard-git-domains.js';

const SNAPSHOT_PATH = /^\/s\/([A-Za-z0-9._~-]{1,512})\/repo\.git$/;
const DNS_HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type ReplaySnapshotSource = {
  url: string;
  host: string;
  capability: string;
};

/**
 * Validate the sealed snapshot transport URL used by the internal replay
 * origin. Only an HTTPS capability URL is a snapshot source; its host is the
 * one host the replay allowlist may add beside the facade and session sync.
 */
export function parseReplaySnapshotUrl(value: string | undefined): ReplaySnapshotSource | null {
  if (value === undefined || value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return null;
  }
  const match = SNAPSHOT_PATH.exec(url.pathname);
  if (!match?.[1] || match[1] === '.' || match[1] === '..') return null;
  const host = url.hostname.toLowerCase();
  if (!DNS_HOST.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  if ((STANDARD_GIT_DOMAINS as readonly string[]).includes(host)) return null;
  return { url: url.toString(), host, capability: match[1] };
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
