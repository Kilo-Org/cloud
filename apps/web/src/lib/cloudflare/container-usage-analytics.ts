import 'server-only';

import * as z from 'zod';

import { CLOUDFLARE_ACCOUNT_ID } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

import {
  CloudflareGraphqlErrorsSchema,
  DEFAULT_CLOUDFLARE_ANALYTICS_TIMEOUT_MS,
  cloudflareSettingsQuery,
  cloudflareSettingsResponseSchema,
  postCloudflareAnalyticsGraphql,
  type CloudflareDatasetSettings,
} from './analytics-graphql';

const DATASET = 'containersUsageAdaptiveGroups' as const;
const MAX_RAW_RESPONSE_BYTES = 1024 * 1024;
const MAX_RETAINED_RAW_BYTES = 4 * 1024 * 1024;
const MAX_PROVIDER_QUERY_PLANS = 100;
// Cloudflare applies maxNumberOfFields per aliased dataset selection, not across aliases.
const MAX_RUN_WINDOWS_PER_REQUEST = 15;
const MAX_USAGE_BATCH_CONCURRENCY = 4;

export type ContainerUsageAnalyticsInput = {
  runs: Array<{
    key: string;
    instanceId: string;
    start: string;
    end: string;
  }>;
};

export type ContainerUsageAnalyticsOptions = {
  fetch?: typeof fetch;
  accountId?: string;
  apiToken?: string;
  timeoutMs?: number;
  now?: () => Date;
};

export type ContainerDatasetSettings = CloudflareDatasetSettings;

export type ContainerUsageAnalyticsRawResponse = {
  dataset: typeof DATASET | 'settings';
  batchIndex: number;
  queries: Array<{
    alias: string;
    runKey: string;
    windowIndex: number;
    window: { start: string; end: string };
  }>;
  body: unknown;
};

export type ContainerUsageAnalyticsRow = {
  runKey: string;
  applicationId: string;
  instanceId: string;
  usage: {
    cpuTimeSec: number;
    allocatedMemory: number;
    allocatedDisk: number;
    txBytes: number;
  };
};

export type ContainerUsageAnalyticsResult = {
  rows: ContainerUsageAnalyticsRow[];
  partial: boolean;
  usagePartialRunKeys: string[];
  usageUnavailableRuns: Array<{ runKey: string; reason: 'outside_retention' }>;
  issues: string[];
  settings: { containersUsageAdaptiveGroups: ContainerDatasetSettings };
  rawResponses: ContainerUsageAnalyticsRawResponse[];
};

export class ContainerUsageAnalyticsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ContainerUsageAnalyticsError';
    this.code = code;
  }
}

const SettingsResponseSchema = cloudflareSettingsResponseSchema(DATASET);

const UsageGroupSchema = z.object({
  dimensions: z.object({ applicationId: z.string(), instanceId: z.string() }),
  sum: z.object({
    cpuTimeSec: z.number(),
    allocatedMemory: z.number(),
    allocatedDisk: z.number(),
    txBytes: z.number(),
  }),
});

const UsageResponseSchema = z.object({
  data: z
    .object({
      viewer: z
        .object({
          accounts: z
            .array(z.record(z.string(), z.array(UsageGroupSchema).nullable()).nullable())
            .optional(),
        })
        .optional(),
    })
    .nullish(),
  errors: CloudflareGraphqlErrorsSchema,
});

const SETTINGS_QUERY = cloudflareSettingsQuery(DATASET, 'ContainerUsageAnalyticsSettings');

type UsageGroup = z.infer<typeof UsageGroupSchema>;

type QueryPlan = {
  run: { key: string; instanceId: string };
  window: { start: string; end: string };
  windowIndex: number;
};

