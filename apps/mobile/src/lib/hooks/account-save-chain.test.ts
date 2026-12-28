import { afterEach, describe, expect, it } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { AccountChangedError, chainAccountSave } from './account-save-chain';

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
