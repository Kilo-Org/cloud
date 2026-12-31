import { describe, expect, it } from 'vitest';

import { resolvePassword } from './password';

const host = { id: 'host-1', password: 'saved' };

describe('resolvePassword', () => {
  it('resolves a password typed in this session over the saved one', () => {
    const prompted = new Map([['host-1', 'typed']]);

    expect(resolvePassword(host, prompted)).toEqual({ source: 'prompted', value: 'typed' });
  });

  it('keeps an empty session override as prompted', () => {
    const prompted = new Map([['host-1', '']]);

    expect(resolvePassword(host, prompted)).toEqual({ source: 'prompted', value: '' });
  });

  it('resolves the saved password when nothing was typed for this host', () => {
    expect(resolvePassword(host, new Map())).toEqual({ source: 'stored', value: 'saved' });
    expect(resolvePassword(host, new Map([['host-2', 'typed']]))).toEqual({
      source: 'stored',
      value: 'saved',
    });
  });

  it('returns null when the host stores no password and none was typed', () => {
    expect(resolvePassword({ id: 'host-1', password: null }, new Map())).toBeNull();
  });
});
