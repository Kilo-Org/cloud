import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { type AppSettingsService, settingsTools } from './settings.js';

it('changes nothing when the tools were turned off while the person was asked', async () => {
  const group = { on: true };
  const written: string[] = [];
  const service: AppSettingsService = {
    settings: [{ name: 'history', description: 'The history.', kind: 'string', destructive: true }],
    read: () => Effect.succeed('kept'),
    write: name => {
      written.push(name);
      return Effect.succeed(`Changed "${name}".`);
    },
  };
  const confirm = () =>
    Effect.sync(() => {
      group.on = false;
      return true;
    });
  const set = settingsTools(service, { confirm, enabled: () => group.on }).find(
    tool => tool.definition.name === 'settings_set'
  );
  if (set === undefined) {
    throw new Error('no set tool');
  }

  const refusal = await Effect.runPromise(
    Effect.flip(
      set.run({
        id: 'tc_1',
        name: 'settings_set',
        arguments: JSON.stringify({ setting: 'history', value: 'wiped' }),
      })
    )
  );

  expect(refusal.cause).toBe('The app-settings tools are turned off.');
  expect(written).toEqual([]);
});
