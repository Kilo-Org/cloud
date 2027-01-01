import type {
  CloudAgentWorkspaceSummary,
  CloudAgentWorktreeId,
} from '@kilocode/session-ingest-contracts';
import { github_branch_pull_requests } from '@kilocode/db/schema';
import { FILES_MAX_LISTED, FILES_MAX_PAGES, FILES_PAGE_SIZE } from '@kilocode/app-shared/pr-review';
import { parseGitHubOwnerRepo } from '@kilocode/worker-utils/git-url';
import { normalizeGitUrl } from '@kilocode/worker-utils/normalize-git-url';
import { resolveGitHubEgressRouteForOrganization } from '@kilocode/worker-utils/github-egress-route';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getPgDb } from '../../db/pg.js';
import { resolveCloudAgentGitHubAuthForRepo } from '../../services/git-token-service-client.js';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import {
  createGitHubEgressFetchForOrganization,
  GITHUB_EGRESS_CALLER,
} from '../../scm-broker/github-egress.js';
import {
  getHostedWorkspacePullRequestFileInput,
  getHostedWorkspacePullRequestFileOutput,
  getHostedWorkspacePullRequestInput,
  getHostedWorkspacePullRequestOutput,
  type GetHostedWorkspacePullRequestOutput,
  type HostedWorkspacePullRequestReason,
} from '../../shared/hosted-workspace-changes.js';
import {
  parseLinkPage,
  parseLinkParams,
  splitLinkEntries,
} from '../../shared/github-link-header.js';
import type { TRPCContext } from '../../types.js';
import { protectedProcedure } from '../auth.js';
import { getAuthorizedHostedWorkspace } from './hosted-workspace-access.js';

const GITHUB_API = 'https://api.github.com';
const GITHUB_REQUEST_TIMEOUT_MS = 10_000;
const FILE_INDEX_TTL_MS = 2 * 60_000;
const FILE_INDEX_MAX_ENTRIES = 4;
export const HOSTED_PULL_REQUEST_FILE_FETCH_CONCURRENCY = 4;
const SCAN_COORDINATION_TTL_MS = 15_000;
const SCAN_COORDINATION_MAX_LIFETIME_MS = 60_000;
const SCAN_COORDINATION_MAX_ENTRIES = 8;
const SCAN_COORDINATION_MAX_PATCH_CHARS = 256 * 1024;
const SCAN_COORDINATION_POLL_MS = 5;
const SCAN_COORDINATION_WAIT_MS = 15_000;

type GitHubFailure = 'access_denied' | 'rate_limited' | 'not_found' | 'unavailable';

class GitHubRequestError extends Error {
  constructor(readonly failure: GitHubFailure) {
    super(`GitHub request failed (${failure})`);
    this.name = 'GitHubRequestError';
  }
}

const pullRequestFileSchema = z.object({
  filename: z.string().min(1),
  previous_filename: z.string().min(1).optional(),
  status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().optional(),
});

const livePullRequestSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().url(),
  state: z.string(),
  draft: z.boolean().optional(),
  head: z.object({
    ref: z.string(),
    sha: z.string().regex(/^[0-9a-f]{40,64}$/i),
    repo: z.object({ full_name: z.string() }).nullish(),
  }),
  base: z.object({
    ref: z.string(),
    repo: z.object({ full_name: z.string() }).nullish(),
  }),
});

type PullRequestFile = z.infer<typeof pullRequestFileSchema>;
type PullRequestFileSummary = Omit<PullRequestFile, 'patch'> & { patchAvailable: boolean };
type LivePullRequest = z.infer<typeof livePullRequestSchema>;

type PullRequestFileIndex = {
  pathToPage: Map<string, number>;
  summaries: PullRequestFileSummary[];
  truncated: boolean;
  expiresAt: number;
};

type PullRequestFileIndexData = Omit<PullRequestFileIndex, 'expiresAt'>;

type CoordinatedFilePage = {
  files: PullRequestFileSummary[];
  patches: Map<string, string>;
  hasNext: boolean;
};

type CoordinatedFileMatch = {
  file: PullRequestFileSummary;
  page: number;
  patch: string | undefined;
};

type CoordinatedScanOutcome =
  | { kind: 'complete'; index: PullRequestFileIndexData }
  | { kind: 'partial_match'; match: PullRequestFile }
  | { kind: 'failure'; failure: GitHubFailure };

type FileScanCoordination = {
  id: number;
  generation: number;
  createdAt: number;
  expiresAt: number;
  maxExpiresAt: number;
  pages: Array<CoordinatedFilePage | undefined>;
  retainedPatchChars: number;
  terminated: boolean;
  cancelled: boolean;
  outcome: CoordinatedScanOutcome | null;
  activeClaims: number;
};

type FileScanOwnership = {
  coordinationKey: string;
  entry: FileScanCoordination;
};

const fileIndexCache = new Map<string, PullRequestFileIndex>();
const scanCoordinators = new Map<string, FileScanCoordination>();
let nextScanCoordinatorId = 0;
let scanCoordinationGeneration = 0;

function fileIndexKey(target: PullRequestTarget, headSha: string): string {
  return `${target.repoFullName.toLowerCase()}#${target.number}@${headSha.toLowerCase()}`;
}

function credentialFingerprint(value: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return `${value.length}:${hash.toString(16).padStart(16, '0')}`;
}

function scanCoordinationKey(target: PullRequestTarget, headSha: string): string {
  const credential = credentialFingerprint(target.token);
  return `${fileIndexKey(target, headSha)}|${target.routeKey}|${credential}`;
}

function readFileIndex(key: string): PullRequestFileIndex | null {
  pruneScanCoordinators(Date.now());
  const cached = fileIndexCache.get(key);
  if (cached === undefined) return null;
  if (cached.expiresAt <= Date.now()) {
    fileIndexCache.delete(key);
    return null;
  }
  return cached;
}

