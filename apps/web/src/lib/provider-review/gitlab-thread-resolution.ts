/**
 * GitLab support for resolving Kilo's own fixed review threads.
 *
 * The integration credential is the project access token the Code Reviewer
 * already uses to publish notes, never the connecting user's OAuth token. A
 * candidate is a discussion whose single root note was authored by that token's
 * user, is resolvable, unresolved, anchored to the prior reviewed diff head and
 * still on the merge request.
 */
import 'server-only';

import { z } from 'zod';
import {
  fetchGitLabMergeBaseSha,
  fetchGitLabMergeRequest,
  fetchGitLabUser,
  type GitLabMergeRequestDetail,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { requestGitLabJson } from './gitlab-http';
import type { CodeReviewThreadResolutionCandidate } from '@kilocode/db/schema-types';

const MAX_DISCUSSION_PAGES = 5;
const PER_PAGE = 100;
const MAX_CHANGED_PATHS = 400;

const noteSchema = z.object({
  id: z.number(),
  body: z.string().optional(),
  author: z.object({ id: z.number(), username: z.string() }).nullable().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  system: z.boolean().optional(),
  resolvable: z.boolean().optional(),
  resolved: z.boolean().optional(),
  position: z
    .object({
      base_sha: z.string(),
      start_sha: z.string(),
      head_sha: z.string(),
      old_path: z.string(),
      new_path: z.string(),
      old_line: z.number().nullable().optional(),
      new_line: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const discussionSchema = z.object({
  id: z.string().min(1),
  individual_note: z.boolean().optional(),
  notes: z.array(noteSchema),
});

const compareSchema = z.object({
  diffs: z
    .array(
      z.object({
        old_path: z.string().optional(),
        new_path: z.string().optional(),
      })
    )
    .optional(),
  // GitLab omits diffs for a very large comparison and reports overflow.
  overflow: z.boolean().optional(),
});

type ParsedDiscussion = z.infer<typeof discussionSchema>;
type ParsedNote = z.infer<typeof noteSchema>;

export type GitLabThreadResolutionState = {
  state: string;
  headSha: string;
  tokenUserId: number;
  discussions: Map<string, ParsedDiscussion>;
  truncated: boolean;
};

function projectSegment(projectPath: string): string {
  return encodeURIComponent(projectPath);
}

async function readDiscussions(
  access: { accessToken: string; instanceUrl: string },
  projectPath: string,
  mrIid: number
): Promise<{ discussions: ParsedDiscussion[]; truncated: boolean }> {
  const discussions: ParsedDiscussion[] = [];

  for (let page = 1; page <= MAX_DISCUSSION_PAGES; page += 1) {
    const raw = await requestGitLabJson<unknown>(
      access,
      `/api/v4/projects/${projectSegment(projectPath)}/merge_requests/${mrIid}/discussions`,
      { query: { per_page: PER_PAGE, page } }
    );
    const parsed = z.array(discussionSchema).safeParse(raw);
    if (!parsed.success) throw new Error('GitLab returned an invalid discussion list');
    discussions.push(...parsed.data);
    if (parsed.data.length < PER_PAGE) return { discussions, truncated: false };
  }

  return { discussions, truncated: true };
}

/** Read the state a resolution decision needs. A throw means no write. */
export async function readGitLabThreadResolutionState(params: {
  accessToken: string;
  instanceUrl: string;
  projectPath: string;
  mrIid: number;
}): Promise<GitLabThreadResolutionState> {
  const access = {
    accessToken: params.accessToken,
    instanceUrl: params.instanceUrl,
  };
  const [mr, user, discussionRead] = await Promise.all([
    fetchGitLabMergeRequest({
      accessToken: params.accessToken,
      projectId: params.projectPath,
      mrIid: params.mrIid,
      instanceUrl: params.instanceUrl,
    }),
    fetchGitLabUser(params.accessToken, params.instanceUrl),
    readDiscussions(access, params.projectPath, params.mrIid),
  ]);

  return {
    state: mr.state,
    headSha: mr.sha,
    tokenUserId: user.id,
    discussions: new Map(discussionRead.discussions.map(item => [item.id, item])),
    truncated: discussionRead.truncated,
  };
}

function isRootNote(note: ParsedNote | undefined): note is ParsedNote & {
  position: NonNullable<ParsedNote['position']>;
  author: NonNullable<ParsedNote['author']>;
  updated_at: string;
} {
  return !!note?.position && !!note.author && !!note.updated_at && note.system !== true;
}

/**
 * Build the bounded candidate list for one attempt: one unresolved, un-replied
 * discussion per prior Kilo note. Every note anchored before the current head
 * is eligible, including notes from earlier reviews whose finding survived an
 * intermediate push. Each candidate keeps the diff head it was written at, so
 * its fix evidence is compared against that original diff.
 */
export function selectGitLabCandidates(params: {
  state: GitLabThreadResolutionState;
  currentHeadSha: string;
  maxCandidates: number;
}): CodeReviewThreadResolutionCandidate[] {
  const candidates: CodeReviewThreadResolutionCandidate[] = [];

  for (const discussion of params.state.discussions.values()) {
    if (candidates.length >= params.maxCandidates) break;
    if (discussion.individual_note === true) continue;
    // The root plus any reply means a person or another reviewer joined the
    // thread; leave it open.
    if (discussion.notes.length !== 1) continue;

    const note = discussion.notes[0];
    if (!isRootNote(note)) continue;
    if (note.author.id !== params.state.tokenUserId) continue;
    if (note.resolvable !== true || note.resolved === true) continue;
    // A note anchored at the current head belongs to a concurrent run.
    if (note.position.head_sha === params.currentHeadSha) continue;

    candidates.push({
      threadId: discussion.id,
      rootCommentId: String(note.id),
      path: note.position.new_path || note.position.old_path,
      line: note.position.new_line ?? note.position.old_line ?? null,
      issueExcerpt:
        (note.body ?? '')
          .split('\n')
          .find(line => line.trim().length > 0)
          ?.trim()
          .slice(0, 240) ?? '',
      rootUpdatedAt: note.updated_at,
      reviewedHeadSha: note.position.head_sha,
    });
  }

  return candidates;
}

/** Changed paths between two pinned commits, or null when unverifiable. */
export async function readGitLabChangedPaths(params: {
  accessToken: string;
  instanceUrl: string;
  projectPath: string;
  baseSha: string;
  headSha: string;
}): Promise<Set<string> | null> {
  try {
    // A force-pushed branch has no ancestor path from the reviewed head to the
    // current head. Leave the thread open instead of rebuilding an exact-commit
    // diff from two unrelated commits.
    const mergeBase = await fetchGitLabMergeBaseSha({
      accessToken: params.accessToken,
      instanceUrl: params.instanceUrl,
      projectPath: params.projectPath,
      fromSha: params.baseSha,
      toSha: params.headSha,
    });
    if (mergeBase !== params.baseSha) return null;

    const raw = await requestGitLabJson<unknown>(
      { accessToken: params.accessToken, instanceUrl: params.instanceUrl },
      `/api/v4/projects/${projectSegment(params.projectPath)}/repository/compare`,
      { query: { from: params.baseSha, to: params.headSha, straight: true } }
    );
    const parsed = compareSchema.safeParse(raw);
    if (!parsed.success || parsed.data.overflow === true) return null;

    const paths = new Set<string>();
    for (const diff of parsed.data.diffs ?? []) {
      if (diff.old_path) paths.add(diff.old_path);
      if (diff.new_path) paths.add(diff.new_path);
    }
    return paths.size > MAX_CHANGED_PATHS ? null : paths;
  } catch {
    return null;
  }
}

export type GitLabThreadRecheck =
  | { ok: true; threadId: string; rootCommentId: string }
  | { ok: false; reason: string };

/** Read the merge request state a candidate recheck fences against. */
export function readGitLabThreadResolutionMrState(params: {
  accessToken: string;
  instanceUrl: string;
  projectPath: string;
  mrIid: number;
}): Promise<GitLabMergeRequestDetail> {
  return fetchGitLabMergeRequest({
    accessToken: params.accessToken,
    projectId: params.projectPath,
    mrIid: params.mrIid,
    instanceUrl: params.instanceUrl,
  });
}

/**
 * Recheck one candidate immediately before its write: open merge request at the
 * pinned head, unresolved un-replied discussion, unchanged root owned by the
 * integration token.
 */
export async function recheckGitLabCandidate(params: {
  accessToken: string;
  instanceUrl: string;
  projectPath: string;
  mrIid: number;
  pinnedHeadSha: string;
  tokenUserId: number;
  candidate: CodeReviewThreadResolutionCandidate;
  /** Shared MR read for a batch; a value or an in-flight promise. */
  mrState?: GitLabMergeRequestDetail | Promise<GitLabMergeRequestDetail>;
}): Promise<GitLabThreadRecheck> {
  const access = {
    accessToken: params.accessToken,
    instanceUrl: params.instanceUrl,
  };
  const [mrResult, discussionResult] = await Promise.allSettled([
    params.mrState ??
      fetchGitLabMergeRequest({
        accessToken: params.accessToken,
        projectId: params.projectPath,
        mrIid: params.mrIid,
        instanceUrl: params.instanceUrl,
      }),
    requestGitLabJson<unknown>(
      access,
      `/api/v4/projects/${projectSegment(params.projectPath)}/merge_requests/${params.mrIid}/discussions/${encodeURIComponent(params.candidate.threadId)}`
    ),
  ]);
  if (mrResult.status === 'rejected') throw mrResult.reason;
  const mr = mrResult.value;
  if (mr.state !== 'opened') return { ok: false, reason: 'mr_not_open' };
  if (mr.sha !== params.pinnedHeadSha) return { ok: false, reason: 'head_moved' };
  if (discussionResult.status === 'rejected') throw discussionResult.reason;
  const raw = discussionResult.value;
  const parsed = discussionSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'thread_unreadable' };
  if (parsed.data.notes.length !== 1) return { ok: false, reason: 'thread_replied' };

  const note = parsed.data.notes[0];
  if (!isRootNote(note)) return { ok: false, reason: 'thread_missing' };
  if (note.resolved === true) return { ok: false, reason: 'thread_resolved' };
  if (note.resolvable !== true) return { ok: false, reason: 'not_resolvable' };
  if (String(note.id) !== params.candidate.rootCommentId) {
    return { ok: false, reason: 'root_changed' };
  }
  if (note.author.id !== params.tokenUserId) return { ok: false, reason: 'not_token_owned' };
  if (note.updated_at !== params.candidate.rootUpdatedAt) {
    return { ok: false, reason: 'root_edited' };
  }
  const path = note.position.new_path || note.position.old_path;
  if (path !== params.candidate.path) return { ok: false, reason: 'root_moved' };

  return { ok: true, threadId: parsed.data.id, rootCommentId: String(note.id) };
}

/** Resolve one discussion. Throws on refusal or an ambiguous result. */
export async function resolveGitLabThread(params: {
  accessToken: string;
  instanceUrl: string;
  projectPath: string;
  mrIid: number;
  threadId: string;
}): Promise<void> {
  const raw = await requestGitLabJson<unknown>(
    { accessToken: params.accessToken, instanceUrl: params.instanceUrl },
    `/api/v4/projects/${projectSegment(params.projectPath)}/merge_requests/${params.mrIid}/discussions/${encodeURIComponent(params.threadId)}`,
    { method: 'PUT', query: { resolved: true } }
  );
  const parsed = discussionSchema.safeParse(raw);
  const resolved = parsed.success
    ? parsed.data.notes.some(note => note.resolvable === true && note.resolved === true)
    : false;
  if (!resolved) {
    throw new Error('GitLab did not confirm the resolved discussion');
  }
}
