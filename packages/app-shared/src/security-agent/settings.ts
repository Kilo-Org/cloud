import * as z from 'zod';

export const PERSONAL_SECURITY_SCOPE = 'personal';

export function isPersonalSecurityScope(scope: string): boolean {
  return scope === PERSONAL_SECURITY_SCOPE;
}

// `T` stands in for the platform-specific security-agent config shape
// (web's DB-backed config / mobile's tRPC-derived config) — both are plain
// records of scalars and arrays, which is all this comparison needs.
export function isSecurityConfigPatchDirty<T extends Record<string, unknown>>(
  config: Partial<T>,
  patch: Partial<T>
): boolean {
  return Object.entries(patch).some(([key, next]) => {
    const current = config[key as keyof T];
    if (Object.is(next, current)) {
      return false;
    }
    if (Array.isArray(next) && Array.isArray(current)) {
      if (next.length !== current.length) {
        return true;
      }
      if (next.length === 0) {
        return false;
      }
      const currentSet = new Set(current);
      return next.some(value => !currentSet.has(value));
    }
    return !Object.is(next, current);
  });
}

type SecurityRepository = { id: number };

export type SecurityRepositoryScopeConfig = {
  repositorySelectionMode: 'all' | 'selected';
  selectedRepositoryIds: readonly number[];
};

export function getSecurityRepositoriesInScope<T extends SecurityRepository>(
  repositories: readonly T[],
  config: SecurityRepositoryScopeConfig | undefined
): T[] {
  if (!config || config.repositorySelectionMode === 'all') {
    return [...repositories];
  }
  const selectedIds = new Set(config.selectedRepositoryIds);
  return repositories.filter(repository => selectedIds.has(repository.id));
}

/**
 * Pure classification of a settings screen's local edits against the loaded
 * config. `dirty-invalid` covers edits that fail screen-specific validation
 * (e.g. an empty repository selection, an out-of-range SLA day count) — the
 * screen supplies `valid` since only it knows its own validation rule.
 */
export type SettingsDirtyState = 'clean' | 'dirty-valid' | 'dirty-invalid';

export const MIN_SLA_DAYS = 1;
export const MAX_SLA_DAYS = 365;

/** Canonical whole-day SLA bound shared by API, stored config, and UI layers. */
export const SlaDayCountSchema = z.number().int().min(MIN_SLA_DAYS).max(MAX_SLA_DAYS);

/** Canonical Security Agent analysis depth modes shared by API, worker, web, and mobile. */
export const ANALYSIS_MODES = ['auto', 'shallow', 'deep'] as const;
export const AnalysisModeSchema = z.enum(ANALYSIS_MODES);
export type AnalysisMode = z.infer<typeof AnalysisModeSchema>;

export function isValidDayCount(value: number): boolean {
  return SlaDayCountSchema.safeParse(value).success;
}

export function getSettingsDirtyState<T extends Record<string, unknown>>(
  config: Partial<T>,
  patch: Partial<T>,
  valid: boolean
): SettingsDirtyState {
  if (!isSecurityConfigPatchDirty(config, patch)) {
    return 'clean';
  }
  return valid ? 'dirty-valid' : 'dirty-invalid';
}

export type SettingsBackGuardOption = 'save' | 'discard' | 'keep-editing';

/**
 * Which buttons a back-navigation confirmation alert should offer. A clean
 * screen returns no options — callers should let navigation proceed with no
 * alert at all. A dirty-invalid screen omits "save": there is nothing valid
 * to persist, so the user can only discard or keep editing.
 */
export function getSettingsBackGuardOptions(
  dirtyState: SettingsDirtyState
): SettingsBackGuardOption[] {
  if (dirtyState === 'clean') {
    return [];
  }
  if (dirtyState === 'dirty-invalid') {
    return ['discard', 'keep-editing'];
  }
  return ['save', 'discard', 'keep-editing'];
}
