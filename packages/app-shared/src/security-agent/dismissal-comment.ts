// GitHub limits Dependabot's dismissed_comment to 280 characters.
export const MAX_DISMISS_COMMENT_LENGTH = 280;

export function truncateDismissComment(comment: string): string;
export function truncateDismissComment(comment: string | undefined): string | undefined;
export function truncateDismissComment(comment: string | undefined): string | undefined {
  if (comment === undefined || comment.length <= MAX_DISMISS_COMMENT_LENGTH) return comment;
  return `${comment.slice(0, MAX_DISMISS_COMMENT_LENGTH - 1)}…`;
}
