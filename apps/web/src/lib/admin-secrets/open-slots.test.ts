import { describe, expect, it } from '@jest/globals';
import { pruneSettledSlots, settledRequestIds } from './open-slots';

const slot = (slotToken: string) => ({ slotToken, expiresAt: 1_000 });

describe('pruneSettledSlots', () => {
  it('drops slots whose request was revoked or expired and keeps live ones', () => {
    const slots = { revoked: slot('a'), expired: slot('b'), live: slot('c') };
    const settled = settledRequestIds([
      { id: 'revoked', status: 'rejected' },
      { id: 'expired', status: 'expired' },
      { id: 'live', status: 'approved_awaiting_write' },
    ]);
    expect(pruneSettledSlots(slots, settled)).toEqual({ live: slot('c') });
  });

  it('keeps a slot whose request is not on the loaded page', () => {
    const slots = { unloaded: slot('a'), revoked: slot('b') };
    const settled = settledRequestIds([{ id: 'revoked', status: 'rejected' }]);
    expect(pruneSettledSlots(slots, settled)).toEqual({ unloaded: slot('a') });
  });

  it('returns the same object when no cached slot settled', () => {
    const slots = { live: slot('a') };
    const settled = settledRequestIds([
      { id: 'live', status: 'approved_awaiting_write' },
      { id: 'other', status: 'rejected' },
    ]);
    expect(pruneSettledSlots(slots, settled)).toBe(slots);
  });
});
