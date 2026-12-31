export type GitUrlPlatform = 'github' | 'gitlab' | 'bitbucket';

export type GitPlatformDetectionOptions = {
  /** A GitLab instance URL explicitly configured for the caller. */
  gitlabInstanceUrl?: string;
  /** Let hosts whose name contains `gitlab` count as GitLab (branch listing fallback). */
  includeSelfHostedGitLab?: boolean;
};

export type ParsedGitUrl = {
  protocol: 'http:' | 'https:' | 'ssh:' | 'git:' | 'scp';
  /** Lowercased hostname without credentials or port. */
  host: string;
  /** Origin for browse URLs: the HTTP(S) origin, or `https://host` for SSH/SCP. */
  origin: string;
  /** Raw path segments with trailing empty segments removed; internal empties kept. */
  rawSegments: string[];
  /** Percent-decoded copy of `rawSegments`; malformed escapes stay raw. */
  decodedSegments: string[];
  /** Decoded non-empty project segments, stopping before a GitLab `/-/` suffix. */
  projectSegments: string[];
  /** Raw (still percent-encoded) copy of `projectSegments`. */
  projectRawSegments: string[];
  hasEmptySegment: boolean;
};

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'ssh:', 'git:']);

/** Drop one trailing `.git`, the suffix a clone URL carries and a name does not. */
export function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith('.git') ? value.slice(0, -4) : value;
}

/** Canonical comparison form for a GitHub or GitLab repository name. */
export function normalizeRepositoryName(name: string): string {
  return name.trim().toLowerCase();
}

/** Canonical comparison form for a Bitbucket UUID. */
export function normalizeRepositoryUuid(uuid: string): string {
  return uuid.trim().toLowerCase();
}

/**
 * Canonical identity key for a repository across provider surfaces. The
 * platform is part of the key, GitHub/GitLab names are trimmed and lowercased,
 * and Bitbucket uses its trimmed/lowercased UUID pair independent of the
 * display name.
 */