function usageQuery(limit: number, plans: QueryPlan[]): string {
  const variableDefinitions = plans
    .map(
      (_plan, index) =>
        `$datetimeStart${index}: Time!\n  $datetimeEnd${index}: Time!\n  $instanceIds${index}: [String!]`
    )
    .join('\n  ');
  const fields = plans
    .map(
      (_plan, index) => `
      u${index}: containersUsageAdaptiveGroups(
        limit: ${limit}
        filter: {
          datetime_geq: $datetimeStart${index}
          datetime_lt: $datetimeEnd${index}
          instanceId_in: $instanceIds${index}
        }
      ) {
        dimensions { applicationId instanceId }
        sum { cpuTimeSec allocatedMemory allocatedDisk txBytes }
      }`
    )
    .join('\n');
  return `
query ContainerUsage(
  $accountTag: String!
  ${variableDefinitions}
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      ${fields}
    }
  }
}`;
}

const REQUIRED_FIELDS = [
  'dimensions_applicationId',
  'dimensions_instanceId',
  'sum_cpuTimeSec',
  'sum_allocatedMemory',
  'sum_allocatedDisk',
  'sum_txBytes',
];

function parseTime(value: string, name: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new ContainerUsageAnalyticsError('invalid_input', `${name} must be an ISO datetime.`);
  }
  return parsed;
}

function windows(startMs: number, endMs: number, maxDurationSeconds: number) {
  const result: Array<{ start: string; end: string }> = [];
  const maxDurationMs = maxDurationSeconds * 1000;
  for (let cursor = startMs; cursor < endMs; cursor += maxDurationMs) {
    result.push({
      start: new Date(cursor).toISOString(),
      end: new Date(Math.min(cursor + maxDurationMs, endMs)).toISOString(),
    });
  }
  return result;
}

function batches<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

const RESPONSE_SIZE_LIMIT = {
  maxBytes: MAX_RAW_RESPONSE_BYTES,
  code: 'raw_response_too_large',
  message: `Cloudflare Analytics response exceeded the ${MAX_RAW_RESPONSE_BYTES}-byte safety limit.`,
};

const RETAINED_RESPONSE_SIZE_LIMIT = {
  maxBytes: MAX_RETAINED_RAW_BYTES,
  code: 'raw_response_too_large',
  message: `Cloudflare Analytics responses exceeded the ${MAX_RETAINED_RAW_BYTES}-byte retained-data limit.`,
};

function validateSettings(settings: ContainerDatasetSettings | undefined) {
  if (!settings) {
    throw new ContainerUsageAnalyticsError(
      'dataset_unavailable',
      `Cloudflare Analytics dataset ${DATASET} is unavailable for this account.`
    );
  }
  if (!settings.enabled) {
    throw new ContainerUsageAnalyticsError(
      'dataset_disabled',
      `Cloudflare Analytics dataset ${DATASET} is disabled for this account.`
    );
  }
  if (settings.maxPageSize < 2) {
    throw new ContainerUsageAnalyticsError(
      'dataset_unavailable',
      `Cloudflare Analytics dataset ${DATASET} has maxPageSize ${settings.maxPageSize}; reconciliation requires at least 2 to detect truncation safely.`
    );
  }
  if (settings.maxNumberOfFields < REQUIRED_FIELDS.length) {
    throw new ContainerUsageAnalyticsError(
      'fields_unavailable',
      `Cloudflare Analytics dataset ${DATASET} does not allow all required fields.`
    );
  }
  const missing = REQUIRED_FIELDS.filter(field => !settings.availableFields.includes(field));
  if (missing.length > 0) {
    throw new ContainerUsageAnalyticsError(
      'fields_unavailable',
      `Cloudflare Analytics dataset ${DATASET} is missing required fields: ${missing.join(', ')}.`
    );
  }
  return settings;
}

