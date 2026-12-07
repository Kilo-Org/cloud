import { createHash, randomUUID } from 'node:crypto';

import {
  auto_model,
  feature,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  mode,
  organization_memberships,
  organization_user_limits,
  organization_user_usage,
  organizations,
  usage_hourly,
  usage_model,
  usage_project,
  usage_provider,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';

import type { SeedResult } from '../index';
import { assertLocalSeedDatabase, getSeedDb } from '../lib/db';
import { isValidEmail, resolveSeedUserId } from '../lib/users';

export const usage = '<fake-email> [--days <count>]';

const MEMBER_NAME = 'Usage lab member';
const OWNER_ORGANIZATION_NAME = 'Usage lab org';
const MEMBER_ORGANIZATION_NAME = 'Usage lab member org';

// Mirrors `USAGE_HOURLY_START` and `HOUR_SETTLE_MS` in
// apps/web/src/lib/usage-hourly-rollup.ts, which a seed cannot import.
const USAGE_HOURLY_START_MS = Date.parse('2025-04-01T00:00:00.000Z');
const HOUR_SETTLE_MS = 3 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const INSERT_BATCH_SIZE = 1_000;

// Mirrors packages/auto-routing-contracts/src/benchmark-project.ts.
const BENCHMARK_PLATFORM_PROJECT = 'Auto-routing benchmarks / platform';
const BENCHMARK_POOL_PROJECT =
  'Auto-routing benchmarks / user/usage-lab/5b7a3c1e-9d24-4f6b-8a10-2c3d4e5f6a7b';

function printUsage(): void {
  console.log(`Usage: pnpm dev:seed usage:usage-rows ${usage}`);
  console.log('');
  console.log('Fills the usage screens for one fake account by writing hourly usage rollup');
  console.log('rows (usage_hourly) straight into the local database, then builds the daily');
  console.log('rollup (usage_daily) from them, the tables the usage dashboard and the');
  console.log('leaderboards read. No warehouse, cron or gateway traffic is involved.');
  console.log('');
  console.log('It also creates the two organizations the organization screens need:');
  console.log(`  - ${OWNER_ORGANIZATION_NAME}: the caller owns it and it is a sales demo, so`);
  console.log('    the members screen pairs each spend with its daily limit, as web does.');
  console.log('    The rollups leave sales demo usage out and the dashboard reads it raw, so');
  console.log('    its usage is written to microdollar_usage instead of usage_hourly.');
  console.log(`  - ${MEMBER_ORGANIZATION_NAME}: the caller is a plain member, so the usage`);
  console.log('    screen reads their own usage and the members screen shows limits only.');
  console.log('Writes only local rows; never calls a provider.');
  console.log('');
  console.log('Every hour from 2025-04-01 (the first hour of the rollup) to the latest settled');
  console.log('hour is recorded in usage_hourly_hours, hours without usage included, so the');
  console.log('dashboard treats the whole range as covered. Usage rows exist only for the last');
  console.log('--days days. The usage-hourly-rollup cron never rebuilds a recorded hour.');
  console.log('Every day with all 24 hours recorded is then rebuilt into usage_daily and');
  console.log('recorded in usage_daily_days.');
  console.log('Rerunning replaces the rows of these accounts instead of adding to them.');
  console.log('');
  console.log('Options:');
  console.log('  --days <count>   Days of usage to write, never before 2025-04-01. Default 90.');
  console.log('');
  console.log('Examples:');
  console.log('  pnpm dev:seed usage:usage-rows ada@example.com');
  console.log('  pnpm dev:seed usage:usage-rows ada@example.com --days 30');
}

type Options = { email: string; days: number };

function parseArgs(args: string[]): Options {
  const email = args[0]?.trim();
  if (!email) {
    printUsage();
    throw new Error('email is required');
  }
  if (!isValidEmail(email)) {
    throw new Error(`email is not a valid address: ${email}`);
  }

  let days = 90;
  let index = 1;
  while (index < args.length) {
    const arg = args[index];
    if (arg === '--days') {
      const value = Number(args[index + 1]);
      if (!Number.isInteger(value) || value < 1 || value > 400) {
        throw new Error('--days requires a whole number of days between 1 and 400');
      }
      days = value;
      index += 2;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { email, days };
}

/** A stable UUID per seed string, so a second run reuses the same fixture rows. */
function fixtureUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Deterministic random numbers in [0, 1), so a rerun writes the same history. */
function createRandom(seed: string): () => number {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One kind of traffic: the dimensions of a rollup row and the size of a typical request. */
type Traffic = {
  model: string;
  requestedModel?: string;
  autoModel?: string;
  provider: string;
  inferenceProvider: string;
  feature: string | null;
  mode: string | null;
  project: string | null;
  isFree?: boolean;
  isUserByok?: boolean;
  /** How often this traffic shows up next to the others. */
  weight: number;
  /** Requests per hour are multiplied by this: autocomplete is chatty, agents are not. */
  chattiness: number;
  inputTokens: number;
  outputTokens: number;
  cacheHitRatio: number;
  cacheWriteRatio: number;
  /** Dollars per million tokens, which is also microdollars per token. */
  inputPrice: number;
  outputPrice: number;
  errorRate: number;
  latencyMs: number;
  generationMs: number;
  /** Benchmark traffic is only seeded for the caller's own scopes. */
  benchmark?: boolean;
};

const TRAFFIC = [
  {
    model: 'anthropic/claude-sonnet-4.5',
    provider: 'openrouter',
    inferenceProvider: 'Anthropic',
    feature: 'vscode-extension',
    mode: 'code',
    project: 'acme/storefront',
    weight: 10,
    chattiness: 1,
    inputTokens: 3200,
    outputTokens: 520,
    cacheHitRatio: 0.6,
    cacheWriteRatio: 0.1,
    inputPrice: 3,
    outputPrice: 15,
    errorRate: 0.02,
    latencyMs: 2100,
    generationMs: 1800,
  },
  {
    model: 'anthropic/claude-sonnet-4.5',
    provider: 'vercel',
    inferenceProvider: 'Amazon Bedrock',
    feature: 'cli',
    mode: 'code',
    project: 'acme/api-gateway',
    weight: 6,
    chattiness: 1,
    inputTokens: 4100,
    outputTokens: 640,
    cacheHitRatio: 0.55,
    cacheWriteRatio: 0.1,
    inputPrice: 3,
    outputPrice: 15,
    errorRate: 0.03,
    latencyMs: 2600,
    generationMs: 2200,
  },
  {
    model: 'anthropic/claude-opus-4.5',
    provider: 'openrouter',
    inferenceProvider: 'Anthropic',
    feature: 'vscode-extension',
    mode: 'architect',
    project: 'acme/storefront',
    weight: 2,
    chattiness: 0.6,
    inputTokens: 5200,
    outputTokens: 900,
    cacheHitRatio: 0.5,
    cacheWriteRatio: 0.12,
    inputPrice: 5,
    outputPrice: 25,
    errorRate: 0.02,
    latencyMs: 4200,
    generationMs: 3700,
  },
  {
    model: 'openai/gpt-5.1',
    provider: 'openrouter',
    inferenceProvider: 'OpenAI',
    feature: 'cloud-agent',
    mode: null,
    project: 'kilo-lab/docs-site',
    weight: 5,
    chattiness: 0.7,
    inputTokens: 6000,
    outputTokens: 1100,
    cacheHitRatio: 0.4,
    cacheWriteRatio: 0,
    inputPrice: 1.25,
    outputPrice: 10,
    errorRate: 0.04,
    latencyMs: 3300,
    generationMs: 2900,
  },
  {
    model: 'google/gemini-3-pro-preview',
    provider: 'openrouter',
    inferenceProvider: 'Google Vertex',
    feature: 'code-review',
    mode: null,
    project: 'acme/api-gateway',
    weight: 4,
    chattiness: 0.5,
    inputTokens: 9000,
    outputTokens: 1400,
    cacheHitRatio: 0.2,
    cacheWriteRatio: 0,
    inputPrice: 2,
    outputPrice: 12,
    errorRate: 0.03,
    latencyMs: 5200,
    generationMs: 4600,
  },
  {
    model: 'google/gemini-2.5-flash',
    provider: 'openrouter',
    inferenceProvider: 'Google AI Studio',
    feature: 'autocomplete',
    mode: null,
    project: null,
    weight: 8,
    chattiness: 4,
    inputTokens: 1400,
    outputTokens: 70,
    cacheHitRatio: 0.3,
    cacheWriteRatio: 0,
    inputPrice: 0.3,
    outputPrice: 2.5,
    errorRate: 0.01,
    latencyMs: 450,
    generationMs: 380,
  },
  {
    model: 'x-ai/grok-code-fast-1',
    provider: 'openrouter',
    inferenceProvider: 'xAI',
    feature: 'vscode-extension',
    mode: 'debug',
    project: 'acme/storefront',
    isFree: true,
    weight: 4,
    chattiness: 1.2,
    inputTokens: 2800,
    outputTokens: 480,
    cacheHitRatio: 0.5,
    cacheWriteRatio: 0,
    inputPrice: 0.2,
    outputPrice: 1.5,
    errorRate: 0.06,
    latencyMs: 1200,
    generationMs: 1000,
  },
  {
    model: 'minimax/minimax-m2',
    provider: 'openrouter',
    inferenceProvider: 'Novita',
    feature: 'cli',
    mode: 'orchestrator',
    project: null,
    weight: 3,
    chattiness: 1,
    inputTokens: 3500,
    outputTokens: 700,
    cacheHitRatio: 0.35,
    cacheWriteRatio: 0,
    inputPrice: 0.3,
    outputPrice: 1.2,
    errorRate: 0.05,
    latencyMs: 1900,
    generationMs: 1600,
  },
  {
    model: 'anthropic/claude-sonnet-4.5',
    provider: 'anthropic',
    inferenceProvider: 'Anthropic',
    feature: 'vscode-extension',
    mode: 'ask',
    project: null,
    isUserByok: true,
    weight: 2,
    chattiness: 0.8,
    inputTokens: 2400,
    outputTokens: 420,
    cacheHitRatio: 0.45,
    cacheWriteRatio: 0.1,
    inputPrice: 3,
    outputPrice: 15,
    errorRate: 0.02,
    latencyMs: 1900,
    generationMs: 1600,
  },
  {
    model: 'anthropic/claude-sonnet-4.5',
    requestedModel: 'kilo-auto/balanced',
    autoModel: 'kilo-auto/balanced',
    provider: 'openrouter',
    inferenceProvider: 'Anthropic',
    feature: 'vscode-extension',
    mode: 'code',
    project: 'acme/storefront',
    weight: 5,
    chattiness: 1,
    inputTokens: 3000,
    outputTokens: 500,
    cacheHitRatio: 0.6,
    cacheWriteRatio: 0.1,
    inputPrice: 3,
    outputPrice: 15,
    errorRate: 0.02,
    latencyMs: 2200,
    generationMs: 1900,
  },
  {
    model: 'google/gemini-2.5-flash',
    requestedModel: 'kilo-auto/small',
    autoModel: 'kilo-auto/small',
    provider: 'openrouter',
    inferenceProvider: 'Google AI Studio',
    feature: 'cli',
    mode: 'ask',
    project: 'kilo-lab/docs-site',
    weight: 3,
    chattiness: 1.5,
    inputTokens: 1800,
    outputTokens: 260,
    cacheHitRatio: 0.3,
    cacheWriteRatio: 0,
    inputPrice: 0.3,
    outputPrice: 2.5,
    errorRate: 0.02,
    latencyMs: 700,
    generationMs: 600,
  },
  {
    model: 'openai/gpt-5.1',
    provider: 'openrouter',
    inferenceProvider: 'OpenAI',
    feature: null,
    mode: null,
    project: BENCHMARK_PLATFORM_PROJECT,
    benchmark: true,
    weight: 0.4,
    chattiness: 0.5,
    inputTokens: 7000,
    outputTokens: 1500,
    cacheHitRatio: 0,
    cacheWriteRatio: 0,
    inputPrice: 1.25,
    outputPrice: 10,
    errorRate: 0.05,
    latencyMs: 4200,
    generationMs: 3800,
  },
  {
    model: 'anthropic/claude-sonnet-4.5',
    provider: 'openrouter',
    inferenceProvider: 'Anthropic',
    feature: null,
    mode: null,
    project: BENCHMARK_POOL_PROJECT,
    benchmark: true,
    weight: 0.4,
    chattiness: 0.5,
    inputTokens: 6500,
    outputTokens: 1200,
    cacheHitRatio: 0,
    cacheWriteRatio: 0,
    inputPrice: 3,
    outputPrice: 15,
    errorRate: 0.05,
    latencyMs: 3600,
    generationMs: 3200,
  },
] satisfies Traffic[];

/** One account's slice of the usage: who it belongs to and how busy it is. */
type Scope = {
  name: string;
  userId: string;
  userNumericId: number;
  organizationId: string | null;
  organizationNumericId: number | null;
  intensity: number;
  benchmarks: boolean;
  /**
   * The scope is in a sales demo organization. The hourly rollup leaves sales
   * demo usage out and the usage dashboard reads it raw, so its usage is
   * written to microdollar_usage instead of usage_hourly.
   */
  salesDemo: boolean;
};

/** Weekday working hours are busy, evenings quiet, nights and weekends mostly empty. */
function activityAt(hourMs: number): number {
  const date = new Date(hourMs);
  const weekday = date.getUTCDay() >= 1 && date.getUTCDay() <= 5;
  const hour = date.getUTCHours();
  if (weekday) {
    if (hour >= 8 && hour < 19) return 1;
    if ((hour >= 6 && hour < 8) || (hour >= 19 && hour < 23)) return 0.35;
    return 0.05;
  }
  return hour >= 10 && hour < 17 ? 0.15 : 0.02;
}

/** Picks up to `count` different kinds of traffic, favouring the heavier ones. */
function pickTraffic(pool: Traffic[], count: number, random: () => number): Traffic[] {
  const remaining = [...pool];
  const picked: Traffic[] = [];
  while (picked.length < count && remaining.length > 0) {
    const total = remaining.reduce((sum, item) => sum + item.weight, 0);
    let target = random() * total;
    let index = remaining.findIndex(item => {
      target -= item.weight;
      return target < 0;
    });
    if (index === -1) index = remaining.length - 1;
    picked.push(...remaining.splice(index, 1));
  }
  return picked;
}

type DimensionIds = {
  models: Map<string, number>;
  providers: Map<string, number>;
  projects: Map<string, number>;
  features: Map<string, number>;
  modes: Map<string, number>;
  autoModels: Map<string, number>;
};

function idOf(ids: Map<string, number>, value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const id = ids.get(value);
  if (id === undefined) throw new Error(`Missing lookup id for ${value}`);
  return id;
}

function distinct(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string'))];
}

/** Inserts the missing lookup values and reads every id back, like the rollup does. */
async function resolveDimensionIds(): Promise<DimensionIds> {
  const db = getSeedDb();
  const models = distinct(TRAFFIC.flatMap(item => [item.model, item.requestedModel]));
  const providers = distinct(TRAFFIC.flatMap(item => [item.provider, item.inferenceProvider]));
  const projects = distinct(TRAFFIC.map(item => item.project));
  const features = distinct(TRAFFIC.map(item => item.feature));
  const modes = distinct(TRAFFIC.map(item => item.mode));
  const autoModels = distinct(TRAFFIC.map(item => item.autoModel));

  await db
    .insert(usage_model)
    .values(models.map(value => ({ usage_model: value })))
    .onConflictDoNothing();
  await db
    .insert(usage_provider)
    .values(providers.map(value => ({ usage_provider: value })))
    .onConflictDoNothing();
  await db
    .insert(usage_project)
    .values(projects.map(value => ({ usage_project: value })))
    .onConflictDoNothing();
  await db
    .insert(feature)
    .values(features.map(value => ({ feature: value })))
    .onConflictDoNothing();
  await db
    .insert(mode)
    .values(modes.map(value => ({ mode: value })))
    .onConflictDoNothing();
  await db
    .insert(auto_model)
    .values(autoModels.map(value => ({ auto_model: value })))
    .onConflictDoNothing();

  const toMap = (rows: Array<{ id: number; value: string }>) =>
    new Map(rows.map(row => [row.value, row.id]));
  return {
    models: toMap(
      await db
        .select({ id: usage_model.usage_model_id, value: usage_model.usage_model })
        .from(usage_model)
        .where(inArray(usage_model.usage_model, models))
    ),
    providers: toMap(
      await db
        .select({ id: usage_provider.usage_provider_id, value: usage_provider.usage_provider })
        .from(usage_provider)
        .where(inArray(usage_provider.usage_provider, providers))
    ),
    projects: toMap(
      await db
        .select({ id: usage_project.usage_project_id, value: usage_project.usage_project })
        .from(usage_project)
        .where(inArray(usage_project.usage_project, projects))
    ),
    features: toMap(
      await db
        .select({ id: feature.feature_id, value: feature.feature })
        .from(feature)
        .where(inArray(feature.feature, features))
    ),
    modes: toMap(
      await db
        .select({ id: mode.mode_id, value: mode.mode })
        .from(mode)
        .where(inArray(mode.mode, modes))
    ),
    autoModels: toMap(
      await db
        .select({ id: auto_model.auto_model_id, value: auto_model.auto_model })
        .from(auto_model)
        .where(inArray(auto_model.auto_model, autoModels))
    ),
  };
}

type UsageHourlyInsert = typeof usage_hourly.$inferInsert;

function rowFor(
  traffic: Traffic,
  scope: Scope,
  hour: string,
  activity: number,
  ids: DimensionIds,
  random: () => number
): UsageHourlyInsert {
  const jitter = () => 0.75 + random() * 0.5;
  const requests = Math.max(
    1,
    Math.round(random() * random() * 14 * scope.intensity * traffic.chattiness * (0.5 + activity))
  );
  const inputTokens = Math.round(requests * traffic.inputTokens * jitter());
  const outputTokens = Math.round(requests * traffic.outputTokens * jitter());
  const cacheHitTokens = Math.round(inputTokens * traffic.cacheHitRatio * jitter());
  const cacheWriteTokens = Math.round(inputTokens * traffic.cacheWriteRatio * jitter());
  const marketCost = Math.round(
    inputTokens * traffic.inputPrice + outputTokens * traffic.outputPrice
  );
  // Free and bring-your-own-key requests are not charged, but still have a market price.
  const charged = traffic.isFree === true || traffic.isUserByok === true ? 0 : marketCost;
  const errors = Math.min(requests, Math.round(requests * traffic.errorRate * (random() * 2)));
  const cancelled = random() < 0.05 ? 1 : 0;
  const measured = Math.max(1, requests - errors);
  return {
    hour,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_write_tokens: cacheWriteTokens,
    cache_hit_tokens: cacheHitTokens,
    cost_microdollars: charged,
    market_cost_microdollars: marketCost,
    latency_ms_sum: Math.round(measured * traffic.latencyMs * jitter()),
    generation_time_ms_sum: Math.round(measured * traffic.generationMs * jitter()),
    user_numeric_id: scope.userNumericId,
    organization_numeric_id: scope.organizationNumericId,
    model_id: idOf(ids.models, traffic.model),
    requested_model_id: idOf(ids.models, traffic.requestedModel ?? traffic.model),
    auto_model_id: idOf(ids.autoModels, traffic.autoModel),
    provider_id: idOf(ids.providers, traffic.provider),
    inference_provider_id: idOf(ids.providers, traffic.inferenceProvider),
    feature_id: idOf(ids.features, traffic.feature),
    mode_id: idOf(ids.modes, traffic.mode),
    project_id: idOf(ids.projects, traffic.project),
    request_count: requests,
    error_count: errors,
    cancelled_count: cancelled,
    latency_count: measured,
    generation_time_count: measured,
    is_user_byok: traffic.isUserByok === true,
    is_free: traffic.isFree === true,
  } satisfies UsageHourlyInsert;
}

/** An hour of one kind of traffic in one scope, as a rollup row. */
type GeneratedRow = { row: UsageHourlyInsert; traffic: Traffic; scope: Scope };

function generateRows(input: {
  scopes: Scope[];
  ids: DimensionIds;
  fromMs: number;
  toMs: number;
}): GeneratedRow[] {
  const rows: GeneratedRow[] = [];
  for (const scope of input.scopes) {
    const random = createRandom(`usage-rows:${scope.name}`);
    const pool = TRAFFIC.filter(item => scope.benchmarks || item.benchmark !== true);
    for (let hourMs = input.fromMs; hourMs <= input.toMs; hourMs += HOUR_MS) {
      const activity = activityAt(hourMs);
      const count = Math.min(6, Math.round(activity * scope.intensity * random() * 5));
      const hour = new Date(hourMs).toISOString();
      for (const traffic of pickTraffic(pool, count, random)) {
        rows.push({
          row: rowFor(traffic, scope, hour, activity, input.ids, random),
          traffic,
          scope,
        });
      }
    }
  }
  return rows;
}

/** `total` split into `count` whole parts that sum to it, the larger ones first. */
function splitEvenly(total: number, count: number): number[] {
  const base = Math.floor(total / count);
  const extra = total - base * count;
  return Array.from({ length: count }, (_, index) => base + (index < extra ? 1 : 0));
}

/**
 * Writes a rollup row as the `request_count` usage requests it sums, spread
 * over its hour, so the usage dashboard's raw read of a sales demo
 * organization gives the same totals the row does. The first `error_count`
 * requests fail, the last `cancelled_count` are cancelled, and the first
 * `latency_count` carry a latency and generation time.
 */
async function insertRawUsage(rows: GeneratedRow[]): Promise<number> {
  const db = getSeedDb();
  const usageValues: SQL[] = [];
  const metadataValues: SQL[] = [];
  for (const { row, traffic, scope } of rows) {
    const requests = row.request_count;
    const hourMs = Date.parse(row.hour);
    const parts = (total: number) => splitEvenly(total, requests);
    const inputTokens = parts(row.input_tokens);
    const outputTokens = parts(row.output_tokens);
    const cacheWriteTokens = parts(row.cache_write_tokens);
    const cacheHitTokens = parts(row.cache_hit_tokens);
    const costs = parts(row.cost_microdollars);
    const marketCosts = parts(row.market_cost_microdollars);
    const latencies = splitEvenly(row.latency_ms_sum, row.latency_count);
    const generationTimes = splitEvenly(row.generation_time_ms_sum, row.generation_time_count);
    for (let index = 0; index < requests; index++) {
      const id = fixtureUuid(`${scope.name}:${row.hour}:${TRAFFIC.indexOf(traffic)}:${index}`);
      const createdAt = new Date(
        hourMs + Math.floor(((index + 0.5) * HOUR_MS) / requests)
      ).toISOString();
      const measured = index < row.latency_count;
      usageValues.push(
        sql`(${id}::uuid, ${scope.userId}, ${scope.organizationId}::uuid, ${costs[index]}::bigint, ${inputTokens[index]}::bigint, ${outputTokens[index]}::bigint, ${cacheWriteTokens[index]}::bigint, ${cacheHitTokens[index]}::bigint, ${createdAt}::timestamptz, ${traffic.provider}, ${traffic.model}, ${traffic.requestedModel ?? traffic.model}, ${index < row.error_count}::boolean, ${traffic.inferenceProvider}, ${traffic.project})`
      );
      metadataValues.push(
        sql`(${id}::uuid, ${createdAt}::timestamptz, ${`dev-seed:${id}`}, ${row.feature_id ?? null}::integer, ${row.mode_id ?? null}::integer, ${row.auto_model_id ?? null}::integer, ${row.is_user_byok}::boolean, ${row.is_free}::boolean, ${index >= requests - row.cancelled_count}::boolean, ${measured ? latencies[index] : null}::real, ${measured ? generationTimes[index] : null}::real, ${marketCosts[index]}::bigint)`
      );
    }
  }
  // A Drizzle insert names every column the schema declares, including retired ones a later
  // migration drops, so these inserts name their columns explicitly, as the sales demo seeder does.
  for (let index = 0; index < usageValues.length; index += INSERT_BATCH_SIZE) {
    await db.execute(sql`
      INSERT INTO ${microdollar_usage} (
        id, kilo_user_id, organization_id, cost, input_tokens, output_tokens, cache_write_tokens,
        cache_hit_tokens, created_at, provider, model, requested_model, has_error,
        inference_provider, project_id
      )
      VALUES ${sql.join(usageValues.slice(index, index + INSERT_BATCH_SIZE), sql`, `)}
    `);
    await db.execute(sql`
      INSERT INTO ${microdollar_usage_metadata} (
        id, created_at, message_id, feature_id, mode_id, auto_model_id, is_user_byok, is_free,
        cancelled, latency, generation_time, market_cost
      )
      VALUES ${sql.join(metadataValues.slice(index, index + INSERT_BATCH_SIZE), sql`, `)}
    `);
  }
  return usageValues.length;
}

/**
 * The `usage_hourly` and `usage_daily` partitions of every month in the range,
 * with the naming and bounds of `provisionUsageHourlyPartitions` and
 * `provisionUsageDailyPartitions` in apps/web/src/lib/usage-partitions.ts.
 */
async function ensureMonthlyPartitions(fromMs: number, toMs: number): Promise<number> {
  const db = getSeedDb();
  const first = new Date(fromMs);
  const last = new Date(toMs);
  let month = Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1);
  const lastMonth = Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), 1);
  let count = 0;
  while (month <= lastMonth) {
    const start = new Date(month);
    const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const suffix = start.toISOString().slice(0, 7).replace('-', '_');
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "public"."usage_hourly_${suffix}" PARTITION OF "public"."usage_hourly" FOR VALUES FROM ('${start.toISOString()}') TO ('${next.toISOString()}')`
      )
    );
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "public"."usage_daily_${suffix}" PARTITION OF "public"."usage_daily" FOR VALUES FROM ('${start.toISOString().slice(0, 10)}') TO ('${next.toISOString().slice(0, 10)}')`
      )
    );
    count += 2;
    month = next.getTime();
  }
  return count;
}

