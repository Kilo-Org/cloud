import { z } from 'zod';
import { sha256Hex } from './sha256';

export const SESSION_DELETE_ATTEMPT_ID_HEADER = 'x-kilo-session-delete-attempt-id';
const attemptIdSchema = z.uuidv4();

export async function readSessionDeleteAttemptKey(headers: Headers): Promise<string | undefined> {
  const attempt = attemptIdSchema.safeParse(headers.get(SESSION_DELETE_ATTEMPT_ID_HEADER));
  if (attempt.success) return sha256Hex(`${SESSION_DELETE_ATTEMPT_ID_HEADER}:${attempt.data}`);
  return undefined;
}