export async function queryContainerUsageAnalytics(
  input: ContainerUsageAnalyticsInput,
  options: ContainerUsageAnalyticsOptions = {}
): Promise<ContainerUsageAnalyticsResult> {
  const accountId = options.accountId ?? CLOUDFLARE_ACCOUNT_ID;
  const token = options.apiToken ?? (await readServerSecret('CLOUDFLARE_ANALYTICS_API_TOKEN'));
  if (!accountId) {
    throw new ContainerUsageAnalyticsError(
      'missing_config',
      'CLOUDFLARE_ACCOUNT_ID is not configured. Set it for the web app and retry.'
    );
  }
  if (!token) {
    throw new ContainerUsageAnalyticsError(
      'missing_config',
      'CLOUDFLARE_ANALYTICS_API_TOKEN is not configured. Set an Account Analytics: Read token and retry.'
    );
  }

  const runKeys = new Set<string>();
  const runs = input.runs.map(run => {
    if (!run.key || !run.instanceId) {
      throw new ContainerUsageAnalyticsError(
        'invalid_input',
        'Each run must include a key and instance ID.'
      );
    }
    if (runKeys.has(run.key)) {
      throw new ContainerUsageAnalyticsError('invalid_input', `Duplicate run key: ${run.key}`);
    }
    runKeys.add(run.key);
    const startMs = parseTime(run.start, `start for ${run.key}`);
    const endMs = parseTime(run.end, `end for ${run.key}`);
    if (endMs <= startMs) {
      throw new ContainerUsageAnalyticsError(
        'invalid_input',
        `end must be after start for ${run.key}.`
      );
    }
    return { ...run, startMs, endMs };
  });
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLOUDFLARE_ANALYTICS_TIMEOUT_MS;
  const retainedBytes = { value: 0 };
  const rawResponses: ContainerUsageAnalyticsRawResponse[] = [];
  const issues: string[] = [];
  const partialIds = new Set<string>();
  const unavailableRuns: ContainerUsageAnalyticsResult['usageUnavailableRuns'] = [];

  const settingsBody = await postCloudflareAnalyticsGraphql({
    fetchImpl,
    token,
    timeoutMs,
    query: SETTINGS_QUERY,
    variables: { accountTag: accountId },
    ErrorClass: ContainerUsageAnalyticsError,
    responseSizeLimit: RESPONSE_SIZE_LIMIT,
    retainedSizeLimit: { retainedBytes, ...RETAINED_RESPONSE_SIZE_LIMIT },
  });
  const settingsResponse = SettingsResponseSchema.safeParse(settingsBody);
  if (!settingsResponse.success) {
    throw new ContainerUsageAnalyticsError(
      'invalid_response_shape',
      'Cloudflare Analytics settings response had an unexpected shape.'
    );
  }
  rawResponses.push({
    dataset: 'settings',
    batchIndex: 0,
    queries: [],
    body: settingsBody,
  });
  const hasSettingsErrors = !!settingsResponse.data.errors?.length;
  const account = settingsResponse.data.data?.viewer?.accounts?.[0];
  if (!account) {
    throw new ContainerUsageAnalyticsError(
      hasSettingsErrors ? 'graphql_error' : 'account_not_found',
      hasSettingsErrors
        ? 'Cloudflare Analytics settings query failed.'
        : 'Cloudflare Analytics returned no account for CLOUDFLARE_ACCOUNT_ID.'
    );
  }
  const settings = validateSettings(account.settings?.containersUsageAdaptiveGroups);
  if (hasSettingsErrors) {
    issues.push('Settings query reported GraphQL errors.');
    for (const run of runs) partialIds.add(run.key);
  }

  const nowMs = (options.now ?? (() => new Date()))().getTime();
  const oldestAllowedMs = nowMs - settings.notOlderThan * 1000;
  const settingsSummary = { containersUsageAdaptiveGroups: settings };
  if (runs.length === 0) {
    return {
      rows: [],
      partial: issues.length > 0,
      usagePartialRunKeys: [],
      usageUnavailableRuns: [],
      issues,
      settings: settingsSummary,
      rawResponses,
    };
  }

  const queryPlans = runs.flatMap(run => {
    if (run.endMs <= oldestAllowedMs) {
      unavailableRuns.push({ runKey: run.key, reason: 'outside_retention' });
      issues.push(`Run ${run.key} is outside Cloudflare Analytics retention.`);
      return [];
    }
    const effectiveStartMs = Math.max(run.startMs, oldestAllowedMs);
    if (effectiveStartMs !== run.startMs) {
      issues.push(`Run ${run.key} covers only retained Cloudflare Analytics data.`);
      partialIds.add(run.key);
    }
    return windows(effectiveStartMs, run.endMs, settings.maxDuration).map(
      (window, windowIndex) => ({
        run,
        window,
        windowIndex,
      })
    );
  });
  if (queryPlans.length > MAX_PROVIDER_QUERY_PLANS) {
    throw new ContainerUsageAnalyticsError(
      'request_limit_exceeded',
      `The selected runs require ${queryPlans.length} Cloudflare Analytics query plans (max ${MAX_PROVIDER_QUERY_PLANS}). Select fewer or shorter runs and retry.`
    );
  }

  const rows = new Map<string, ContainerUsageAnalyticsRow>();
  const queryBatches = batches(queryPlans, MAX_RUN_WINDOWS_PER_REQUEST);
  type PreparedUsageOutcome =
    | {
        plan: QueryPlan;
        groups: null;
        partial: true;
        issue: string;
      }
    | {
        plan: QueryPlan;
        groups: UsageGroup[];
        partial: boolean;
        issue: string | undefined;
      };
  type PreparedBatch = {
    body: unknown;
    queries: ContainerUsageAnalyticsRawResponse['queries'];
    outcomes: PreparedUsageOutcome[];
  };
  const prepareUsageBatch = async (batch: QueryPlan[]): Promise<PreparedBatch> => {
    const variables: Record<string, unknown> = { accountTag: accountId };
    for (let index = 0; index < batch.length; index += 1) {
      const plan = batch[index];
      if (!plan) continue;
      variables[`datetimeStart${index}`] = plan.window.start;
      variables[`datetimeEnd${index}`] = plan.window.end;
      variables[`instanceIds${index}`] = [plan.run.instanceId];
    }
    const body = await postCloudflareAnalyticsGraphql({
      fetchImpl,
      token,
      timeoutMs,
      query: usageQuery(settings.maxPageSize, batch),
      variables,
      ErrorClass: ContainerUsageAnalyticsError,
      responseSizeLimit: RESPONSE_SIZE_LIMIT,
      retainedSizeLimit: { retainedBytes, ...RETAINED_RESPONSE_SIZE_LIMIT },
    });
    const response = UsageResponseSchema.safeParse(body);
    if (!response.success) {
      throw new ContainerUsageAnalyticsError(
        'invalid_response_shape',
        'Cloudflare Analytics usage response had an unexpected shape.'
      );
    }
    const errorDetails = response.data.errors ?? [];
    const account = response.data.data?.viewer?.accounts?.[0];
    const unscopedErrors = errorDetails.filter(
      error => !error.path?.some(part => typeof part === 'string' && /^u\d+$/.test(part))
    );
    if (unscopedErrors.length > 0 && batch.length > 1) {
      throw new ContainerUsageAnalyticsError(
        'graphql_error',
        'Cloudflare Analytics returned an unscoped batch error.'
      );
    }
    if (!account) {
      throw new ContainerUsageAnalyticsError(
        'graphql_error',
        errorDetails.length > 0
          ? 'Cloudflare Analytics usage query failed.'
          : 'Cloudflare Analytics usage query returned no account data.'
      );
    }
    const outcomes: PreparedUsageOutcome[] = [];
    for (let index = 0; index < batch.length; index += 1) {
      const plan = batch[index];
      if (!plan) continue;
      const alias = `u${index}`;
      const groups = account[alias];
      const aliasErrors = errorDetails.filter(error => {
        const errorAlias = error.path?.find(
          part => typeof part === 'string' && /^u\d+$/.test(part)
        );
        return errorAlias === alias || errorAlias === undefined;
      });
      const aliasPartial = aliasErrors.length > 0;
      if (groups === null || groups === undefined) {
        if (!aliasPartial) {
          throw new ContainerUsageAnalyticsError(
            'invalid_response_shape',
            `Cloudflare Analytics usage response omitted ${alias}.`
          );
        }
        outcomes.push({
          plan,
          groups: null,
          partial: true,
          issue: `${DATASET} run ${plan.run.key} window ${plan.windowIndex} returned no usable data.`,
        });
        continue;
      }
      const partial = aliasPartial || groups.length >= settings.maxPageSize;
      outcomes.push({
        plan,
        groups,
        partial,
        issue: partial
          ? aliasPartial
            ? `${DATASET} run ${plan.run.key} window ${plan.windowIndex} returned partial data.`
            : `${DATASET} run ${plan.run.key} window ${plan.windowIndex} reached the page limit.`
          : undefined,
      });
    }
    return {
      body,
      queries: batch.map((plan, index) => ({
        alias: `u${index}`,
        runKey: plan.run.key,
        windowIndex: plan.windowIndex,
        window: plan.window,
      })),
      outcomes,
    };
  };
  const batchResults: Array<PreparedBatch | undefined> = new Array(queryBatches.length);
  let nextBatchIndex = 0;
  let abortError: unknown;
  let aborted = false;
  const worker = async (): Promise<void> => {
    while (!aborted) {
      const batchIndex = nextBatchIndex;
      if (batchIndex >= queryBatches.length) return;
      nextBatchIndex += 1;
      const batch = queryBatches[batchIndex];
      if (!batch) return;
      try {
        batchResults[batchIndex] = await prepareUsageBatch(batch);
      } catch (error) {
        if (!aborted) {
          aborted = true;
          abortError = error;
        }
        return;
      }
    }
  };
  const workerCount = Math.min(MAX_USAGE_BATCH_CONCURRENCY, queryBatches.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (aborted) throw abortError;

  for (let batchIndex = 0; batchIndex < batchResults.length; batchIndex += 1) {
    const prepared = batchResults[batchIndex];
    if (!prepared) continue;
    rawResponses.push({
      dataset: DATASET,
      batchIndex: batchIndex + 1,
      queries: prepared.queries,
      body: prepared.body,
    });
    for (const outcome of prepared.outcomes) {
      const plan = outcome.plan;
      if (outcome.partial) partialIds.add(plan.run.key);
      if (outcome.issue !== undefined) issues.push(outcome.issue);
      if (!outcome.groups) continue;
      for (const group of outcome.groups) {
        const key = `${plan.run.key}\0${group.dimensions.applicationId}\0${group.dimensions.instanceId}`;
        const existing = rows.get(key);
        if (existing) {
          existing.usage.cpuTimeSec += group.sum.cpuTimeSec;
          existing.usage.allocatedMemory += group.sum.allocatedMemory;
          existing.usage.allocatedDisk += group.sum.allocatedDisk;
          existing.usage.txBytes += group.sum.txBytes;
        } else {
          rows.set(key, {
            runKey: plan.run.key,
            applicationId: group.dimensions.applicationId,
            instanceId: group.dimensions.instanceId,
            usage: { ...group.sum },
          });
        }
      }
    }
  }

  return {
    rows: [...rows.values()].sort(
      (a, b) =>
        a.runKey.localeCompare(b.runKey) ||
        a.applicationId.localeCompare(b.applicationId) ||
        a.instanceId.localeCompare(b.instanceId)
    ),
    partial: partialIds.size > 0 || unavailableRuns.length > 0,
    usagePartialRunKeys: [...partialIds].sort(),
    usageUnavailableRuns: unavailableRuns.sort((a, b) => a.runKey.localeCompare(b.runKey)),
    issues,
    settings: settingsSummary,
    rawResponses,
  };
}