function writeFileIndex(key: string, index: PullRequestFileIndexData): void {
  const now = Date.now();
  for (const [cachedKey, cached] of fileIndexCache) {
    if (cached.expiresAt <= now) fileIndexCache.delete(cachedKey);
  }
  while (fileIndexCache.size >= FILE_INDEX_MAX_ENTRIES) {
    const oldest = fileIndexCache.keys().next();
    if (oldest.done) break;
    fileIndexCache.delete(oldest.value);
  }
  fileIndexCache.set(key, { ...index, expiresAt: now + FILE_INDEX_TTL_MS });
}

function deleteFileIndex(key: string): void {
  fileIndexCache.delete(key);
}

function pruneScanCoordinators(now: number): void {
  for (const [key, entry] of scanCoordinators) {
    if (entry.generation !== scanCoordinationGeneration || entry.expiresAt <= now) {
      entry.cancelled = true;
      scanCoordinators.delete(key);
    }
  }
}

export function resetHostedWorkspacePullRequestCachesForTest(): void {
  fileIndexCache.clear();
  for (const entry of scanCoordinators.values()) {
    entry.cancelled = true;
    entry.terminated = true;
  }
  scanCoordinators.clear();
  scanCoordinationGeneration += 1;
}

function claimScanCoordinator(
  key: string,
  now: number
): { role: 'owner' | 'waiter'; entry: FileScanCoordination } {
  pruneScanCoordinators(now);
  const existing = scanCoordinators.get(key);
  if (
    existing !== undefined &&
    !existing.cancelled &&
    (!existing.terminated || existing.outcome?.kind === 'complete')
  ) {
    existing.activeClaims += 1;
    return { role: 'waiter', entry: existing };
  }
  if (existing !== undefined) scanCoordinators.delete(key);
  while (scanCoordinators.size >= SCAN_COORDINATION_MAX_ENTRIES) {
    const oldest = scanCoordinators.keys().next();
    if (oldest.done) break;
    const evicted = scanCoordinators.get(oldest.value);
    if (evicted !== undefined) evicted.cancelled = true;
    scanCoordinators.delete(oldest.value);
  }
  const entry: FileScanCoordination = {
    id: ++nextScanCoordinatorId,
    generation: scanCoordinationGeneration,
    createdAt: now,
    expiresAt: Math.min(now + SCAN_COORDINATION_TTL_MS, now + SCAN_COORDINATION_MAX_LIFETIME_MS),
    maxExpiresAt: now + SCAN_COORDINATION_MAX_LIFETIME_MS,
    pages: [],
    retainedPatchChars: 0,
    terminated: false,
    cancelled: false,
    outcome: null,
    activeClaims: 1,
  };
  scanCoordinators.set(key, entry);
  return { role: 'owner', entry };
}

function ownsScanCoordinator(key: string, entry: FileScanCoordination): boolean {
  return (
    !entry.cancelled &&
    entry.generation === scanCoordinationGeneration &&
    scanCoordinators.get(key) === entry
  );
}

function releaseScanCoordinatorClaim(entry: FileScanCoordination): void {
  if (entry.activeClaims > 0) entry.activeClaims -= 1;
}

function publishCoordinatorPage(
  key: string,
  entry: FileScanCoordination,
  page: number,
  files: PullRequestFile[],
  hasNext: boolean
): void {
  if (!ownsScanCoordinator(key, entry)) return;
  const now = Date.now();
  if (entry.expiresAt <= now) {
    entry.cancelled = true;
    scanCoordinators.delete(key);
    return;
  }
  const summaries: PullRequestFileSummary[] = [];
  const patches = new Map<string, string>();
  let retainedPatchChars = 0;
  for (const file of files) {
    const { patch, ...summary } = file;
    summaries.push({ ...summary, patchAvailable: patch !== undefined && patch.length > 0 });
    if (
      patch !== undefined &&
      entry.retainedPatchChars + retainedPatchChars + patch.length <=
        SCAN_COORDINATION_MAX_PATCH_CHARS
    ) {
      patches.set(file.filename, patch);
      retainedPatchChars += patch.length;
    }
  }
  entry.retainedPatchChars += retainedPatchChars;
  entry.pages[page - 1] = { files: summaries, patches, hasNext };
  entry.expiresAt = Math.min(now + SCAN_COORDINATION_TTL_MS, entry.maxExpiresAt);
}

function finishScanCoordinator(
  key: string,
  entry: FileScanCoordination,
  outcome: CoordinatedScanOutcome | null,
  cancelled = false
): void {
  if (cancelled) entry.cancelled = true;
  if (cancelled || outcome?.kind !== 'complete') {
    if (scanCoordinators.get(key) === entry) scanCoordinators.delete(key);
  }
  entry.terminated = true;
  entry.outcome = outcome;
}

function commitFileIndex(
  key: string,
  index: PullRequestFileIndexData,
  ownership: FileScanOwnership | null
): void {
  if (ownership !== null) {
    releaseScanCoordinatorClaim(ownership.entry);
    if (!ownsScanCoordinator(ownership.coordinationKey, ownership.entry)) return;
    writeFileIndex(key, index);
    if (scanCoordinators.get(ownership.coordinationKey) === ownership.entry) {
      scanCoordinators.delete(ownership.coordinationKey);
    }
    return;
  }
  writeFileIndex(key, index);
}

