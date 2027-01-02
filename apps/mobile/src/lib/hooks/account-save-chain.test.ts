import { afterEach, describe, expect, it } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { AccountChangedError, chainAccountSave, coalesceAccountSave } from './account-save-chain';

afterEach(() => {
  setSignOutActive(false);
});

/** One save that holds the key's queue until the test releases it. */
function heldSave(key: string, sent: string[]) {
  const gate = Promise.withResolvers<undefined>();
  const saving = chainAccountSave(key, async () => {
    sent.push('first');
    await gate.promise;
  });
  return {
    release: async () => {
      gate.resolve(undefined);
      await saving;
    },
  };
}

describe('chainAccountSave', () => {
  it.each([
    ['an account switch', bumpAuthEpoch],
    [
      'a sign-out',
      () => {
        setSignOutActive(true);
      },
    ],
  ])('never sends a save still queued at %s', async (_boundary, cross) => {
    const sent: string[] = [];
    const first = heldSave('settings', sent);
    const second = chainAccountSave('settings', async () => {
      sent.push('second');
      await Promise.resolve();
    });

    cross();
    const refused = expect(second).rejects.toBeInstanceOf(AccountChangedError);
    await first.release();
    await refused;

    expect(sent).toEqual(['first']);
  });

  it('sends queued saves in order for one account', async () => {
    const sent: string[] = [];
    const first = heldSave('settings', sent);
    const second = chainAccountSave('settings', async () => {
      await Promise.resolve();
      sent.push('second');
      return 'saved';
    });
    await first.release();

    await expect(second).resolves.toBe('saved');
    expect(sent).toEqual(['first', 'second']);
  });
});

/** One coalesced save that holds the key's queue until the test releases it. */
function heldCoalescedSave(key: string, sent: string[]) {
  const gate = Promise.withResolvers<undefined>();
  const saving = coalesceAccountSave(key, async () => {
    sent.push('first');
    await gate.promise;
    return 'first';
  });
  return {
    release: async () => {
      gate.resolve(undefined);
      await saving;
    },
  };
}

describe('coalesceAccountSave', () => {
  it('runs only the active and latest coalesced saves for one account', async () => {
    const sent: string[] = [];
    const first = heldCoalescedSave('coalesced-settings', sent);
    // eslint-disable-next-line typescript-eslint/require-await -- no await needed; return value is the whole point
    const second = coalesceAccountSave('coalesced-settings', async () => {
      sent.push('second');
      return 'second';
    });
    // eslint-disable-next-line typescript-eslint/require-await -- no await needed; return value is the whole point
    const third = coalesceAccountSave('coalesced-settings', async () => {
      sent.push('third');
      return 'third';
    });

    await expect(second).resolves.toEqual({ kind: 'superseded' });
    await first.release();
    await expect(third).resolves.toEqual({ kind: 'completed', value: 'third' });
    expect(sent).toEqual(['first', 'third']);
  });

  it.each([
    ['an account switch', bumpAuthEpoch],
    [
      'a sign-out',
      () => {
        setSignOutActive(true);
      },
    ],
  ])('rejects a coalesced save queued at %s without running it', async (_boundary, cross) => {
    const sent: string[] = [];
    const first = heldCoalescedSave('coalesced-crossing', sent);
    // eslint-disable-next-line typescript-eslint/require-await -- no await needed; return value is the whole point
    const second = coalesceAccountSave('coalesced-crossing', async () => {
      sent.push('second');
      return 'second';
    });
    // eslint-disable-next-line typescript-eslint/require-await -- no await needed; return value is the whole point
    const third = coalesceAccountSave('coalesced-crossing', async () => {
      sent.push('third');
      return 'third';
    });

    await expect(second).resolves.toEqual({ kind: 'superseded' });
    cross();
    const refused = expect(third).rejects.toBeInstanceOf(AccountChangedError);
    await first.release();
    await refused;
    expect(sent).toEqual(['first']);
  });
});
