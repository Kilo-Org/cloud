import {
  SwitchUnavailableError,
  isSettingValue,
  type SettingName,
  type SettingRead,
} from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readSwitch, type SwitchSettings } from './read-switch';

type State = 'delivered' | 'absent' | 'unavailable';

/** A settings client whose every setting is in `state`; a delivered one holds `value`. */
function settings(state: State, value: string): SwitchSettings & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    async setting<N extends SettingName>(name: N, ctx?: unknown): Promise<SettingRead<N>> {
      calls.push([name, ctx]);
      if (state === 'absent') return { state: 'absent' };
      if (state === 'unavailable') return { state: 'unavailable' };
      if (!isSettingValue(name, value)) throw new Error('test value outside the registry');
      return { state: 'delivered', value, version: 7 };
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

const CASES = [
  { kind: 'source', name: 'SECRETS_SOURCE', delivered: 'sts', env: 'secrets-store' },
  { kind: 'sender', name: 'WEB_INTERNAL_AUTH', delivered: 'sts', env: 'legacy' },
  {
    kind: 'receiver',
    name: 'INTERNAL_CREDENTIAL_ACCEPT',
    delivered: 'sts-only',
    env: 'legacy-and-sts',
  },
] as const;

describe('readSwitch', () => {
  it.each(CASES)('serves a delivered $kind setting over the variable', async entry => {
    const client = settings('delivered', entry.delivered);
    const ctx = { waitUntil: vi.fn() };
    expect(await readSwitch({ [entry.name]: entry.env }, client, entry.name, ctx)).toBe(
      entry.delivered
    );
    expect(client.calls).toEqual([[entry.name, ctx]]);
  });

  it.each(CASES)(
    'reads an absent $kind setting from the variable, else the default',
    async entry => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const client = settings('absent', entry.delivered);
      expect(await readSwitch({ [entry.name]: entry.env }, client, entry.name)).toBe(entry.env);
      expect(await readSwitch({ OTHER: 'x' }, client, entry.name)).not.toBe(entry.delivered);
      expect(warn).toHaveBeenCalledWith('switch_fallback', {
        setting: entry.name,
        state: 'absent',
      });
    }
  );

  it('reads an unavailable source from its variable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(
      await readSwitch({ SECRETS_SOURCE: 'sts' }, settings('unavailable', 'sts'), 'SECRETS_SOURCE')
    ).toBe('sts');
  });

  it.each(CASES.filter(entry => entry.kind !== 'source'))(
    'refuses an unavailable $kind with a retryable SwitchUnavailableError',
    async entry => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = await readSwitch(
        { [entry.name]: entry.env },
        settings('unavailable', entry.delivered),
        entry.name
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SwitchUnavailableError);
      expect(error).toMatchObject({ setting: entry.name, reason: 'unavailable', retryable: true });
    }
  );

  it('ignores a binding or other non-string value in the env', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(
      await readSwitch(
        { WEB_INTERNAL_AUTH: { fetch() {} } },
        settings('absent', 'sts'),
        'WEB_INTERNAL_AUTH'
      )
    ).toBe('legacy');
  });

  it('logs switch_fallback once per isolate, setting and state', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = settings('absent', 'sts');
    for (let read = 0; read < 3; read += 1) {
      await readSwitch({}, client, 'BYOC_LOOKUP_SENDER_AUTH');
    }
    expect(warn.mock.calls.filter(([marker]) => marker === 'switch_fallback')).toEqual([
      ['switch_fallback', { setting: 'BYOC_LOOKUP_SENDER_AUTH', state: 'absent' }],
    ]);
  });
});
