import { createContext, useContext } from 'react';

/**
 * Marks a transcript subtree as rendering content from a public share link.
 * Inside an untrusted transcript, authenticated lookups (attachment presigning,
 * tool-summary translation, and viewer-owned attachment caches) must stay off.
 */
export const UntrustedTranscriptContext = createContext(false);

/** True while rendering inside an untrusted public transcript. */
export function useIsUntrustedTranscript(): boolean {
  return useContext(UntrustedTranscriptContext);
}
