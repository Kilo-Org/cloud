import { isSearchableDisplayName } from '@kilocode/uts-contracts';

export const MAX_SELF_SERVE_DISPLAY_NAME_LENGTH = 100;

type DisplayNameValidationError = 'required' | 'tooLong' | 'containsAt' | 'invalid';

type DisplayNameValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: DisplayNameValidationError };

export const DISPLAY_NAME_ERROR_KEYS = {
  required: 'profile.editProfile.displayNameRequired',
  tooLong: 'profile.editProfile.displayNameTooLong',
  containsAt: 'profile.editProfile.displayNameAtSign',
  invalid: 'profile.editProfile.displayNameInvalid',
} as const satisfies Record<DisplayNameValidationError, string>;

/**
 * Mirrors the web editor's display-name rules in the same order: required after
 * trimming, the self-serve length limit, no email marker (@ or full-width ＠),
 * then the shared searchable-name rule plus at least one Unicode letter or
 * number. The trimmed value is returned when it passes.
 */
export function validateEditableDisplayName(value: string): DisplayNameValidationResult {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'required' };
  }
  if (trimmed.length > MAX_SELF_SERVE_DISPLAY_NAME_LENGTH) {
    return { ok: false, error: 'tooLong' };
  }
  if (/[@＠]/u.test(trimmed)) {
    return { ok: false, error: 'containsAt' };
  }
  if (!isSearchableDisplayName(trimmed) || !/[\p{L}\p{N}]/u.test(trimmed)) {
    return { ok: false, error: 'invalid' };
  }
  return { ok: true, value: trimmed };
}

/** The submitted display name: absent when untouched, otherwise the trimmed edit. */
export function submittedDisplayName(value: string, initial: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === initial.trim()) {
    return undefined;
  }
  return trimmed;
}
