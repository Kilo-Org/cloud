import { describe, expect, it } from 'vitest';

import {
  canClearCompanyDomain,
  canSaveCompanyDomainDraft,
  getCompanyDomainRowState,
  validateCompanyDomainDraft,
} from './company-domain-model';

describe('validateCompanyDomainDraft', () => {
  it('keeps an unchanged bare domain unsaveable', () => {
    const draft = validateCompanyDomainDraft('  acme.com  ', 'acme.com');

    expect(draft).toEqual({ kind: 'unchanged', value: 'acme.com' });
    expect(canSaveCompanyDomainDraft(draft, { planEnded: false, pending: false })).toBe(false);
  });

  it('treats a full URL that normalizes to the stored domain as unchanged', () => {
    const draft = validateCompanyDomainDraft(
      'https://someone@example.com:8443/about?a=1#top',
      'example.com'
    );

    expect(draft).toEqual({ kind: 'unchanged', value: 'example.com' });
    expect(canSaveCompanyDomainDraft(draft, { planEnded: false, pending: false })).toBe(false);
  });

  it('normalizes a changed domain while preserving Unicode hostnames', () => {
    const draft = validateCompanyDomainDraft(
      'https://münchen.de:8080/about?next=1#contact',
      'acme.com'
    );

    expect(draft).toEqual({ kind: 'changed', value: 'münchen.de' });
    expect(canSaveCompanyDomainDraft(draft, { planEnded: false, pending: false })).toBe(true);
  });

  it('rejects an invalid non-empty domain', () => {
    const draft = validateCompanyDomainDraft('not a domain', 'acme.com');

    expect(draft).toEqual({ kind: 'invalid' });
    expect(canSaveCompanyDomainDraft(draft, { planEnded: false, pending: false })).toBe(false);
  });

  it('treats whitespace as clearing a stored domain', () => {
    const draft = validateCompanyDomainDraft('   ', 'acme.com');

    expect(draft).toEqual({ kind: 'changed', value: null });
    expect(canSaveCompanyDomainDraft(draft, { planEnded: false, pending: false })).toBe(true);
  });

  it('keeps an empty draft unchanged when no domain is stored', () => {
    const draft = validateCompanyDomainDraft('', null);

    expect(draft).toEqual({ kind: 'unchanged', value: null });
    expect(canSaveCompanyDomainDraft(draft, { planEnded: false, pending: false })).toBe(false);
  });

  it('blocks saving while the plan is ended or a mutation is pending', () => {
    const draft = validateCompanyDomainDraft('new.example', 'acme.com');

    expect(canSaveCompanyDomainDraft(draft, { planEnded: true, pending: false })).toBe(false);
    expect(canSaveCompanyDomainDraft(draft, { planEnded: false, pending: true })).toBe(false);
  });
});

describe('canClearCompanyDomain', () => {
  it('allows clearing only when a stored domain exists on an active plan', () => {
    expect(canClearCompanyDomain('acme.com', { planEnded: false, pending: false })).toBe(true);
    expect(canClearCompanyDomain(null, { planEnded: false, pending: false })).toBe(false);
    expect(canClearCompanyDomain('acme.com', { planEnded: true, pending: false })).toBe(false);
    expect(canClearCompanyDomain('acme.com', { planEnded: false, pending: true })).toBe(false);
  });
});

describe('getCompanyDomainRowState', () => {
  it('reports a stored value, loading and offline-aware error states', () => {
    expect(
      getCompanyDomainRowState({
        data: { company_domain: 'acme.com' },
        unavailable: false,
        offline: false,
      })
    ).toEqual({ kind: 'value', domain: 'acme.com' });
    expect(
      getCompanyDomainRowState({
        data: { company_domain: null },
        unavailable: false,
        offline: false,
      })
    ).toEqual({ kind: 'value', domain: null });
    expect(
      getCompanyDomainRowState({ data: undefined, unavailable: false, offline: false })
    ).toEqual({ kind: 'loading' });
    expect(getCompanyDomainRowState({ data: undefined, unavailable: true, offline: true })).toEqual(
      { kind: 'error', offline: true }
    );
    expect(
      getCompanyDomainRowState({ data: undefined, unavailable: true, offline: false })
    ).toEqual({ kind: 'error', offline: false });
  });
});
