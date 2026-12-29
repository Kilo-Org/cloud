import { isValidDomain, normalizeCompanyDomain } from '@kilocode/app-shared/organizations';

/** The result of checking a typed company domain against the stored value. */
export type CompanyDomainDraftState =
  | Readonly<{ kind: 'invalid' }>
  | Readonly<{ kind: 'unchanged'; value: string | null }>
  | Readonly<{ kind: 'changed'; value: string | null }>;

/** The row's display state while the membership payload settles or fails. */
export type CompanyDomainRowState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error'; offline: boolean }>
  | Readonly<{ kind: 'value'; domain: string | null }>;

/**
 * Normalizes and validates a company-domain draft. Empty input normalizes to
 * null (clearing a stored domain), while an invalid non-empty hostname is
 * rejected before any save can run.
 */
export function validateCompanyDomainDraft(
  input: string,
  storedDomain: string | null
): CompanyDomainDraftState {
  const normalized = normalizeCompanyDomain(input);
  if (normalized !== null && !isValidDomain(normalized)) {
    return { kind: 'invalid' };
  }
  if (normalized === storedDomain) {
    return { kind: 'unchanged', value: normalized };
  }
  return { kind: 'changed', value: normalized };
}

/** Whether the draft can be committed right now. */
export function canSaveCompanyDomainDraft(
  draft: CompanyDomainDraftState,
  { planEnded, pending }: Readonly<{ planEnded: boolean; pending: boolean }>
): boolean {
  return draft.kind === 'changed' && !planEnded && !pending;
}

/** Clearing posts null, only when a stored domain exists on an active plan. */
export function canClearCompanyDomain(
  storedDomain: string | null,
  { planEnded, pending }: Readonly<{ planEnded: boolean; pending: boolean }>
): boolean {
  return storedDomain !== null && !planEnded && !pending;
}

/** Maps the membership read into the hub row's display state. */
export function getCompanyDomainRowState({
  data,
  unavailable,
  offline,
}: Readonly<{
  data: Readonly<{ company_domain?: string | null }> | undefined;
  unavailable: boolean;
  offline: boolean;
}>): CompanyDomainRowState {
  if (data !== undefined) {
    return { kind: 'value', domain: data.company_domain ?? null };
  }
  if (unavailable) {
    return { kind: 'error', offline };
  }
  return { kind: 'loading' };
}
