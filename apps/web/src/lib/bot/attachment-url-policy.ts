/**
 * Refusal raised when an attachment URL or response violates the platform's
 * security policy (disallowed host/protocol, disallowed redirect, or
 * disallowed content type). Callers must fail closed and never fall back to
 * an unvalidated adapter fetch when this error is raised.
 */
export class AttachmentUrlPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentUrlPolicyError';
  }
}

export function isDisallowedAttachmentContentType(contentType: string | null): boolean {
  const mediaType = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    mediaType === 'text/html' ||
    mediaType === 'application/json' ||
    mediaType === 'text/json' ||
    mediaType.endsWith('+json')
  );
}
