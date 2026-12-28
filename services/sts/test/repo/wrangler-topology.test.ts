import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { DURABLE_OBJECT_BINDINGS, DURABLE_OBJECT_MIGRATIONS } from '../../src/wrangler-topology';

const config = fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url).href);
const testConfig = fileURLToPath(new URL('../../wrangler.test.jsonc', import.meta.url).href);

const read = (path: string, env?: string) => unstable_readConfig({ config: path, env });

type Migration = {
  tag: string;
  new_sqlite_classes?: readonly string[];
  deleted_classes?: readonly string[];
};

function activeClasses(migrations: readonly Migration[]): string[] {
  const active = new Set<string>();
  for (const migration of migrations) {
    for (const className of migration.new_sqlite_classes ?? []) active.add(className);
    for (const className of migration.deleted_classes ?? []) active.delete(className);
  }
  return [...active].sort();
}

describe('STS Durable Object topology', () => {
  it('resolves identical bindings and migrations across every config', () => {
    const production = read(config);
    const local = read(config, 'local');
    const test = read(testConfig);

    for (const effective of [production, local, test]) {
      expect(effective.durable_objects?.bindings).toEqual(DURABLE_OBJECT_BINDINGS);
      expect(effective.migrations).toEqual(DURABLE_OBJECT_MIGRATIONS);
    }
  });

  it('migrates exactly the classes that are bound', () => {
    const migrated = activeClasses(DURABLE_OBJECT_MIGRATIONS);
    const bound = DURABLE_OBJECT_BINDINGS.map(binding => binding.class_name).sort();

    expect(migrated).toEqual(bound);
  });
});
