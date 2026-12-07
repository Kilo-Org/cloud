import { describe, expect, it } from 'vitest';
import { getNorthflankConfig, northflankClientConfig, NORTHFLANK_API_BASE } from './config';

const baseEnv = {
  NF_API_TOKEN: 'nf-token',
  NF_REGION: 'us-central',
  NF_DEPLOYMENT_PLAN: 'nf-compute-200',
  NF_EDGE_HEADER_NAME: 'x-kiloclaw-edge',
  NF_EDGE_HEADER_VALUE: 'edge-secret',
};

describe('getNorthflankConfig', () => {
  it('reads required Northflank env and applies defaults', async () => {
    expect(await getNorthflankConfig(baseEnv as never)).toEqual({
      apiToken: 'nf-token',
      apiBase: NORTHFLANK_API_BASE,
      teamId: null,
      region: 'us-central',
      deploymentPlan: 'nf-compute-200',
      deploymentPlans: {
        'perf-1-3': 'nf-compute-200',
        'perf-4-8': 'nf-compute-400',
        'perf-4-16': 'nf-compute-400-16',
      },
      storageClassName: 'nf-multi-rw',
      storageAccessMode: 'ReadWriteMany',
      volumeSizeMb: 10240,
      ephemeralStorageMb: 10240,
      edgeHeaderName: 'x-kiloclaw-edge',
      edgeHeaderValue: 'edge-secret',
      imagePathTemplate: null,
      imageCredentialsId: null,
    });
  });

  it('accepts optional Northflank overrides', async () => {
    expect(
      await getNorthflankConfig({
        ...baseEnv,
        NF_API_BASE: 'https://northflank.test/v1',
        NF_TEAM_ID: 'team-1',
        NF_STORAGE_CLASS_NAME: 'nf-ssd-rwo',
        NF_STORAGE_ACCESS_MODE: 'ReadWriteOnce',
        NF_VOLUME_SIZE_MB: '20480',
        NF_EPHEMERAL_STORAGE_MB: '4096',
        NF_IMAGE_PATH_TEMPLATE: 'ghcr.io/kilo-org/kiloclaw:{tag}',
        NF_IMAGE_CREDENTIALS_ID: 'credential-1',
      } as never)
    ).toEqual({
      apiToken: 'nf-token',
      apiBase: 'https://northflank.test/v1',
      teamId: 'team-1',
      region: 'us-central',
      deploymentPlan: 'nf-compute-200',
      deploymentPlans: {
        'perf-1-3': 'nf-compute-200',
        'perf-4-8': 'nf-compute-400',
        'perf-4-16': 'nf-compute-400-16',
      },
      storageClassName: 'nf-ssd-rwo',
      storageAccessMode: 'ReadWriteOnce',
      volumeSizeMb: 20480,
      ephemeralStorageMb: 4096,
      edgeHeaderName: 'x-kiloclaw-edge',
      edgeHeaderValue: 'edge-secret',
      imagePathTemplate: 'ghcr.io/kilo-org/kiloclaw:{tag}',
      imageCredentialsId: 'credential-1',
    });
  });

  it('rejects missing required Northflank env', async () => {
    await expect(getNorthflankConfig({ ...baseEnv, NF_API_TOKEN: '' } as never)).rejects.toThrow(
      'NF_API_TOKEN is not configured'
    );
  });

  it('rejects invalid numeric overrides', async () => {
    await expect(
      getNorthflankConfig({ ...baseEnv, NF_VOLUME_SIZE_MB: 'ten' } as never)
    ).rejects.toThrow('NF_VOLUME_SIZE_MB must be a positive integer');
  });

  it('accepts explicit per-tier deployment plan overrides', async () => {
    expect(
      (
        await getNorthflankConfig({
          ...baseEnv,
          NF_DEPLOYMENT_PLAN_PERF_1_3: 'custom-1-3',
          NF_DEPLOYMENT_PLAN_PERF_4_8: 'custom-4-8',
          NF_DEPLOYMENT_PLAN_PERF_4_16: 'custom-4-16',
        } as never)
      ).deploymentPlans
    ).toEqual({
      'perf-1-3': 'custom-1-3',
      'perf-4-8': 'custom-4-8',
      'perf-4-16': 'custom-4-16',
    });
  });
});

describe('northflankClientConfig', () => {
  it('redacts the ingress edge header value from every Northflank client', async () => {
    expect(await northflankClientConfig(baseEnv as never)).toEqual({
      ...(await getNorthflankConfig(baseEnv as never)),
      redactValues: ['edge-secret'],
    });
  });
});
