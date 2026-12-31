import { isDefaultSessionTitle } from '@kilocode/session-ingest-contracts';

/** Internal creation titles are placeholders, not user-facing chat names. */
export function getChatDisplayTitle(title: string | null | undefined): string {
  const trimmed = title?.trim();
  return trimmed && !isDefaultSessionTitle(trimmed) ? trimmed : 'New chat';
}
