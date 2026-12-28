import {
  createWorktreeReviewAnchorFromPatch,
  serializeWorktreeReview,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';
import { describe, expect, it } from 'vitest';

import {
  getWorktreeReviewQuoteText,
  getWorktreeReviewStats,
  groupWorktreeReviewComments,
  parseWorktreeReviewMessage,
} from './worktree-review-message-model';

const CAPTURE: WorktreeReviewCapture = {
  userId: 'user-one',
  organizationId: undefined,
  workspaceScope: 'worktree:one',
  sourceCloudAgentSessionId: 'workspace_fixture',
  revision: 7,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: {
    baseRef: 'main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
};

const PATCHES: Record<string, string> = {
  'src/app.ts': [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' const d = 5;',
    '',
  ].join('\n'),
  'src/util.ts': [
    'diff --git a/src/util.ts b/src/util.ts',
    '--- a/src/util.ts',
    '+++ b/src/util.ts',
    '@@ -1,2 +1,3 @@',
    ' export const one = 1;',
    '+export const two = 2;',
    ' export const three = 3;',
    '',
  ].join('\n'),
};

function comment({
  id,
  path,
  lineNumber,
  text,
}: {
  id: string;
  path: string;
  lineNumber: number;
  text: string;
}): WorktreeReviewComment {
  const patch = PATCHES[path];
  if (patch === undefined) {
    throw new Error(`Missing fixture patch for ${path}`);
  }
  const anchored = createWorktreeReviewAnchorFromPatch({
    capture: CAPTURE,
    path,
    patch,
    line: { side: 'additions', lineNumber },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return { id, anchor: anchored.value, text };
}

const COMMENTS = [
  { id: 'one', path: 'src/app.ts', lineNumber: 2, text: 'Keep this branch guarded.' },
  { id: 'two', path: 'src/app.ts', lineNumber: 3, text: 'Use the shared helper here.' },
  { id: 'three', path: 'src/util.ts', lineNumber: 2, text: 'Export through the barrel.' },
].map(value => comment(value));

function serializedReview(): string {
  const serialized = serializeWorktreeReview(COMMENTS, { overall: 'Overall feedback' });
  if (!serialized.ok) {
    throw new Error(serialized.error);
  }
  return serialized.value;
}

describe('worktree review message model', () => {
  it('parses a serialized worktree review through the shared parser', () => {
    const parsed = parseWorktreeReviewMessage(serializedReview());
    expect(parsed).not.toBeNull();
    expect(parsed?.overall).toBe('Overall feedback');
    expect(parsed?.comments.map(item => item.id)).toEqual(['one', 'two', 'three']);
  });

  it('returns null for ordinary, malformed, and unrelated prompts', () => {
    expect(parseWorktreeReviewMessage('Please review this diff.')).toBeNull();
    expect(parseWorktreeReviewMessage('')).toBeNull();
    expect(parseWorktreeReviewMessage('{not json')).toBeNull();
    const valid = serializedReview();
    expect(parseWorktreeReviewMessage(valid.slice(0, -2))).toBeNull();
  });

  it('counts unique files and comments and groups comments by path in order', () => {
    const parsed = parseWorktreeReviewMessage(serializedReview());
    if (parsed === null) {
      throw new Error('Expected a parsed review.');
    }
    expect(getWorktreeReviewStats(parsed)).toEqual({ fileCount: 2, commentCount: 3 });
    const groups = groupWorktreeReviewComments(parsed.comments);
    expect(groups.map(group => group.path)).toEqual(['src/app.ts', 'src/util.ts']);
    expect(groups[0]?.comments.map(item => item.id)).toEqual(['one', 'two']);
    expect(groups[1]?.comments.map(item => item.id)).toEqual(['three']);
  });

  it('joins quote lines without their trailing newlines', () => {
    expect(getWorktreeReviewQuoteText(COMMENTS[0] as WorktreeReviewComment)).toBe('const b = 3;');
  });
});
