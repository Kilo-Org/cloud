import { describe, expect, it } from '@jest/globals';
import {
  actorsFromRows,
  approverSubs,
  collectRequestActorSubs,
  formatRequestActors,
  formatSecretActor,
} from './request-actors';

const requests = [
  { requesterSub: 'user-1', approver1Sub: 'user-2', approver2Sub: null },
  { requesterSub: 'user-2', approver1Sub: 'user-3', approver2Sub: 'user-2' },
  { requesterSub: 'oauth/google:legacy', approver1Sub: null, approver2Sub: null },
];

describe('collectRequestActorSubs', () => {
  it('collects unique non-null subjects in first-seen order', () => {
    expect(collectRequestActorSubs(requests)).toEqual([
      'user-1',
      'user-2',
      'user-3',
      'oauth/google:legacy',
    ]);
  });

  it('returns an empty list when there are no requests or subjects', () => {
    expect(collectRequestActorSubs([])).toEqual([]);
    expect(
      collectRequestActorSubs([{ requesterSub: '', approver1Sub: null, approver2Sub: null }])
    ).toEqual([]);
  });

  it('collects rejectedBySub, deduplicates it, and ignores null or undefined', () => {
    expect(
      collectRequestActorSubs([
        {
          requesterSub: 'user-1',
          approver1Sub: 'user-2',
          approver2Sub: null,
          rejectedBySub: 'user-6',
        },
        {
          requesterSub: 'user-3',
          approver1Sub: null,
          approver2Sub: 'user-2',
          rejectedBySub: 'user-6',
        },
        { requesterSub: 'user-4', approver1Sub: null, approver2Sub: null, rejectedBySub: null },
        { requesterSub: 'user-5', approver1Sub: null, approver2Sub: null },
      ])
    ).toEqual(['user-1', 'user-2', 'user-6', 'user-3', 'user-4', 'user-5']);
  });
});

describe('approverSubs', () => {
  it('lists both approvers and deduplicates identical subjects', () => {
    expect(
      approverSubs({ requesterSub: 'user-1', approver1Sub: 'user-2', approver2Sub: null })
    ).toEqual(['user-2']);
    expect(
      approverSubs({ requesterSub: 'user-2', approver1Sub: 'user-3', approver2Sub: 'user-2' })
    ).toEqual(['user-3', 'user-2']);
    expect(
      approverSubs({ requesterSub: 'user-1', approver1Sub: 'user-9', approver2Sub: 'user-9' })
    ).toEqual(['user-9']);
  });
});

describe('actorsFromRows', () => {
  it('maps rows by id and coalesces null columns to empty strings', () => {
    expect(
      actorsFromRows([
        { id: 'user-1', email: 'one@example.com', name: 'One' },
        { id: 'user-2', email: null, name: null },
      ])
    ).toEqual({
      'user-1': { email: 'one@example.com', name: 'One' },
      'user-2': { email: '', name: '' },
    });
  });
});

describe('formatSecretActor', () => {
  const actors = {
    'user-1': { email: 'one@example.com', name: 'One Person' },
    'user-2': { email: 'two@example.com', name: 'two@example.com' },
    'user-3': { email: 'three@example.com', name: '' },
    'user-4': { email: '', name: 'Four Person' },
    'user-5': { email: '', name: '' },
  };

  it('shows name and email when both are present and different', () => {
    expect(formatSecretActor('user-1', actors)).toBe('One Person (one@example.com)');
  });

  it('shows only the email when name equals email or is empty', () => {
    expect(formatSecretActor('user-2', actors)).toBe('two@example.com');
    expect(formatSecretActor('user-3', actors)).toBe('three@example.com');
  });

  it('shows only the name when the email is empty', () => {
    expect(formatSecretActor('user-4', actors)).toBe('Four Person');
  });

  it('falls back to the raw subject when missing or empty', () => {
    expect(formatSecretActor('oauth/google:legacy', actors)).toBe('oauth/google:legacy');
    expect(formatSecretActor('user-5', actors)).toBe('user-5');
  });

  it('falls back to the raw subject for prototype-named subjects', () => {
    expect(formatSecretActor('toString', {})).toBe('toString');
    expect(formatSecretActor('constructor', {})).toBe('constructor');
  });
});

describe('formatRequestActors', () => {
  it('always names the requester and names approvers when present', () => {
    const actors = {
      'user-1': { email: 'one@example.com', name: 'One Person' },
      'user-2': { email: 'two@example.com', name: 'Two Person' },
    };
    expect(
      formatRequestActors(
        { requesterSub: 'user-1', approver1Sub: 'user-2', approver2Sub: null },
        actors
      )
    ).toBe('Requested by One Person (one@example.com) · Approved by Two Person (two@example.com)');
  });

  it('omits the approver fragment before any approval and falls back to raw subs', () => {
    expect(
      formatRequestActors(
        { requesterSub: 'oauth/google:legacy', approver1Sub: null, approver2Sub: null },
        {}
      )
    ).toBe('Requested by oauth/google:legacy');
  });
});
