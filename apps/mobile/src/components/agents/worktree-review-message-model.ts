import {
  type ParsedWorktreeReview,
  parseWorktreeReviewMessage,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

export { parseWorktreeReviewMessage };

type WorktreeReviewFileGroup = {
  path: string;
  comments: WorktreeReviewComment[];
};

export function groupWorktreeReviewComments(
  comments: readonly WorktreeReviewComment[]
): WorktreeReviewFileGroup[] {
  const groups: WorktreeReviewFileGroup[] = [];
  const indexByPath = new Map<string, number>();
  for (const comment of comments) {
    const path = comment.anchor.path;
    const index = indexByPath.get(path);
    if (index === undefined) {
      indexByPath.set(path, groups.length);
      groups.push({ path, comments: [comment] });
    } else {
      const group = groups[index];
      if (group) {
        group.comments.push(comment);
      }
    }
  }
  return groups;
}

export function getWorktreeReviewStats(review: ParsedWorktreeReview) {
  return {
    fileCount: new Set(review.comments.map(comment => comment.anchor.path)).size,
    commentCount: review.comments.length,
  };
}

export function getWorktreeReviewQuoteText(comment: WorktreeReviewComment): string {
  return comment.anchor.quote.lines.map(line => line.text.trimEnd()).join('\n');
}
