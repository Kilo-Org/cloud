export type UtsEntrySelection = 'legacy' | 'uts';

/**
 * The release side-panel entry. A UTS session always wins. A legacy device-code session stays
 * usable only until the install moves to UTS, so an update never signs an existing user out of
 * the side panel while the stored token is still valid.
 */
export function selectUtsEntry(input: {
  readonly hasLegacyAuth: boolean;
  readonly hasUtsSession: boolean;
}): UtsEntrySelection {
  return !input.hasUtsSession && input.hasLegacyAuth ? 'legacy' : 'uts';
}
