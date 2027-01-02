import { describe, expect, it } from 'vitest';

import { resolvePassword } from './password';

const host = { id: 'host-1', password: 'saved' };

describe('resolvePassword', () => {
  it('sends a password typed in this session over the saved one', () => {
    const prompted = new Map([['host-1', 'typed']]);

    expect(resolvePassword(host, prompted)).toEqual({ source: 'prompted', password: 'typed' });
  });

  it('treats an empty typed password as an override of the saved one', () => {
    const prompted = new Map([['host-1', '']]);

    expect(resolvePassword(host, prompted)).toEqual({ source: 'prompted', password: '' });
  });

  it('sends the saved password when nothing was typed for this host', () => {
    expect(resolvePassword(host, new Map())).toEqual({ source: 'stored', password: 'saved' });
    expect(resolvePassword(host, new Map([['host-2', 'typed']]))).toEqual({
      source: 'stored',
      password: 'saved',
    });
  });

  it('falls back to the saved password when the map entry holds undefined', () => {
    const prompted = new Map<string, string | undefined>([['host-1', undefined]]);

    expect(resolvePassword(host, prompted)).toEqual({ source: 'stored', password: 'saved' });
  });

  it('asks when the host stores no password and none was typed', () => {
    expect(resolvePassword({ id: 'host-1', password: null }, new Map())).toBeNull();
  });
});