// Mirrors `DIMENSIONS` and `MEASURES` in apps/web/src/lib/usage-daily-rollup.ts.
const DAILY_DIMENSIONS = sql.raw(
  [
    'user_numeric_id',
    'organization_numeric_id',
    'model_id',
    'requested_model_id',
    'auto_model_id',
    'provider_id',
    'inference_provider_id',
    'feature_id',
    'mode_id',
    'project_id',
    'is_user_byok',
    'is_free',
  ].join(', ')
);
const DAILY_MEASURES = [
  'input_tokens',
  'output_tokens',
  'cache_write_tokens',
  'cache_hit_tokens',
  'cost_microdollars',
  'market_cost_microdollars',
  'latency_ms_sum',
  'generation_time_ms_sum',
  'request_count',
  'error_count',
  'cancelled_count',
  'latency_count',
  'generation_time_count',
];

/**
 * Builds `usage_daily` for the UTC days in `[fromDay, toDay)` that have all 24
 * hours recorded and are not built from their latest hours yet, as
 * `usageDailyDaysToBuild` and `rebuildUsageDailyDay` in
 * apps/web/src/lib/usage-daily-rollup.ts do: each day's rows are replaced with
 * the sums of its `usage_hourly` rows and the day is recorded in
 * `usage_daily_days`, in one transaction. Returns the number of days built.
 */
