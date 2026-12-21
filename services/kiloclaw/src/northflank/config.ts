import { readProviderSecret } from '../secrets';
import type { KiloClawEnv } from '../types';
import type { NorthflankClientConfig } from './client';
import type { InstanceTierKey } from '@kilocode/kiloclaw-instance-tiers';

export const NORTHFLANK_API_BASE = 'https://api.northflank.com/v1';
const DEFAULT_NORTHFLANK_DEPLOYMENT_PLAN_PERF_1_3 = 'nf-compute-200';
const DEFAULT_NORTHFLANK_DEPLOYMENT_PLAN_PERF_4_8 = 'nf-compute-400';
const DEFAULT_NORTHFLANK_DEPLOYMENT_PLAN_PERF_4_16 = 'nf-compute-400-16';

export type NorthflankConfig = {
  apiToken: string;
  apiBase: string;
  teamId: string | null;
  region: string;
  deploymentPlan: string;
  deploymentPlans: Partial<Record<InstanceTierKey, string>>;
  storageClassName: string;
  storageAccessMode: string;
  volumeSizeMb: number;
  ephemeralStorageMb: number;
  edgeHeaderName: string;
  edgeHeaderValue: string;
  imagePathTemplate: string | null;
  imageCredentialsId: string | null;
};

function requiredEnv(env: KiloClawEnv, key: keyof KiloClawEnv): string {
  const value = env[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${String(key)} is not configured`);
  }
  return value;
}

function optionalEnv(env: KiloClawEnv, key: keyof KiloClawEnv): string | null {
  const value = env[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function positiveIntegerEnv(
  env: KiloClawEnv,
  key: keyof KiloClawEnv,
  defaultValue: number
): number {
  const value = optionalEnv(env, key);
  if (!value) return defaultValue;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${String(key)} must be a positive integer`);
  }
  return parsed;
}

export async function northflankIngressHeader(env: KiloClawEnv) {
  const edgeHeaderValue = await readProviderSecret(env, 'NF_EDGE_HEADER_VALUE');
  if (!edgeHeaderValue?.trim()) throw new Error('NF_EDGE_HEADER_VALUE is not configured');
  return { edgeHeaderName: requiredEnv(env, 'NF_EDGE_HEADER_NAME'), edgeHeaderValue };
}

export async function getNorthflankConfig(env: KiloClawEnv): Promise<NorthflankConfig> {
  const [apiToken, ingressHeader] = await Promise.all([
    readProviderSecret(env, 'NF_API_TOKEN'),
    northflankIngressHeader(env),
  ]);
  if (!apiToken?.trim()) throw new Error('NF_API_TOKEN is not configured');
  return {
    apiToken,
    apiBase: optionalEnv(env, 'NF_API_BASE') ?? NORTHFLANK_API_BASE,
    teamId: optionalEnv(env, 'NF_TEAM_ID'),
    region: requiredEnv(env, 'NF_REGION'),
    deploymentPlan: requiredEnv(env, 'NF_DEPLOYMENT_PLAN'),
    deploymentPlans: {
      'perf-1-3':
        optionalEnv(env, 'NF_DEPLOYMENT_PLAN_PERF_1_3') ??
        DEFAULT_NORTHFLANK_DEPLOYMENT_PLAN_PERF_1_3,
      'perf-4-8':
        optionalEnv(env, 'NF_DEPLOYMENT_PLAN_PERF_4_8') ??
        DEFAULT_NORTHFLANK_DEPLOYMENT_PLAN_PERF_4_8,
      'perf-4-16':
        optionalEnv(env, 'NF_DEPLOYMENT_PLAN_PERF_4_16') ??
        DEFAULT_NORTHFLANK_DEPLOYMENT_PLAN_PERF_4_16,
    },
    storageClassName: optionalEnv(env, 'NF_STORAGE_CLASS_NAME') ?? 'nf-multi-rw',
    storageAccessMode: optionalEnv(env, 'NF_STORAGE_ACCESS_MODE') ?? 'ReadWriteMany',
    volumeSizeMb: positiveIntegerEnv(env, 'NF_VOLUME_SIZE_MB', 10240),
    ephemeralStorageMb: positiveIntegerEnv(env, 'NF_EPHEMERAL_STORAGE_MB', 10240),
    ...ingressHeader,
    imagePathTemplate: optionalEnv(env, 'NF_IMAGE_PATH_TEMPLATE'),
    imageCredentialsId: optionalEnv(env, 'NF_IMAGE_CREDENTIALS_ID'),
  };
}

export function resolveNorthflankPlan(config: NorthflankConfig, tier: InstanceTierKey): string {
  return config.deploymentPlans[tier] ?? config.deploymentPlan;
}

export async function northflankClientConfig(env: KiloClawEnv): Promise<NorthflankClientConfig> {
  const base = await getNorthflankConfig(env);
  // Always redact the edge-header secret: it's sent in request bodies
  // (buildPortSecurity) under a non-sensitive key name (`value`), so
  // redactUnknown's key-based heuristic does not catch it. Without this,
  // Northflank 4xx/5xx responses that echo the submitted payload would
  // leak the value into [northflank] api_request_failed logs and
  // NorthflankApiError bodies.
  const redactValues = [base.edgeHeaderValue].filter(value => value.length > 0);
  return { ...base, redactValues };
}
