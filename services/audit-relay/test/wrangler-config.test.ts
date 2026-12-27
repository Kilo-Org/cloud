import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import wrangler from '../wrangler.jsonc?raw';
import wranglerTest from '../wrangler.test.jsonc?raw';
import { parseJsonc } from './helpers';

const BindingSchema = z
  .object({
    name: z.string(),
    class_name: z.string(),
    script_name: z.string().optional(),
    environment: z.string().optional(),
  })
  .passthrough();

const BindingsSchema = z.object({
  bindings: z.array(BindingSchema),
});

const RenamedClassSchema = z
  .object({
    from: z.string(),
    to: z.string(),
  })
  .passthrough();

const TransferredClassSchema = z
  .object({
    from: z.string(),
    from_script: z.string(),
    to: z.string(),
  })
  .passthrough();

const MigrationSchema = z
  .object({
    tag: z.string(),
    new_classes: z.array(z.string()).optional(),
    new_sqlite_classes: z.array(z.string()).optional(),
    renamed_classes: z.array(RenamedClassSchema).optional(),
    deleted_classes: z.array(z.string()).optional(),
    transferred_classes: z.array(TransferredClassSchema).optional(),
  })
  .passthrough();

const MigrationsSchema = z.array(MigrationSchema);

const TopologySchema = z.object({
  main: z.string(),
  compatibility_date: z.string(),
  compatibility_flags: z.array(z.string()),
  durable_objects: BindingsSchema,
  migrations: MigrationsSchema,
});

const LocalSchema = z.object({
  main: z.string().optional(),
  compatibility_date: z.string().optional(),
  compatibility_flags: z.array(z.string()).optional(),
  durable_objects: BindingsSchema,
  migrations: MigrationsSchema.optional(),
});

const ProductionSchema = TopologySchema.extend({
  env: z.object({ local: LocalSchema }),
});

const TestSchema = TopologySchema;

function activeClassNames(migrations: z.infer<typeof MigrationsSchema>): string[] {
  const active = new Set<string>();
  for (const migration of migrations) {
    for (const className of migration.new_classes ?? []) active.add(className);
    for (const className of migration.new_sqlite_classes ?? []) active.add(className);
    for (const renamed of migration.renamed_classes ?? []) {
      if (active.delete(renamed.from)) active.add(renamed.to);
    }
    for (const className of migration.deleted_classes ?? []) active.delete(className);
    for (const transferred of migration.transferred_classes ?? []) active.add(transferred.to);
  }
  return [...active].sort();
}

describe('wrangler config topology parity', () => {
  const production = ProductionSchema.parse(parseJsonc(wrangler));
  const test = TestSchema.parse(parseJsonc(wranglerTest));

  it('keeps the test config aligned with production topology', () => {
    expect(test.main).toBe(production.main);
    expect(test.compatibility_date).toBe(production.compatibility_date);
    expect(test.compatibility_flags).toEqual(production.compatibility_flags);
    expect(test.durable_objects.bindings).toEqual(production.durable_objects.bindings);
    expect(test.migrations).toEqual(production.migrations);
  });

  it('keeps the local environment aligned with production topology', () => {
    const local = production.env['local'];
    expect(local.main ?? production.main).toBe(production.main);
    expect(local.compatibility_date ?? production.compatibility_date).toBe(
      production.compatibility_date
    );
    expect(local.compatibility_flags ?? production.compatibility_flags).toEqual(
      production.compatibility_flags
    );
    expect(local.durable_objects.bindings).toEqual(production.durable_objects.bindings);
    expect(local.migrations ?? production.migrations).toEqual(production.migrations);
  });

  it('binds exactly the Durable Object classes active in production migrations', () => {
    const bound = production.durable_objects.bindings.map(binding => binding.class_name).sort();
    expect(bound).toEqual(activeClassNames(production.migrations));
  });
});