function releaseFileIndexOwnership(
  ownership: FileScanOwnership | null,
  options: { preserveShared?: boolean } = {}
): void {
  if (ownership === null) return;
  const { entry } = ownership;
  releaseScanCoordinatorClaim(entry);
  if (
    options.preserveShared === true &&
    entry.outcome?.kind === 'complete' &&
    entry.activeClaims > 0
  ) {
    return;
  }
  if (scanCoordinators.get(ownership.coordinationKey) === entry) {
    scanCoordinators.delete(ownership.coordinationKey);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function matchInCoordinatedPage(
  page: CoordinatedFilePage,
  pageNumber: number,
  path: string
): CoordinatedFileMatch | null {
  const file = page.files.find(candidate => candidate.filename === path);
  if (file === undefined) return null;
  return { file, page: pageNumber, patch: page.patches.get(file.filename) };
}

function publishedFileMatch(
  entry: FileScanCoordination,
  path: string
): { kind: 'found'; match: CoordinatedFileMatch } | { kind: 'complete' } | { kind: 'pending' } {
  for (let index = 0; index < entry.pages.length; index += 1) {
    const page = entry.pages[index];
    if (page === undefined) return { kind: 'pending' };
    const match = matchInCoordinatedPage(page, index + 1, path);
    if (match !== null) return { kind: 'found', match };
    if (!page.hasNext) return { kind: 'complete' };
  }
  return { kind: 'pending' };
}

function findFileInCoordinatedPages(
  entry: FileScanCoordination,
  path: string
): CoordinatedFileMatch | null | 'fallback' {
  for (let index = 0; index < entry.pages.length; index += 1) {
    const page = entry.pages[index];
    if (page === undefined) return 'fallback';
    const match = matchInCoordinatedPage(page, index + 1, path);
    if (match !== null) return match;
  }
  return null;
}

function materializeCoordinatedFile(match: CoordinatedFileMatch): PullRequestFile | null {
  const { patchAvailable, ...file } = match.file;
  if (match.patch !== undefined) return { ...file, patch: match.patch };
  if (!patchAvailable) return file;
  return null;
}

async function resolveCoordinatedFileMatch(
  target: PullRequestTarget,
  match: CoordinatedFileMatch
): Promise<
  { kind: 'match'; match: PullRequestFile | null } | { kind: 'failure'; failure: GitHubFailure }
> {
  const direct = materializeCoordinatedFile(match);
  if (direct !== null) return { kind: 'match', match: direct };
  try {
    const pageResult = await readFilePage(target, match.page);
    return {
      kind: 'match',
      match: pageResult.files.find(file => file.filename === match.file.filename) ?? null,
    };
  } catch (error) {
    if (error instanceof GitHubRequestError) {
      return { kind: 'failure', failure: error.failure };
    }
    throw error;
  }
}

async function waitForListBuild(
  entry: FileScanCoordination
): Promise<
  | { kind: 'complete'; index: PullRequestFileIndexData }
  | { kind: 'failure'; failure: GitHubFailure }
  | { kind: 'fallback' }
> {
  const deadline = Date.now() + SCAN_COORDINATION_WAIT_MS;
  for (;;) {
    if (entry.cancelled || entry.generation !== scanCoordinationGeneration) {
      return { kind: 'fallback' };
    }
    if (entry.terminated) {
      if (entry.outcome === null) return { kind: 'fallback' };
      if (entry.outcome.kind === 'failure') {
        return { kind: 'failure', failure: entry.outcome.failure };
      }
      if (entry.outcome.kind === 'complete') {
        return { kind: 'complete', index: entry.outcome.index };
      }
      return { kind: 'fallback' };
    }
    const now = Date.now();
    if (entry.expiresAt <= now || now >= deadline) return { kind: 'fallback' };
    await sleep(SCAN_COORDINATION_POLL_MS);
  }
}

async function waitForFileMatch(
  target: PullRequestTarget,
  entry: FileScanCoordination,
  path: string
): Promise<
  | { kind: 'match'; match: PullRequestFile | null }
  | { kind: 'failure'; failure: GitHubFailure }
  | { kind: 'fallback' }
> {
  const deadline = Date.now() + SCAN_COORDINATION_WAIT_MS;
  for (;;) {
    if (entry.cancelled || entry.generation !== scanCoordinationGeneration) {
      return { kind: 'fallback' };
    }
    const published = publishedFileMatch(entry, path);
    if (published.kind === 'found') {
      return await resolveCoordinatedFileMatch(target, published.match);
    }
    if (published.kind === 'complete') return { kind: 'match', match: null };
    if (entry.terminated) {
      if (entry.outcome === null) return { kind: 'fallback' };
      if (entry.outcome.kind === 'failure') {
        return { kind: 'failure', failure: entry.outcome.failure };
      }
      if (entry.outcome.kind === 'partial_match') {
        return entry.outcome.match.filename === path
          ? { kind: 'match', match: entry.outcome.match }
          : { kind: 'fallback' };
      }
      const found = findFileInCoordinatedPages(entry, path);
      if (found === 'fallback') return { kind: 'fallback' };
      if (found === null) return { kind: 'match', match: null };
      return await resolveCoordinatedFileMatch(target, found);
    }
    const now = Date.now();
    if (entry.expiresAt <= now || now >= deadline) return { kind: 'fallback' };
    await sleep(SCAN_COORDINATION_POLL_MS);
  }
}

export type PullRequestTarget = {
  owner: string;
  repo: string;
  repoFullName: string;
  number: number;
  token: string;
  /** The direct transport, or the shared egress for an enabled workspace organization. */
  githubFetch: GitHubEgressFetch;
  /** Credential route and tenant identity used only to partition in-flight scan coordination. */
  routeKey: string;
};

type LinkedPullRequest = {
  target: PullRequestTarget;
  branch: string;
  output: NonNullable<GetHostedWorkspacePullRequestOutput['pullRequest']>;
};

type PullRequestResolution =
  | { kind: 'linked'; linked: LinkedPullRequest }
  | { kind: 'not_github' }
  | { kind: 'not_linked' }
  | { kind: 'unverified'; reason: HostedWorkspacePullRequestReason }
  | { kind: 'credential_required'; reason: HostedWorkspacePullRequestReason }
  | { kind: 'unavailable'; reason: HostedWorkspacePullRequestReason };

type VerifiedPullRequestResolution =
  | { kind: 'verified'; pullRequest: LivePullRequest }
  | { kind: 'unverified'; reason: HostedWorkspacePullRequestReason }
  | { kind: 'unavailable'; reason: HostedWorkspacePullRequestReason };

type PullRequestRevalidation =
  | { kind: 'same' }
  | { kind: 'moved'; headSha: string }
  | Exclude<VerifiedPullRequestResolution, { kind: 'verified' }>;

function parseGitHubRepository(
  gitUrl: string
): { owner: string; repo: string; repoFullName: string } | null {
  const parsed = parseGitHubOwnerRepo(normalizeGitUrl(gitUrl));
  if (parsed === null) return null;
  return { ...parsed, repoFullName: `${parsed.owner}/${parsed.repo}` };
}

async function githubRequest(
  githubFetch: GitHubEgressFetch,
  token: string,
  path: string,
  signal?: AbortSignal
): Promise<{ data: unknown; link: string | null }> {
  let response: Response;
  const timeoutSignal = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
  try {
    response = await githubFetch(`${GITHUB_API}${path}`, {
      signal: signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'kilo-cloud-agent',
      },
    });
  } catch {
    throw new GitHubRequestError('unavailable');
  }
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    if (
      response.status === 429 ||
      response.headers.get('retry-after') !== null ||
      response.headers.get('x-ratelimit-remaining') === '0'
    ) {
      throw new GitHubRequestError('rate_limited');
    }
    throw new GitHubRequestError('access_denied');
  }
  if (response.status === 404) throw new GitHubRequestError('not_found');
  if (!response.ok) throw new GitHubRequestError('unavailable');
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new GitHubRequestError('unavailable');
  }
  return { data, link: response.headers.get('link') };
}

