/**
 * Pure view-model helpers for the profile Environment variables screen.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-variables-model.test.ts`. The screen owns rendering and
 * network calls; this module owns the masked/visible row shape, the client-side
 * validation that runs before a `setVar`, and the local list update a saved
 * edit applies.
 */

import {
  cleanVariableKey,
  isReservedVariableKey,
  VARIABLE_KEY_MAX_LENGTH,
} from '@/lib/agent-profile-forms';

/** The fields of a variable the screen reads. Structural, so a test needs no tRPC type. */
export type ProfileVarSource = Readonly<{
  key: string;
  value: string;
  isSecret: boolean;
  /** `network` marks a network secret. It is not an environment variable, so it has no env row. */
  delivery?: 'env' | 'network';
  /** Domain policy of a network secret; absent on environment variables. */
  allowedHosts?: readonly string[] | null;
  locations?: readonly string[] | null;
}>;

/** One environment-variable row as the screen renders it. */
export type VariableRow = Readonly<{
  key: string;
  /** The value the server returned. A secret arrives already masked as `***`. */
  value: string;
  isSecret: boolean;
  /** What the row shows while hidden: a dot run for a secret, the value otherwise. */
  maskedValue: string;
}>;

/** The dot run a hidden secret renders instead of its value. */
export const SECRET_MASK = '••••••';

/**
 * Render rows from the profile's variables. A secret is masked by default: the
 * server only ever sends `***` for one, so a row the user just saved — whose
 * value is still local — is the only place a secret value can be revealed.
 * Network secrets are left out: commands never read their value, and saving one
 * as an environment variable is refused by the server.
 */
export function variableRows(vars: readonly ProfileVarSource[]): VariableRow[] {
  return vars
    .filter(v => v.delivery !== 'network')
    .map(v => ({
      key: v.key,
      value: v.value,
      isSecret: v.isSecret,
      maskedValue: v.isSecret ? SECRET_MASK : v.value,
    }));
}

export type VariableInputError = 'empty' | 'too-long' | 'duplicate' | 'reserved' | 'value-required';

/** Options the caller's surface adds to the shared key rules. */
export type VariableInputRules = Readonly<{
  /**
   * Refuse a blank value. The profile Variables screen sets it: an empty field
   * there offers the reader nothing to save. The new-session draft editor
   * leaves it off, because prepare-session accepts an empty value and the web
   * editor saves `KEY=` too.
   */
  requireValue?: boolean;
  /**
   * Refuse a key the sandbox runtime owns. A stored key keeps saving: the
   * package applies the rule when a profile stores a key for the first time, so
   * an edit of an older row must not be blocked here.
   */
  newKey?: boolean;
}>;

/**
 * Validate the edited variable before a save. Measures the key the save will
 * store, because the form adds a leading `_` to a digit-initial key, and the
 * server bound applies to what it stores. When `requireValue` is set, a blank
 * value is refused too. `takenKeys` are the
 * profile's stored keys: the server upserts on `(profile_id, key)` with the
 * cleaned key the form sends, so a new key that normalizes onto an existing one
 * would silently replace that variable. `newKey` (on by default) also applies
 * the reserved-name rule. Returns an error code, or `null` when valid.
 */
export function validateVariableInput(
  input: Readonly<{ key: string; value: string }>,
  takenKeys: readonly string[] = [],
  rules: VariableInputRules = {}
): VariableInputError | null {
  const key = input.key.trim();
  if (key.length === 0) {
    return 'empty';
  }
  if (savedVariableKey(key).length > VARIABLE_KEY_MAX_LENGTH) {
    return 'too-long';
  }
  if (takenKeys.includes(cleanVariableKey(key))) {
    return 'duplicate';
  }
  if (rules.newKey !== false && isReservedVariableKey(savedVariableKey(key))) {
    return 'reserved';
  }
  if (rules.requireValue === true && input.value.trim().length === 0) {
    return 'value-required';
  }
  return null;
}

/**
 * The key the server stores for what was typed: upper case, with everything
 * outside `A-Z0-9_` replaced by `_`. The form saves this value and shows it, so
 * the saved row never differs from the key the reader saw.
 */
export function savedVariableKey(typed: string): string {
  return cleanVariableKey(typed.trim());
}

/**
 * The key a save will store, when that differs from what was typed; `null` when
 * the typed key saves unchanged or the field is blank. The form renders this
 * under the key field, so a normalization is never silent.
 */
export function variableKeyPreview(typed: string): string | null {
  const trimmed = typed.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const saved = savedVariableKey(trimmed);
  return saved === trimmed ? null : saved;
}

/** A saved environment variable, as the screen sends it to `setVar`. */
export type VariableEdit = Readonly<{ key: string; value: string; isSecret: boolean }>;

/**
 * Apply a saved edit to the local list: replace the row with the same key, or
 * append a new one, and keep the key order the `get` query returns. Callers
 * that edit an in-memory draft (the session draft editor) apply it there; the
 * profile Variables screen reads the query cache the invalidation refetches.
 */
export function applyVariableEdit(
  vars: readonly ProfileVarSource[],
  edit: VariableEdit
): ProfileVarSource[] {
  const exists = vars.some(v => v.key === edit.key);
  const next = exists
    ? vars.map(v => (v.key === edit.key ? { ...v, value: edit.value, isSecret: edit.isSecret } : v))
    : [...vars, { key: edit.key, value: edit.value, isSecret: edit.isSecret }];
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; map/spread already copies so nothing shared is mutated
  return next.sort(compareVariableKeys);
}

function compareVariableKeys(a: ProfileVarSource, b: ProfileVarSource): number {
  if (a.key < b.key) {
    return -1;
  }
  if (a.key > b.key) {
    return 1;
  }
  return 0;
}
