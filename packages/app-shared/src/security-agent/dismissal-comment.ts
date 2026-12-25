// GitHub limits Dependabot's dismissed_comment to 280 characters.
export const MAX_DISMISS_COMMENT_LENGTH = 280;

export function truncateDismissComment<T extends string | null | undefined>(
  comment: T
): T extends string ? string : T;
export function truncateDismissComment(
  comment: string | null | undefined
): string | null | undefined {
  if (comment == null || comment.length <= MAX_DISMISS_COMMENT_LENGTH) return comment;
  return `${comment.slice(0, MAX_DISMISS_COMMENT_LENGTH - 1)}…`;
}
