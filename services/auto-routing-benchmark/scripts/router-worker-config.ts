import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';

// Must match services/auto-routing/wrangler.jsonc so the bundle runs under the production
// compatibility settings.
export const COMPATIBILITY_DATE = '2026-05-15';
export const COMPATIBILITY_FLAGS = ['nodejs_compat'];

const DurableObjectBindingSchema = z.object({
  name: z.string().min(1),
  class_name: z.string().min(1),
});
const MigrationSchema = z.looseObject({
  tag: z.string().min(1),
  new_sqlite_classes: z.array(z.string().min(1)).optional(),
});
const AnalyticsEngineDatasetSchema = z.object({
  binding: z.string().min(1),
  dataset: z.string().min(1),
});
const WranglerConfigSchema = z.object({
  compatibility_date: z.literal(COMPATIBILITY_DATE),
  compatibility_flags: z.array(z.string()),
  durable_objects: z.object({ bindings: z.array(DurableObjectBindingSchema) }),
  migrations: z.array(MigrationSchema),
  analytics_engine_datasets: z.array(AnalyticsEngineDatasetSchema).default([]),
});
type ParsedWranglerConfig = z.infer<typeof WranglerConfigSchema>;

export type WorkerBindings = {
  durableObjects: { name: string; className: string }[];
  analyticsEngineDatasets: { binding: string; dataset: string }[];
};

function parseWranglerConfig(config: unknown, label: string): ParsedWranglerConfig {
  const parsed = WranglerConfigSchema.safeParse(config);
  if (!parsed.success) {
    throw new Error(`${label} is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}

function validateSqliteDurableObjects(config: ParsedWranglerConfig): void {
  const sqliteClasses = new Set(
    config.migrations.flatMap(migration => migration.new_sqlite_classes ?? [])
  );
  for (const binding of config.durable_objects.bindings) {
    if (!sqliteClasses.has(binding.class_name)) {
      throw new Error(
        `Durable Object class ${binding.class_name} for binding ${binding.name} is not declared in a new_sqlite_classes migration`
      );
    }
  }
}

function bindingsFromParsedConfig(config: ParsedWranglerConfig): WorkerBindings {
  validateSqliteDurableObjects(config);
  return {
    durableObjects: config.durable_objects.bindings.map(binding => ({
      name: binding.name,
      className: binding.class_name,
    })),
    analyticsEngineDatasets: config.analytics_engine_datasets,
  };
}

export function isolatedWorkerConfig(
  productionConfig: unknown,
  options: { main: string; tsconfig: string }
): Record<string, unknown> {
  const config = parseWranglerConfig(productionConfig, 'production wrangler config');
  if (!isDeepStrictEqual(config.compatibility_flags, COMPATIBILITY_FLAGS)) {
    throw new Error('production compatibility settings differ from the proof runtime');
  }
  bindingsFromParsedConfig(config);
  return {
    name: 'auto-routing-benchmark-isolated',
    main: options.main,
    tsconfig: options.tsconfig,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: COMPATIBILITY_FLAGS,
    durable_objects: { bindings: config.durable_objects.bindings },
    migrations: config.migrations,
    ...(config.analytics_engine_datasets.length > 0
      ? { analytics_engine_datasets: config.analytics_engine_datasets }
      : {}),
  };
}

export function workerBindingsFromConfig(config: unknown): WorkerBindings {
  return bindingsFromParsedConfig(parseWranglerConfig(config, 'isolated worker config'));
}
