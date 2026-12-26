/**
 * The mutation hooks toast `error.message`; surfaces only supply a fallback
 * when the server sent nothing readable.
 */
export function hasUsableMessage(error: unknown): boolean {
  return error instanceof Error && error.message.trim().length > 0;
}
