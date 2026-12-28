import { describe, expect, it } from '@jest/globals';
import {
  missingSupportReasonRequirements,
  missingSupportRequestRequirements,
} from './request-requirements';

describe('missingSupportRequestRequirements', () => {
  it('lists every missing field', () => {
    expect(
      missingSupportRequestRequirements({
        organizationId: '',
        reason: 'debugging',
        durationError: 'Enter a whole number of minutes greater than 0',
      })
    ).toEqual([
      'Select an organization',
      'Reason needs at least 10 characters (9/10)',
      'Enter a whole number of minutes greater than 0',
    ]);
  });

  it('counts the trimmed reason', () => {
    expect(
      missingSupportRequestRequirements({ organizationId: 'org', reason: '   short   ' })
    ).toEqual(['Reason needs at least 10 characters (5/10)']);
  });

  it('reports over-length and email-containing reasons', () => {
    expect(
      missingSupportRequestRequirements({
        organizationId: 'org',
        reason: 'a'.repeat(2001),
      })
    ).toEqual(['Reason must be at most 2000 characters']);
    expect(
      missingSupportRequestRequirements({
        organizationId: 'org',
        reason: 'Contact user@example.com about billing',
      })
    ).toEqual(['Reason must not contain email addresses']);
  });

  it('reports reason requirements on their own for reuse outside requests', () => {
    expect(missingSupportReasonRequirements('   short   ')).toEqual([
      'Reason needs at least 10 characters (5/10)',
    ]);
    expect(missingSupportReasonRequirements('a'.repeat(2001))).toEqual([
      'Reason must be at most 2000 characters',
    ]);
    expect(missingSupportReasonRequirements('Contact user@example.com about billing')).toEqual([
      'Reason must not contain email addresses',
    ]);
    expect(missingSupportReasonRequirements('Investigating a billing ticket')).toEqual([]);
  });

  it('returns nothing when the request is complete', () => {
    expect(
      missingSupportRequestRequirements({
        organizationId: 'org',
        reason: 'Investigating a billing ticket',
      })
    ).toEqual([]);
  });
});