export function repositoryIdentityKey(
  repository:
    | { platform: 'github' | 'gitlab'; fullName: string }
    | { platform: 'bitbucket'; workspaceUuid: string; repositoryUuid: string }
): string {
  if (repository.platform === 'bitbucket') {
    const workspaceUuid = normalizeRepositoryUuid(repository.workspaceUuid);
    const repositoryUuid = normalizeRepositoryUuid(repository.repositoryUuid);
    return `bitbucket:${workspaceUuid}:${repositoryUuid}`;
  }
  return `${repository.platform}:${normalizeRepositoryName(repository.fullName)}`;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function pathWithoutQueryOrFragment(pathText: string): string {
  const pathEnd = pathText.search(/[?#]/);
  return pathEnd === -1 ? pathText : pathText.slice(0, pathEnd);
}

function trimTrailingEmptySegments(segments: string[]): string[] {
  while (segments.length > 0 && segments.at(-1) === '') {
    segments.pop();
  }
  return segments;
}

function buildParsedGitUrl(
  protocol: ParsedGitUrl['protocol'],
  host: string,
  origin: string,
  rawPath: string,
  strict: boolean
): ParsedGitUrl | null {
  const normalizedPath = rawPath.replace(/^\/+/, '');
  const rawSegments =
    normalizedPath === '' ? [] : trimTrailingEmptySegments(normalizedPath.split('/'));
  const decodedSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '') {
      decodedSegments.push('');
      continue;
    }
    if (strict && /%2f|%5c/i.test(segment)) return null;
    const decoded = decodeSegment(segment);
    if (strict && (decoded === '.' || decoded === '..')) return null;
    decodedSegments.push(decoded);
  }
  const nonEmpty = rawSegments
    .map((raw, index) => ({ raw, decoded: decodedSegments[index] ?? '' }))
    .filter(entry => entry.raw !== '');
  const dashIndex = nonEmpty.findIndex(entry => entry.raw === '-');
  const project = dashIndex >= 2 ? nonEmpty.slice(0, dashIndex) : nonEmpty;
  return {
    protocol,
    host,
    origin,
    rawSegments,
    decodedSegments,
    projectSegments: project.map(entry => entry.decoded),
    projectRawSegments: project.map(entry => entry.raw),
    hasEmptySegment: rawSegments.includes(''),
  };
}

/**
 * Parse a protocol URL (`https://`, `ssh://`, …) or an SCP-style remote
 * (`git@host:owner/repo`) into one canonical representation. Query strings,
 * fragments, and trailing slashes are dropped, and each path segment is
 * percent-decoded once with malformed escapes kept raw.
 *
 * Malformed authority/scheme forms, raw whitespace or backslash separators,
 * dot segments, and encoded path separators are rejected so validated clone
 * consumers keep their existing rejection behavior.
 */
export function parseGitRemoteUrl(gitUrl: string): ParsedGitUrl | null {
  return parseGitRemoteUrlWithOptions(gitUrl, true);
}

/**
 * Display and project-name helpers historically decoded a segment's escape
 * sequence even when it contained an encoded separator (`%2F`) or a dot
 * segment; clone-validation consumers still need the strict parser above.
 */
function parseGitRemoteUrlWithOptions(gitUrl: string, strict: boolean): ParsedGitUrl | null {
  if (!gitUrl || /[\s\\]/.test(gitUrl)) return null;

  const scpMatch = /^[^@/\s:]+@([^:/\s]+):(.+)$/.exec(gitUrl);
  if (scpMatch?.[1] && scpMatch[2]) {
    const host = scpMatch[1].toLowerCase();
    const rawPath = pathWithoutQueryOrFragment(scpMatch[2]);
    return buildParsedGitUrl('scp', host, `https://${host}`, rawPath, strict);
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(gitUrl);
  if (!schemeMatch?.[1]) return null;
  const protocol = `${schemeMatch[1].toLowerCase()}:`;
  if (!SUPPORTED_PROTOCOLS.has(protocol)) return null;

  const rest = gitUrl.slice(schemeMatch[0].length);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (authority === '') return null;

  let parsed: URL;
  let parsedAuthority: URL;
  try {
    parsed = new URL(gitUrl);
    parsedAuthority = new URL(`${protocol}//${authority}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== protocol || !parsed.hostname || parsedAuthority.host !== parsed.host) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const origin = protocol === 'http:' || protocol === 'https:' ? parsed.origin : `https://${host}`;
  const afterAuthority = authorityEnd === -1 ? '' : rest.slice(authorityEnd);
  const rawPath = afterAuthority.split(/[?#]/, 1)[0] ?? '';
  return buildParsedGitUrl(protocol as ParsedGitUrl['protocol'], host, origin, rawPath, strict);
}

function hostnameOfUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function gitPlatformForHost(
  host: string,
  options: GitPlatformDetectionOptions = {}
): GitUrlPlatform | undefined {
  const normalized = host.toLowerCase();
  if (normalized === 'github.com' || normalized === 'www.github.com') return 'github';
  if (normalized === 'bitbucket.org') return 'bitbucket';
  if (normalized === 'gitlab.com' || normalized.endsWith('.gitlab.com')) return 'gitlab';
  const instanceHost = options.gitlabInstanceUrl
    ? hostnameOfUrl(options.gitlabInstanceUrl)
    : undefined;
  if (instanceHost !== undefined && instanceHost === normalized) return 'gitlab';
  if (options.includeSelfHostedGitLab && normalized.includes('gitlab')) return 'gitlab';
  return undefined;
}

export function detectGitPlatform(
  gitUrl: string | null | undefined,
  options: GitPlatformDetectionOptions = {}
): GitUrlPlatform | undefined {
  if (!gitUrl) return undefined;
  const parsed = parseGitRemoteUrl(gitUrl);
  return parsed ? gitPlatformForHost(parsed.host, options) : undefined;
}

export function gitUrlHost(gitUrl: string): string | undefined {
  return parseGitRemoteUrl(gitUrl)?.host;
}

function selectRepositorySegments(
  parsed: ParsedGitUrl,
  platform: GitUrlPlatform | undefined
): string[] {
  if (platform === 'github' || platform === 'bitbucket') {
    return parsed.projectSegments.slice(0, 2);
  }
  return parsed.projectSegments;
}

function selectRepositoryRawSegments(
  parsed: ParsedGitUrl,
  platform: GitUrlPlatform | undefined
): string[] {
  if (platform === 'github' || platform === 'bitbucket') {
    return parsed.projectRawSegments.slice(0, 2);
  }
  return parsed.projectRawSegments;
}

/** Strip one `.git` suffix from the final segment, rejecting an empty result. */
function stripGitSuffixFromSegments(segments: readonly string[]): string | null {
  if (segments.length === 0) return null;
  const last = stripGitSuffix(segments[segments.length - 1] ?? '');
  if (last === '') return null;
  return [...segments.slice(0, -1), last].join('/');
}

/**
 * Extract `owner/repo`, `group/project`, or nested GitLab `group/sub/project`
 * from a git URL. GitHub and Bitbucket paths stop at two segments; GitLab and
 * self-hosted repository paths preserve nested groups and stop before a `/-/`
 * resource suffix. Returns `undefined` for non-URLs and paths with fewer than
 * two segments.
 */
export function extractRepoFromGitUrl(gitUrl: string | null | undefined): string | undefined {
  if (!gitUrl) return undefined;
  const parsed = parseGitRemoteUrl(gitUrl);
  if (!parsed) return undefined;
  const platform = gitPlatformForHost(parsed.host);
  const segments = selectRepositorySegments(parsed, platform);
  if (segments.length < 2) return undefined;
  return stripGitSuffixFromSegments(segments) ?? undefined;
}

/** Build the web browse URL for a repository, preserving its provider path shape. */
export function buildRepoBrowseUrl(gitUrl: string | null | undefined): string | undefined {
  if (!gitUrl) return undefined;
  const parsed = parseGitRemoteUrl(gitUrl);
  if (!parsed) return undefined;
  const platform = gitPlatformForHost(parsed.host);
  const segments = selectRepositoryRawSegments(parsed, platform);
  const path = stripGitSuffixFromSegments(segments);
  if (path === null) return undefined;
  return `${parsed.origin}/${path}`;
}

/**
 * Render a git URL as the `owner/repo` path its labels and filter keys show.
 * One normalizer serves every surface that names a repository, so an https URL,
 * an ssh URL and an already-short `owner/repo` value compare the same way on
 * the web todo list and in the mobile session list.
 *
 * Segments are percent-decoded because a session stores the encoded URL while
 * the repository's own name is the decoded one, and each segment is decoded
 * once: a name holding a literal `%` stays intact. A value that is already an
 * `owner/repo` path, or a URL — ssh or protocol — whose path holds fewer than
 * two parts, is returned unchanged.
 */
export function formatGitUrlProject(gitUrl: string): string {
  const parsed = parseGitRemoteUrlWithOptions(gitUrl, false);
  if (!parsed) return gitUrl;
  const segments = parsed.projectSegments;
  if (segments.length < 2) return gitUrl;
  return stripGitSuffixFromSegments(segments) ?? gitUrl;
}

/**
 * Extract the final repository segment from a git URL using the same parsing
 * pipeline as `formatGitUrlProject`. The returned name is percent-decoded once
 * and has one case-insensitive `.git` suffix removed. Values that are not a
 * git URL (including bare `owner/repo` identifiers) and malformed URLs with
 * raw whitespace are returned unchanged.
 */
export function repositoryNameFromGitUrl(gitUrl: string): string {
  if (/\s/.test(gitUrl)) {
    return gitUrl;
  }

  const parsed = parseGitRemoteUrlWithOptions(gitUrl, false);
  const lastSegment = parsed?.projectSegments.at(-1);
  if (lastSegment === undefined) {
    return gitUrl;
  }
  const name = stripGitSuffix(lastSegment);
  return name === '' ? gitUrl : name;
}
