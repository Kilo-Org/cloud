import { describe, expect, it } from 'vitest';
import { parseRelayEnvironments } from '../src/environments';

describe('parseRelayEnvironments', () => {
  it('accepts production', () => {
    expect(parseRelayEnvironments('production')).toEqual(['production']);
    expect(parseRelayEnvironments(' production , production ')).toEqual(['production']);
  });

  it.each(['', 'staging', 'development', 'staging,production', 'production,development'])(
    'refuses %j',
    raw => {
      expect(() => parseRelayEnvironments(raw)).toThrow(/RELAY_STS_ENVIRONMENTS/);
    }
  );
});
