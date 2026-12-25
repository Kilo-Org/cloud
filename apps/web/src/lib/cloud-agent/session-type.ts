import { KILO_SESSION_ID_PREFIX } from '@kilocode/session-ingest-contracts';

export function isNewSession(sessionId: string): boolean {
  return sessionId.startsWith(KILO_SESSION_ID_PREFIX);
}