function parseLastPageFromLink(header: string | null): number | null {
  if (header === null || header.trim().length === 0) return null;
  for (const rawEntry of splitLinkEntries(header)) {
    const entry = rawEntry.trim();
    if (!entry.startsWith('<')) continue;
    const close = entry.indexOf('>');
    if (close < 0) continue;
    const rawUrl = entry.slice(1, close).trim();
    if (rawUrl.length === 0) continue;
    const rels = (parseLinkParams(entry.slice(close + 1)).rel ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (!rels.includes('last')) continue;
    return parseLinkPage(rawUrl);
  }
  return null;
}

type FilePageResult = {
  files: PullRequestFile[];
  hasNext: boolean;
  lastPage: number | null;
};

async function readFilePage(
  target: PullRequestTarget,
  page: number,
  signal?: AbortSignal
): Promise<FilePageResult> {
  const { data, link } = await githubRequest(
    target.githubFetch,
    target.token,
    `/repos/${target.owner}/${target.repo}/pulls/${target.number}/files?per_page=${FILES_PAGE_SIZE}&page=${page}`,
    signal
  );
  const parsed = z.array(pullRequestFileSchema).safeParse(data);
  if (!parsed.success) throw new GitHubRequestError('unavailable');
  return {
    files: parsed.data,
    hasNext: link === null ? parsed.data.length === FILES_PAGE_SIZE : /rel="next"/.test(link),
    lastPage: parseLastPageFromLink(link),
  };
}

type BuildFileIndexResult = {
  index: PullRequestFileIndexData;
  match: PullRequestFile | null;
  complete: boolean;
};

async function buildFileIndex(
  target: PullRequestTarget,
  options: {
    wantedPath?: string;
    onPage?: (page: number, files: PullRequestFile[], hasNext: boolean) => void;
  } = {}
): Promise<BuildFileIndexResult> {
  const { wantedPath, onPage } = options;
  const pathToPage = new Map<string, number>();
  const summaries: PullRequestFileSummary[] = [];
  let match: PullRequestFile | null = null;
  const pending = new Map<number, Promise<FilePageResult>>();
  const controller = new AbortController();
  let parallelLastPage: number | null = null;
  let nextPageToFetch = 2;

  const trackPage = (page: number): void => {
    if (pending.has(page)) return;
    const promise = readFilePage(target, page, controller.signal);
    promise.catch(() => {});
    pending.set(page, promise);
  };
  const parallelLimit = (): number =>
    parallelLastPage === null ? 0 : Math.min(parallelLastPage, FILES_MAX_PAGES);

  try {
    for (let page = 1; page <= FILES_MAX_PAGES; page += 1) {
      if (page === 1) {
        trackPage(1);
      } else if (parallelLastPage !== null && page <= parallelLimit()) {
        while (
          nextPageToFetch <= parallelLimit() &&
          pending.size < HOSTED_PULL_REQUEST_FILE_FETCH_CONCURRENCY
        ) {
          trackPage(nextPageToFetch);
          nextPageToFetch += 1;
        }
        trackPage(page);
      } else {
        trackPage(page);
      }

      const pageResult = await pending.get(page);
      pending.delete(page);
      if (pageResult === undefined) throw new GitHubRequestError('unavailable');
      if (page === 1 && pageResult.lastPage !== null && pageResult.lastPage > 1) {
        parallelLastPage = pageResult.lastPage;
        nextPageToFetch = 2;
      }

      let published = false;
      const publishPage = (files: PullRequestFile[]): void => {
        if (published) return;
        published = true;
        onPage?.(page, files, pageResult.hasNext);
      };

      let processed = 0;
      for (const file of pageResult.files) {
        if (summaries.length >= FILES_MAX_LISTED) {
          publishPage(pageResult.files.slice(0, processed));
          return {
            index: { pathToPage, summaries, truncated: true },
            match,
            complete: true,
          };
        }
        pathToPage.set(file.filename, page);
        const { patch, ...summary } = file;
        summaries.push({ ...summary, patchAvailable: patch !== undefined && patch.length > 0 });
        processed += 1;
        if (file.filename === wantedPath) match = file;
      }
      publishPage(pageResult.files);

      if (
        match !== null &&
        wantedPath !== undefined &&
        pageResult.hasNext &&
        page < FILES_MAX_PAGES
      ) {
        return {
          index: { pathToPage, summaries, truncated: false },
          match,
          complete: false,
        };
      }
      if (!pageResult.hasNext) {
        return { index: { pathToPage, summaries, truncated: false }, match, complete: true };
      }
      if (page === FILES_MAX_PAGES) {
        return { index: { pathToPage, summaries, truncated: true }, match, complete: true };
      }
    }

    return {
      index: { pathToPage, summaries, truncated: false },
      match,
      complete: true,
    };
  } finally {
    controller.abort();
  }
}

async function runOwnedFileIndexScan(
  target: PullRequestTarget,
  coordinationKey: string,
  coordination: FileScanCoordination,
  wantedPath?: string
): Promise<BuildFileIndexResult> {
  try {
    const result = await buildFileIndex(target, {
      ...(wantedPath === undefined ? {} : { wantedPath }),
      onPage: (page, files, hasNext) =>
        publishCoordinatorPage(coordinationKey, coordination, page, files, hasNext),
    });
    if (result.complete) {
      finishScanCoordinator(coordinationKey, coordination, {
        kind: 'complete',
        index: result.index,
      });
    } else if (result.match !== null) {
      finishScanCoordinator(coordinationKey, coordination, {
        kind: 'partial_match',
        match: result.match,
      });
    } else {
      finishScanCoordinator(coordinationKey, coordination, null, true);
    }
    return result;
  } catch (error) {
    if (error instanceof GitHubRequestError) {
      finishScanCoordinator(coordinationKey, coordination, {
        kind: 'failure',
        failure: error.failure,
      });
    } else {
      finishScanCoordinator(coordinationKey, coordination, null, true);
    }
    throw error;
  }
}

async function runUncoordinatedFileIndexScan(
  target: PullRequestTarget,
  wantedPath?: string
): Promise<BuildFileIndexResult> {
  return await buildFileIndex(target, {
    ...(wantedPath === undefined ? {} : { wantedPath }),
  });
}

type PullRequestFileListResult =
  | { files: PullRequestFileSummary[]; truncated: boolean; needsRevalidation: false }
  | {
      files: PullRequestFileSummary[];
      truncated: boolean;
      needsRevalidation: true;
      key: string;
      pendingIndex: PullRequestFileIndexData | null;
      ownership: FileScanOwnership | null;
    };

async function listPullRequestFilesLookup(
  target: PullRequestTarget,
  headSha: string
): Promise<PullRequestFileListResult> {
  const key = fileIndexKey(target, headSha);
  const cached = readFileIndex(key);
  if (cached !== null) {
    return { files: cached.summaries, truncated: cached.truncated, needsRevalidation: false };
  }
  const coordinationKey = scanCoordinationKey(target, headSha);
  const claim = claimScanCoordinator(coordinationKey, Date.now());
  if (claim.role === 'waiter') {
    const waited = await waitForListBuild(claim.entry);
    if (waited.kind === 'complete') {
      return {
        files: waited.index.summaries,
        truncated: waited.index.truncated,
        needsRevalidation: true,
        key,
        pendingIndex: waited.index,
        ownership: { coordinationKey, entry: claim.entry },
      };
    }
    releaseScanCoordinatorClaim(claim.entry);
    if (waited.kind === 'failure') throw new GitHubRequestError(waited.failure);
    const fallback = await runUncoordinatedFileIndexScan(target);
    return {
      files: fallback.index.summaries,
      truncated: fallback.index.truncated,
      needsRevalidation: true,
      key,
      pendingIndex: fallback.complete ? fallback.index : null,
      ownership: null,
    };
  }
  const result = await runOwnedFileIndexScan(target, coordinationKey, claim.entry);
  return {
    files: result.index.summaries,
    truncated: result.index.truncated,
    needsRevalidation: true,
    key,
    pendingIndex: result.complete ? result.index : null,
    ownership: result.complete ? { coordinationKey, entry: claim.entry } : null,
  };
}

export async function listPullRequestFiles(
  target: PullRequestTarget,
  headSha: string
): Promise<{ files: PullRequestFileSummary[]; truncated: boolean }> {
  const result = await listPullRequestFilesLookup(target, headSha);
  if (result.needsRevalidation && result.pendingIndex !== null) {
    commitFileIndex(result.key, result.pendingIndex, result.ownership);
  }
  return { files: result.files, truncated: result.truncated };
}

type PullRequestFileLookup =
  | { file: PullRequestFile | null; needsRevalidation: false }
  | {
      file: PullRequestFile | null;
      needsRevalidation: true;
      key: string;
      pendingIndex: PullRequestFileIndexData | null;
      ownership: FileScanOwnership | null;
    };

async function findPullRequestFileLookup(
  target: PullRequestTarget,
  headSha: string,
  path: string
): Promise<PullRequestFileLookup> {
  const key = fileIndexKey(target, headSha);
  const cached = readFileIndex(key);
  if (cached !== null) {
    const page = cached.pathToPage.get(path);
    if (page === undefined) return { file: null, needsRevalidation: false };
    const pageResult = await readFilePage(target, page);
    return {
      file: pageResult.files.find(file => file.filename === path) ?? null,
      needsRevalidation: true,
      key,
      pendingIndex: null,
      ownership: null,
    };
  }
  const coordinationKey = scanCoordinationKey(target, headSha);
  const claim = claimScanCoordinator(coordinationKey, Date.now());
  if (claim.role === 'waiter') {
    const waited = await waitForFileMatch(target, claim.entry, path).finally(() =>
      releaseScanCoordinatorClaim(claim.entry)
    );
    if (waited.kind === 'match') {
      return {
        file: waited.match,
        needsRevalidation: true,
        key,
        pendingIndex: null,
        ownership: null,
      };
    }
    if (waited.kind === 'failure') throw new GitHubRequestError(waited.failure);
    const fallback = await runUncoordinatedFileIndexScan(target, path);
    return {
      file: fallback.match,
      needsRevalidation: true,
      key,
      pendingIndex: fallback.complete ? fallback.index : null,
      ownership: null,
    };
  }
  const result = await runOwnedFileIndexScan(target, coordinationKey, claim.entry, path);
  return {
    file: result.match,
    needsRevalidation: true,
    key,
    pendingIndex: result.complete ? result.index : null,
    ownership: result.complete ? { coordinationKey, entry: claim.entry } : null,
  };
}

export async function findPullRequestFile(
  target: PullRequestTarget,
  headSha: string,
  path: string
): Promise<PullRequestFile | null> {
  const result = await findPullRequestFileLookup(target, headSha, path);
  if (result.needsRevalidation && result.pendingIndex !== null) {
    commitFileIndex(result.key, result.pendingIndex, result.ownership);
  }
  return result.file;
}

function reasonForGitHubFailure(
  failure: GitHubFailure,
  stage: 'pull_request' | 'files'
): HostedWorkspacePullRequestReason {
  switch (failure) {
    case 'rate_limited':
      return 'github_rate_limited';
    case 'access_denied':
      return 'github_access_denied';
    case 'not_found':
      return stage === 'pull_request' ? 'pull_request_not_found' : 'github_access_denied';
    case 'unavailable':
      return 'github_unavailable';
  }
}

async function fetchVerifiedPullRequest(
  target: PullRequestTarget,
  branch: string
): Promise<VerifiedPullRequestResolution> {
  let data: unknown;
  try {
    ({ data } = await githubRequest(
      target.githubFetch,
      target.token,
      `/repos/${target.owner}/${target.repo}/pulls/${target.number}`
    ));
  } catch (error) {
    if (!(error instanceof GitHubRequestError)) throw error;
    const reason = reasonForGitHubFailure(error.failure, 'pull_request');
    return error.failure === 'not_found'
      ? { kind: 'unverified', reason }
      : { kind: 'unavailable', reason };
  }
  const parsed = livePullRequestSchema.safeParse(data);
  if (!parsed.success) return { kind: 'unavailable', reason: 'github_unavailable' };
  const pullRequest = parsed.data;
  if (
    pullRequest.base.repo?.full_name.toLowerCase() !== target.repoFullName.toLowerCase() ||
    pullRequest.head.repo?.full_name.toLowerCase() !== target.repoFullName.toLowerCase()
  ) {
    return { kind: 'unverified', reason: 'repository_mismatch' };
  }
  if (pullRequest.head.ref !== branch) {
    return { kind: 'unverified', reason: 'head_ref_mismatch' };
  }
  return { kind: 'verified', pullRequest };
}

async function revalidateLinkedPullRequest(
  linked: LinkedPullRequest
): Promise<PullRequestRevalidation> {
  const resolution = await fetchVerifiedPullRequest(linked.target, linked.branch);
  if (resolution.kind !== 'verified') return resolution;
  return resolution.pullRequest.head.sha.toLowerCase() === linked.output.headSha.toLowerCase()
    ? { kind: 'same' }
    : { kind: 'moved', headSha: resolution.pullRequest.head.sha };
}

function isWorkspacePullRequestRow(
  row: { pr_number: number | null; pr_url: string | null } | undefined
): row is { pr_number: number; pr_url: string | null } {
  return row !== undefined && row.pr_number !== null;
}

async function findCachedWorkspacePullRequest(
  ctx: Pick<TRPCContext, 'env'>,
  workspace: CloudAgentWorkspaceSummary
) {
  if (workspace.repositoryProvider !== 'github' || !workspace.gitUrl || !workspace.gitBranch) {
    return null;
  }
  const gitUrl = normalizeGitUrl(workspace.gitUrl);
  const tenant =
    workspace.organizationId === null
      ? and(
          isNull(github_branch_pull_requests.owned_by_organization_id),
          eq(github_branch_pull_requests.owned_by_user_id, workspace.userId)
        )
      : and(
          eq(github_branch_pull_requests.owned_by_organization_id, workspace.organizationId),
          isNull(github_branch_pull_requests.owned_by_user_id)
        );
  const [row] = await getPgDb(ctx.env)
    .select({
      pr_number: github_branch_pull_requests.pr_number,
      pr_url: github_branch_pull_requests.pr_url,
      pr_head_sha: github_branch_pull_requests.pr_head_sha,
    })
    .from(github_branch_pull_requests)
    .where(
      and(
        eq(github_branch_pull_requests.git_url, gitUrl),
        eq(github_branch_pull_requests.git_branch, workspace.gitBranch),
        tenant,
        isNotNull(github_branch_pull_requests.pr_number),
        isNotNull(github_branch_pull_requests.pr_last_synced_at)
      )
    )
    .orderBy(
      sql`${github_branch_pull_requests.pr_state} IN ('open', 'draft') DESC`,
      desc(github_branch_pull_requests.pr_number)
    )
    .limit(1);
  return isWorkspacePullRequestRow(row) ? row : null;
}

const HOSTED_PULL_REQUEST_EGRESS_REFUSED_EVENT = 'hosted_workspace_pull_request_egress_refused';

type HostedPullRequestEgressRefusalCode =
  | 'egress_route_lookup_failed'
  | 'egress_installation_owner_mismatch'
  | 'egress_installation_lookup_failed';

type HostedPullRequestEgressRefusalReason = 'connection_timeout' | 'query_failed' | 'unknown_error';

const ROUTE_LOOKUP_CAUSE_LIMIT = 5;

/** A bounded cause for a failed route lookup; closed codes identify installation failures. */
function routeLookupFailureReason(error: unknown): HostedPullRequestEgressRefusalReason {
  let current: unknown = error;
  let sawQueryError = false;
  for (let depth = 0; depth < ROUTE_LOOKUP_CAUSE_LIMIT && current instanceof Error; depth++) {
    if ('query' in current || 'params' in current) sawQueryError = true;
    if ('code' in current && current.code === 'ETIMEDOUT') return 'connection_timeout';
    current = current.cause;
  }
  return sawQueryError ? 'query_failed' : 'unknown_error';
}

/**
 * One countable refusal for an enabled workspace read. A lower layer that already logged the same
 * failure (an RPC error or an invalid egress configuration) is not logged again.
 */
function logHostedPullRequestEgressRefusal(
  code: HostedPullRequestEgressRefusalCode,
  reason?: string
): void {
  console.log(
    JSON.stringify({
      event: HOSTED_PULL_REQUEST_EGRESS_REFUSED_EVENT,
      code,
      caller: GITHUB_EGRESS_CALLER,
      ...(reason === undefined ? {} : { reason }),
    })
  );
}

async function resolveInstallationCredential(
  ctx: Pick<TRPCContext, 'env' | 'executionCtx'>,
  workspace: CloudAgentWorkspaceSummary,
  repoFullName: string
): Promise<
  | { kind: 'installation'; token: string; githubFetch: GitHubEgressFetch; routeKey: string }
  | { kind: 'credential_required' }
  | { kind: 'unavailable'; reason: HostedWorkspacePullRequestReason }
> {
  const params = {
    githubRepo: repoFullName,
    userId: workspace.userId,
    ...(workspace.organizationId === null ? {} : { orgId: workspace.organizationId }),
  };
  let organizationRoute: Awaited<ReturnType<typeof resolveGitHubEgressRouteForOrganization>>;
  try {
    organizationRoute = await resolveGitHubEgressRouteForOrganization({
      organizationId: workspace.organizationId,
      db: getPgDb(ctx.env),
    });
  } catch (error) {
    logHostedPullRequestEgressRefusal(
      'egress_route_lookup_failed',
      routeLookupFailureReason(error)
    );
    return { kind: 'unavailable', reason: 'github_unavailable' };
  }
  const installation = await resolveCloudAgentGitHubAuthForRepo(
    ctx.env,
    { ...params, allowUserAuthorization: false },
    ctx.executionCtx
  );
  if (installation.success) {
    if (
      installation.value.source !== 'installation' ||
      (workspace.organizationId !== null &&
        installation.value.ownedByOrganizationId !== workspace.organizationId)
    ) {
      logHostedPullRequestEgressRefusal('egress_installation_owner_mismatch');
      return { kind: 'unavailable', reason: 'installation_unavailable' };
    }
    if (organizationRoute === 'shared' && workspace.organizationId !== null) {
      try {
        return {
          kind: 'installation',
          token: installation.value.githubToken,
          githubFetch: createGitHubEgressFetchForOrganization(ctx.env, workspace.organizationId, {
            ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
          }),
          routeKey: `shared:${workspace.organizationId}`,
        };
      } catch {
        // The egress client logs the configuration failure; the read fails instead of using the direct path.
        return { kind: 'unavailable', reason: 'github_unavailable' };
      }
    }
    return {
      kind: 'installation',
      token: installation.value.githubToken,
      githubFetch: fetch,
      routeKey: 'direct',
    };
  }
  // An enabled organization stops at the installation failure: a user-capable lookup cannot prove
  // an organization-owned installation, so its credential would not be usable.
  if (organizationRoute === 'shared') {
    // The RPC failure path already logs its own diagnostic in the token-service client.
    if (installation.error.reason !== 'rpc_error') {
      logHostedPullRequestEgressRefusal(
        'egress_installation_lookup_failed',
        installation.error.reason
      );
    }
    return { kind: 'unavailable', reason: 'installation_unavailable' };
  }
  const userCapable = await resolveCloudAgentGitHubAuthForRepo(
    ctx.env,
    { ...params, allowUserAuthorization: true },
    ctx.executionCtx
  );
  if (userCapable.success && userCapable.value.source === 'user') {
    return { kind: 'credential_required' };
  }
  return { kind: 'unavailable', reason: 'installation_unavailable' };
}

async function resolveLinkedPullRequest(
  ctx: Pick<TRPCContext, 'env' | 'executionCtx'>,
  workspace: CloudAgentWorkspaceSummary
): Promise<PullRequestResolution> {
  if (workspace.repositoryProvider !== 'github') return { kind: 'not_github' };
  if (!workspace.gitUrl || !workspace.gitBranch) return { kind: 'not_linked' };
  const repository = parseGitHubRepository(workspace.gitUrl);
  if (repository === null) return { kind: 'not_github' };
  const cached = await findCachedWorkspacePullRequest(ctx, workspace);
  if (cached === null) return { kind: 'not_linked' };

  const credential = await resolveInstallationCredential(ctx, workspace, repository.repoFullName);
  if (credential.kind === 'credential_required') {
    return { kind: 'credential_required', reason: 'connected_user_required' };
  }
  if (credential.kind === 'unavailable') return credential;

  const tenantKey =
    workspace.organizationId === null
      ? `user:${workspace.userId}`
      : `org:${workspace.organizationId}`;
  const target: PullRequestTarget = {
    ...repository,
    number: cached.pr_number,
    token: credential.token,
    githubFetch: credential.githubFetch,
    routeKey: `${tenantKey}:${credential.routeKey}`,
  };
  const verified = await fetchVerifiedPullRequest(target, workspace.gitBranch);
  if (verified.kind !== 'verified') return verified;
  const pullRequest = verified.pullRequest;
  return {
    kind: 'linked',
    linked: {
      target,
      branch: workspace.gitBranch,
      output: {
        number: pullRequest.number,
        url: pullRequest.html_url,
        state: pullRequest.state === 'closed' ? 'closed' : 'open',
        draft: pullRequest.draft === true,
        headSha: pullRequest.head.sha,
        baseRef: pullRequest.base.ref,
        repository: {
          path: '',
          repoFullName: pullRequest.base.repo?.full_name ?? repository.repoFullName,
        },
        cacheStale:
          cached.pr_head_sha !== null &&
          cached.pr_head_sha.toLowerCase() !== pullRequest.head.sha.toLowerCase(),
      },
    },
  };
}

type PullRequestFailureStatus =
  | 'not_github'
  | 'not_linked'
  | 'unverified'
  | 'credential_required'
  | 'unavailable';

type PullRequestFailureOutput = Omit<GetHostedWorkspacePullRequestOutput, 'status'> & {
  status: PullRequestFailureStatus;
};

function failureOutput(
  workspaceId: CloudAgentWorktreeId,
  resolution: Exclude<PullRequestResolution, { kind: 'linked' }>
): PullRequestFailureOutput {
  switch (resolution.kind) {
    case 'not_github':
      return {
        status: 'not_github',
        workspaceId,
        reason: 'unsupported_repository',
        pullRequest: null,
        truncated: false,
        files: [],
      };
    case 'not_linked':
      return {
        status: 'not_linked',
        workspaceId,
        reason: 'no_pull_request',
        pullRequest: null,
        truncated: false,
        files: [],
      };
    case 'unverified':
    case 'credential_required':
    case 'unavailable':
      return {
        status: resolution.kind,
        workspaceId,
        reason: resolution.reason,
        pullRequest: null,
        truncated: false,
        files: [],
      };
  }
}

function linkedOutput(
  workspaceId: CloudAgentWorktreeId,
  linked: LinkedPullRequest,
  files: { files: PullRequestFileSummary[]; truncated: boolean }
): GetHostedWorkspacePullRequestOutput {
  return {
    status: 'linked',
    workspaceId,
    reason: null,
    pullRequest: linked.output,
    truncated: files.truncated,
    files: files.files.map(file => ({
      path: file.filename,
      previousPath: file.previous_filename ?? null,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      patchAvailable: file.patchAvailable,
    })),
  };
}

async function readLinkedPullRequestFiles(
  linked: LinkedPullRequest
): Promise<PullRequestFileListResult> {
  return await listPullRequestFilesLookup(linked.target, linked.output.headSha);
}

function fileFailureOutput(
  path: string,
  failure: PullRequestFailureOutput
): z.infer<typeof getHostedWorkspacePullRequestFileOutput> {
  return {
    status: failure.status,
    path,
    reason: failure.reason,
    omissionReason: null,
    headSha: null,
    patch: null,
  };
}

export const getHostedWorkspacePullRequest = protectedProcedure
  .input(getHostedWorkspacePullRequestInput)
  .output(getHostedWorkspacePullRequestOutput)
  .query(async ({ input, ctx }) => {
    const workspace = await getAuthorizedHostedWorkspace(ctx, input);
    const resolution = await resolveLinkedPullRequest(ctx, workspace);
    if (resolution.kind !== 'linked') {
      return failureOutput(workspace.workspaceId, resolution);
    }
    try {
      const files = await readLinkedPullRequestFiles(resolution.linked);
      if (files.needsRevalidation) {
        const revalidated = await revalidateLinkedPullRequest(resolution.linked);
        if (revalidated.kind === 'moved') {
          deleteFileIndex(files.key);
          releaseFileIndexOwnership(files.ownership);
          return {
            status: 'stale' as const,
            workspaceId: workspace.workspaceId,
            reason: 'pull_request_changed' as const,
            pullRequest: null,
            truncated: false,
            files: [],
          };
        }
        if (revalidated.kind === 'unverified') {
          deleteFileIndex(files.key);
          releaseFileIndexOwnership(files.ownership);
          return failureOutput(workspace.workspaceId, revalidated);
        }
        if (revalidated.kind === 'unavailable') {
          releaseFileIndexOwnership(files.ownership, { preserveShared: true });
          return failureOutput(workspace.workspaceId, revalidated);
        }
        if (files.pendingIndex !== null) {
          commitFileIndex(files.key, files.pendingIndex, files.ownership);
        }
      }
      return linkedOutput(workspace.workspaceId, resolution.linked, files);
    } catch (error) {
      if (!(error instanceof GitHubRequestError)) throw error;
      return {
        status: 'unavailable',
        workspaceId: workspace.workspaceId,
        reason: reasonForGitHubFailure(error.failure, 'files'),
        pullRequest: null,
        truncated: false,
        files: [],
      };
    }
  });

export const getHostedWorkspacePullRequestFile = protectedProcedure
  .input(getHostedWorkspacePullRequestFileInput)
  .output(getHostedWorkspacePullRequestFileOutput)
  .query(async ({ input, ctx }) => {
    const workspace = await getAuthorizedHostedWorkspace(ctx, input);
    const resolution = await resolveLinkedPullRequest(ctx, workspace);
    if (resolution.kind !== 'linked') {
      return fileFailureOutput(input.path, failureOutput(workspace.workspaceId, resolution));
    }
    const headSha = resolution.linked.output.headSha;
    if (headSha.toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
      return {
        status: 'stale' as const,
        path: input.path,
        reason: null,
        omissionReason: null,
        headSha,
        patch: null,
      };
    }
    let lookup: PullRequestFileLookup;
    try {
      lookup = await findPullRequestFileLookup(resolution.linked.target, headSha, input.path);
    } catch (error) {
      if (!(error instanceof GitHubRequestError)) throw error;
      return {
        status: 'unavailable' as const,
        path: input.path,
        reason: reasonForGitHubFailure(error.failure, 'files'),
        omissionReason: null,
        headSha: null,
        patch: null,
      };
    }
    if (lookup.needsRevalidation) {
      const revalidated = await revalidateLinkedPullRequest(resolution.linked);
      if (revalidated.kind === 'moved') {
        deleteFileIndex(lookup.key);
        releaseFileIndexOwnership(lookup.ownership);
        return {
          status: 'stale' as const,
          path: input.path,
          reason: null,
          omissionReason: null,
          headSha: revalidated.headSha,
          patch: null,
        };
      }
      if (revalidated.kind === 'unverified') {
        deleteFileIndex(lookup.key);
        releaseFileIndexOwnership(lookup.ownership);
        return fileFailureOutput(input.path, failureOutput(workspace.workspaceId, revalidated));
      }
      if (revalidated.kind === 'unavailable') {
        releaseFileIndexOwnership(lookup.ownership, { preserveShared: true });
        return fileFailureOutput(input.path, failureOutput(workspace.workspaceId, revalidated));
      }
      if (lookup.pendingIndex !== null) {
        commitFileIndex(lookup.key, lookup.pendingIndex, lookup.ownership);
      }
    }
    const file = lookup.file;
    if (file === null) {
      return {
        status: 'not_listed' as const,
        path: input.path,
        reason: null,
        omissionReason: null,
        headSha,
        patch: null,
      };
    }
    if (file.patch === undefined || file.patch.length === 0) {
      return {
        status: 'omitted' as const,
        path: input.path,
        reason: null,
        omissionReason: 'provider_omitted' as const,
        headSha,
        patch: null,
      };
    }
    return {
      status: 'available' as const,
      path: input.path,
      reason: null,
      omissionReason: null,
      headSha,
      patch: file.patch,
    };
  });
