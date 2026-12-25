import { describe, expect, it, vi } from 'vitest';

import { type EntryValueRow, withListEntryValues } from './list-entry-values';

describe('withListEntryValues', () => {
  it('keeps the module listEntryValues when it already provides one', async () => {
    const listEntryValues = vi.fn((): Promise<readonly EntryValueRow[]> =>
      Promise.resolve([{ k: 'entry:a', v: 'one' }])
    );
    const listEntries = vi.fn(() => Promise.resolve([]));
    const getItems = vi.fn(() => Promise.resolve(new Map<string, string>()));

    const kv = withListEntryValues({ listEntryValues, listEntries, getItems });

    await expect(kv.listEntryValues('attention')).resolves.toEqual([{ k: 'entry:a', v: 'one' }]);
    expect(listEntries).not.toHaveBeenCalled();
    expect(getItems).not.toHaveBeenCalled();
  });

  it('builds value rows from the keys-only read and batched value read in key order', async () => {
    const listEntries = vi.fn(() =>
      Promise.resolve([{ k: 'entry:a' }, { k: 'entry:missing' }, { k: 'entry:b' }])
    );
    const getItems = vi.fn(() =>
      Promise.resolve(
        new Map<string, string>([
          ['entry:a', '{"ackedAt":1}'],
          ['entry:b', '{"ackedAt":2}'],
        ])
      )
    );

    const kv = withListEntryValues({ listEntries, getItems });

    await expect(kv.listEntryValues('attention')).resolves.toEqual([
      { k: 'entry:a', v: '{"ackedAt":1}' },
      { k: 'entry:b', v: '{"ackedAt":2}' },
    ]);
    expect(getItems).toHaveBeenCalledWith('attention', ['entry:a', 'entry:missing', 'entry:b']);
  });
});
