import { createContext, useContext } from 'react';

/**
 * Names the owning root session for tool attachment cache lookups. A null
 * context keeps lookups fail-closed: transcripts without an owning session
 * (public shares, previews, fixtures) never resolve another session's bytes.
 */
export const ToolAttachmentSessionContext = createContext<string | null>(null);

/** The owning root session id around the current part-detail tree, or null. */
export function useToolAttachmentSessionId(): string | null {
  return useContext(ToolAttachmentSessionContext);
}
