import { afterEach, describe, expect, it } from 'vitest';

import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { readPendingLinkOffer, setPendingLinkOffer } from '@/lib/auth/pending-link-state';

const offer: PendingLinkOffer = {
  token: 'link-token',
  provider: 'github',
  email: 'person@example.com',
  methods: ['google'],
  emailCode: true,
  expiresAt: Date.now() + 15 * 60 * 1000,
};

afterEach(() => {
  setPendingLinkOffer(null);
});

describe('pending link state', () => {
  it('reads the offer back after the screen that set it unmounted', () => {
    setPendingLinkOffer(offer);
    expect(readPendingLinkOffer()).toEqual(offer);
  });

  it('replaces the offer with a newer link', () => {
    setPendingLinkOffer(offer);
    setPendingLinkOffer({ ...offer, token: 'other-token' });

    expect(readPendingLinkOffer()?.token).toBe('other-token');
  });

  it('starts empty', () => {
    expect(readPendingLinkOffer()).toBeNull();
  });
});
