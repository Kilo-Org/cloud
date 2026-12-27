import { describe, expect, it } from 'vitest';
import wrangler from '../wrangler.jsonc?raw';
import wranglerTest from '../wrangler.test.jsonc?raw';
import { parseJsonc } from './helpers';

type Binding = { name?: string; class_name?: string };
type Migration = {
  tag?: string;
  new_sqlite_classes?: string[];
  new_classes?: string[];
  deleted_classes?: string[];
};
type Topology = {
  main?: string;
  compatibility_date?: string;
  compatibility_flags?: string[];
  durable_objects?: { bindings?: Binding[] };
  migrations?: Migration[];
};
type Config = Topology & { env?: { local?: Partial<Topology> } };

const production = parseJsonc(wrangler) as Config;
const testConfig = parseJsonc(wranglerTest) as Config;

const TOPOLOGY_FIELDS = [
  'main',
  'compatibility_date',
  'compatibility_flags',
  'durable_objects',
  'migrations',
] as const;

function activeClasses(migrations: Migration[]): string[] {
  const active = new Set<string>();
  for (const migration of migrations) {
    for (const name of [
      ...(migration.new_sqlite_classes ?? []),
      ...(migration.new_classes ?? []),
    ]) {
      active.add(name);
    }
    for (const name of migration.deleted_classes ?? []) {
      active.delete(name);
    }
  }
  return [...active].sort();
}

describe('wrangler config topology parity', () => {
  it('keeps required production topology fields non-empty', () => {
    expect(production.main?.trim()).toBeTruthy();
    expect(production.compatibility_date?.trim()).toBeTruthy();
    expect(production.compatibility_flags?.length).toBeGreaterThan(0);
    expect(production.durable_objects?.bindings?.length).toBeGreaterThan(0);
    expect(production.migrations?.length).toBeGreaterThan(0);
  });

  it('keeps production Durable Object binding names and classes unique', () => {
    const bindings = production.durable_objects?.bindings ?? [];
    const names = bindings.map(binding => binding.name);
    const classes = bindings.map(binding => binding.class_name);
    expect(names.every(name => typeof name === 'string' && name.length > 0)).toBe(true);
    expect(classes.every(name => typeof name === 'string' && name.length > 0)).toBe(true);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(classes).size).toBe(classes.length);
  });

  it('keeps migrated Durable Object classes aligned with production bindings', () => {
    const bindings = production.durable_objects?.bindings ?? [];
    const boundClasses = bindings
      .map(binding => binding.class_name)
      .filter((name): name is string => typeof name === 'string')
      .sort();
    expect(activeClasses(production.migrations ?? [])).toEqual(boundClasses);
  });

  it('keeps the test config topology equal to production', () => {
    for (const field of TOPOLOGY_FIELDS) {
      expect(testConfig[field], `wrangler.test.jsonc ${field}`).toEqual(production[field]);
    }
  });

  it('keeps the local environment topology equal to production', () => {
    const local = production.env?.['local'] ?? {};
    expect(local.main ?? production.main).toEqual(production.main);
    expect(local.compatibility_date ?? production.compatibility_date).toEqual(
      production.compatibility_date
    );
    expect(local.compatibility_flags ?? production.compatibility_flags).toEqual(
      production.compatibility_flags
    );
    expect(local.durable_objects?.bindings).toEqual(production.durable_objects?.bindings);
    expect(local.migrations ?? production.migrations).toEqual(production.migrations);
  });
});