async function buildUsageDailyDays(fromDay: string, toDay: string): Promise<number> {
  const db = getSeedDb();
  const toBuild = await db.execute<{ day: string }>(sql`
    SELECT to_char(hours.day, 'YYYY-MM-DD') AS day
    FROM (
      SELECT (hour AT TIME ZONE 'UTC')::date AS day, count(*) AS hours, max(built_at) AS built_at
      FROM usage_hourly_hours
      WHERE hour >= ${fromDay}::date::timestamp AT TIME ZONE 'UTC'
        AND hour < ${toDay}::date::timestamp AT TIME ZONE 'UTC'
      GROUP BY 1
    ) AS hours
    LEFT JOIN usage_daily_days AS days ON days.day = hours.day
    WHERE hours.hours = 24
      AND (days.day IS NULL OR days.hours_built_at < hours.built_at)
    ORDER BY hours.day
  `);
  const measureColumns = sql.raw(DAILY_MEASURES.join(', '));
  const measureSums = sql.raw(DAILY_MEASURES.map(name => `sum(${name})`).join(', '));
  for (const { day } of toBuild.rows) {
    await db.transaction(async tx => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('usage_daily'), (${day}::date - '1970-01-01'::date))`
      );
      await tx.execute(sql`DELETE FROM usage_daily WHERE day = ${day}::date`);
      await tx.execute(sql`
        WITH inserted AS (
          INSERT INTO usage_daily (day, ${DAILY_DIMENSIONS}, ${measureColumns})
          SELECT ${day}::date, ${DAILY_DIMENSIONS}, ${measureSums}
          FROM usage_hourly
          WHERE hour >= ${day}::date::timestamp AT TIME ZONE 'UTC'
            AND hour < (${day}::date + 1)::timestamp AT TIME ZONE 'UTC'
          GROUP BY ${DAILY_DIMENSIONS}
          RETURNING 1
        ),
        hours AS (
          SELECT max(built_at) AS built_at
          FROM usage_hourly_hours
          WHERE hour >= ${day}::date::timestamp AT TIME ZONE 'UTC'
            AND hour < (${day}::date + 1)::timestamp AT TIME ZONE 'UTC'
        )
        INSERT INTO usage_daily_days (day, rows, hours_built_at)
        SELECT ${day}::date, (SELECT count(*) FROM inserted), hours.built_at
        FROM hours
        ON CONFLICT (day) DO UPDATE
          SET rows = excluded.rows, hours_built_at = excluded.hours_built_at, built_at = now()
      `);
    });
  }
  return toBuild.rows.length;
}

async function upsertOrganization(input: {
  id: string;
  name: string;
  createdBy: string;
  salesDemo: boolean;
}): Promise<void> {
  const db = getSeedDb();
  await db
    .insert(organizations)
    .values({
      id: input.id,
      name: input.name,
      created_by_kilo_user_id: input.createdBy,
      settings: input.salesDemo ? { is_sales_demo: true } : {},
    })
    .onConflictDoUpdate({
      target: organizations.id,
      set: { name: input.name, settings: input.salesDemo ? { is_sales_demo: true } : {} },
    });
}

async function upsertMembership(
  organizationId: string,
  userId: string,
  role: 'owner' | 'member'
): Promise<void> {
  const db = getSeedDb();
  await db
    .insert(organization_memberships)
    .values({ organization_id: organizationId, kilo_user_id: userId, role })
    .onConflictDoUpdate({
      target: [organization_memberships.organization_id, organization_memberships.kilo_user_id],
      set: { role },
    });
}

/** A daily limit and today's spend, which the members screen reads per row. */
async function upsertDailyLimit(
  organizationId: string,
  userId: string,
  limitMicrodollars: number,
  usageMicrodollars: number
): Promise<void> {
  const db = getSeedDb();
  await db
    .insert(organization_user_limits)
    .values({
      organization_id: organizationId,
      kilo_user_id: userId,
      limit_type: 'daily',
      microdollar_limit: limitMicrodollars,
    })
    .onConflictDoUpdate({
      target: [
        organization_user_limits.organization_id,
        organization_user_limits.kilo_user_id,
        organization_user_limits.limit_type,
      ],
      set: { microdollar_limit: limitMicrodollars },
    });
  await db
    .insert(organization_user_usage)
    .values({
      organization_id: organizationId,
      kilo_user_id: userId,
      usage_date: sql`CURRENT_DATE`,
      limit_type: 'daily',
      microdollar_usage: usageMicrodollars,
    })
    .onConflictDoUpdate({
      target: [
        organization_user_usage.organization_id,
        organization_user_usage.kilo_user_id,
        organization_user_usage.limit_type,
        organization_user_usage.usage_date,
      ],
      set: { microdollar_usage: usageMicrodollars },
    });
}

async function ensureMemberUser(callerUserId: string, email: string): Promise<string> {
  const db = getSeedDb();
  const memberId = `dev-seed:usage-lab-member:${callerUserId}`;
  const memberEmail = `usage-lab-member-${fixtureUuid(`${email}:member`).slice(0, 8)}@example.com`;
  await db
    .insert(kilocode_users)
    .values({
      id: memberId,
      google_user_email: memberEmail,
      normalized_email: memberEmail,
      google_user_name: MEMBER_NAME,
      google_user_image_url: '',
      stripe_customer_id: `cus_local_usage_member_${randomUUID()}`,
      has_validation_stytch: true,
      customer_source: 'dev-seed',
    })
    .onConflictDoNothing();
  return memberId;
}

async function userNumericId(userId: string): Promise<number> {
  const db = getSeedDb();
  const [row] = await db
    .select({ id: kilocode_users.user_numeric_id })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  if (!row) throw new Error(`No numeric id for user ${userId}`);
  return row.id;
}

async function organizationNumericId(organizationId: string): Promise<number> {
  const db = getSeedDb();
  const [row] = await db
    .select({ id: organizations.organization_numeric_id })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!row) throw new Error(`No numeric id for organization ${organizationId}`);
  return row.id;
}

export async function run(...args: string[]): Promise<SeedResult | void> {
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }

  const { email, days } = parseArgs(args);
  assertLocalSeedDatabase('usage:usage-rows');
  if (process.env.NODE_ENV === 'production') {
    throw new Error('This fixture requires a local development database.');
  }

  const now = Date.now();
  // The rollup builds an hour once it has settled; the last one it can build starts an
  // hour before the settled boundary.
  const lastHourMs = Math.floor((now - HOUR_SETTLE_MS) / HOUR_MS) * HOUR_MS - HOUR_MS;
  if (lastHourMs < USAGE_HOURLY_START_MS) {
    throw new Error(
      `The usage rollup starts at ${new Date(USAGE_HOURLY_START_MS).toISOString()}; no hour has settled yet.`
    );
  }
  const usageFromMs = Math.max(
    Math.floor((now - days * DAY_MS) / HOUR_MS) * HOUR_MS,
    USAGE_HOURLY_START_MS
  );

  const userId = await resolveSeedUserId(email);
  const memberUserId = await ensureMemberUser(userId, email);

  const ownerOrganizationId = fixtureUuid(`${email}:usage-owner`);
  const memberOrganizationId = fixtureUuid(`${email}:usage-member`);

  await upsertOrganization({
    id: ownerOrganizationId,
    name: OWNER_ORGANIZATION_NAME,
    createdBy: userId,
    salesDemo: true,
  });
  await upsertOrganization({
    id: memberOrganizationId,
    name: MEMBER_ORGANIZATION_NAME,
    createdBy: userId,
    salesDemo: false,
  });
  await upsertMembership(ownerOrganizationId, userId, 'owner');
  await upsertMembership(ownerOrganizationId, memberUserId, 'member');
  await upsertMembership(memberOrganizationId, userId, 'member');

  // The owner organization is the sales-demo case web pairs spend with the
  // limit in; the member organization is the plain case that shows the limit
  // alone, because the server strips the other members' spend from a member.
  await upsertDailyLimit(ownerOrganizationId, userId, 10_000_000, 2_400_000);
  await upsertDailyLimit(ownerOrganizationId, memberUserId, 10_000_000, 8_600_000);
  await upsertDailyLimit(memberOrganizationId, userId, 5_000_000, 1_200_000);

  const callerNumericId = await userNumericId(userId);
  const memberNumericId = await userNumericId(memberUserId);
  const ownerOrganizationNumericId = await organizationNumericId(ownerOrganizationId);
  const memberOrganizationNumericId = await organizationNumericId(memberOrganizationId);

  const scopes: Scope[] = [
    {
      name: `${email}:personal`,
      userId,
      organizationId: null,
      salesDemo: false,
      userNumericId: callerNumericId,
      organizationNumericId: null,
      intensity: 1,
      benchmarks: true,
    },
    {
      name: `${email}:owner-org`,
      userId,
      organizationId: ownerOrganizationId,
      salesDemo: true,
      userNumericId: callerNumericId,
      organizationNumericId: ownerOrganizationNumericId,
      intensity: 1.4,
      benchmarks: true,
    },
    {
      name: `${email}:member-org`,
      userId,
      organizationId: memberOrganizationId,
      salesDemo: false,
      userNumericId: callerNumericId,
      organizationNumericId: memberOrganizationNumericId,
      intensity: 0.6,
      benchmarks: false,
    },
    {
      name: `${email}:owner-org-member`,
      userId: memberUserId,
      organizationId: ownerOrganizationId,
      salesDemo: true,
      userNumericId: memberNumericId,
      organizationNumericId: ownerOrganizationNumericId,
      intensity: 0.35,
      benchmarks: false,
    },
  ];

  const partitions = await ensureMonthlyPartitions(USAGE_HOURLY_START_MS, lastHourMs);
  const ids = await resolveDimensionIds();
  const generated = generateRows({ scopes, ids, fromMs: usageFromMs, toMs: lastHourMs });
  const rows = generated.filter(entry => !entry.scope.salesDemo).map(entry => entry.row);

  const db = getSeedDb();
  const rangeStart = new Date(USAGE_HOURLY_START_MS).toISOString();
  const rangeEnd = new Date(lastHourMs).toISOString();

  // Replaces the earlier seed of these accounts, including a longer --days run. The
  // caller's usage in organizations other than these two stays untouched.
  await db
    .delete(usage_hourly)
    .where(
      and(
        sql`${usage_hourly.hour} >= ${rangeStart}::timestamptz`,
        sql`${usage_hourly.hour} <= ${rangeEnd}::timestamptz`,
        or(
          inArray(usage_hourly.organization_numeric_id, [
            ownerOrganizationNumericId,
            memberOrganizationNumericId,
          ]),
          and(
            isNull(usage_hourly.organization_numeric_id),
            inArray(usage_hourly.user_numeric_id, [callerNumericId, memberNumericId])
          )
        )
      )
    );
  for (let index = 0; index < rows.length; index += INSERT_BATCH_SIZE) {
    await db.insert(usage_hourly).values(rows.slice(index, index + INSERT_BATCH_SIZE));
  }

  // The sales demo organization is only written by this fixture, so all of its raw usage is
  // the earlier seed's.
  const demoUsageIds = db
    .select({ id: microdollar_usage.id })
    .from(microdollar_usage)
    .where(eq(microdollar_usage.organization_id, ownerOrganizationId));
  await db
    .delete(microdollar_usage_metadata)
    .where(inArray(microdollar_usage_metadata.id, demoUsageIds));
  await db
    .delete(microdollar_usage)
    .where(eq(microdollar_usage.organization_id, ownerOrganizationId));
  const rawUsageRows = await insertRawUsage(generated.filter(entry => entry.scope.salesDemo));

  // Every hour from the rollup start is recorded, empty ones included, so the dashboard
  // sees unbroken coverage. `rows` is the table's real count for the hour, which keeps
  // rows the rollup built for other accounts counted.
  const recorded = await db.execute<{ count: string }>(sql`
    WITH inserted AS (
      INSERT INTO usage_hourly_hours (hour, rows)
      SELECT hours.hour, count(usage_hourly.hour)
      FROM generate_series(${rangeStart}::timestamptz, ${rangeEnd}::timestamptz, interval '1 hour') AS hours(hour)
      LEFT JOIN usage_hourly ON usage_hourly.hour = hours.hour
      GROUP BY hours.hour
      ON CONFLICT (hour) DO UPDATE SET rows = EXCLUDED.rows, built_at = now()
      RETURNING 1
    )
    SELECT count(*)::text AS count FROM inserted
  `);
  const hoursRecorded = Number(recorded.rows[0]?.count ?? 0);
  // The leaderboards and the usage dashboard read whole days from usage_daily.
  const daysBuilt = await buildUsageDailyDays(
    rangeStart.slice(0, 10),
    new Date(lastHourMs + HOUR_MS).toISOString().slice(0, 10)
  );

  console.log('This fixture represents: an account that has spent credits over the past');
  console.log(`${days} days, owns a sales-demo organization, and belongs to another as a member.`);
  console.log(
    `Rollup rows: ${rows.length} (usage from ${new Date(usageFromMs).toISOString()}); hours ${rangeStart} to ${rangeEnd} are recorded as built.`
  );
  console.log(
    `Sales demo usage: ${rawUsageRows} microdollar_usage requests in ${OWNER_ORGANIZATION_NAME}, which the dashboard reads raw.`
  );
  console.log(
    `usage_daily: ${daysBuilt} days rebuilt from usage_hourly; every day with all 24 hours recorded is built.`
  );
  console.log(
    'Note: the usage-hourly-rollup cron skips recorded hours, so it will not rebuild them.'
  );
  console.log(
    'Suggested next step: open /usage in web, or Profile → Usage in the mobile dev client.'
  );

  return {
    userId,
    email,
    days,
    memberUserId,
    usageHourlyRows: rows.length,
    microdollarUsageRows: rawUsageRows,
    hoursRecorded,
    usageDailyDaysBuilt: daysBuilt,
    partitions,
    rangeStart,
    rangeEnd,
    usageFrom: new Date(usageFromMs).toISOString(),
    ownerOrganizationId,
    memberOrganizationId,
    usageDeepLink: 'kiloapp:///(app)/usage',
    organizationUsageDeepLink: 'kiloapp:///(app)/(tabs)/(3_profile)/organization/usage',
    membersDeepLink: 'kiloapp:///(app)/(tabs)/(3_profile)/organization/members',
  };
}
