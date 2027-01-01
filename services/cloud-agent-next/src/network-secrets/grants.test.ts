import { describe, expect, it } from 'vitest';
import { CLOUD_AGENT_SESSION_SYNC_ORIGIN } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { NetworkSecretConfigurationError } from './errors.js';
import {
  mintNetworkSecretGrants,
  networkSecretExcludedUrls,
  networkSecretInfrastructureUrls,
} from './grants.js';

const installation = '00000000-0000-4000-8000-000000000001';
const awsRef = {
  installation,
  parameter: `/kilo/${installation}/secrets/00000000-0000-4000-8000-000000000002`,
  version: 1,
};

const env = {
  KILOCODE_BACKEND_BASE_URL: 'https://backend.example.com',
  KILO_OPENROUTER_BASE: 'https://provider.example.com',
  KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
  WORKER_URL: 'https://worker.example.com',
};

const token = 'https://token-provider.example.com:token-value';

function snapshot(host: string) {
  return {
    SERVICE_TOKEN: {
      aws: awsRef,
      allowedHosts: [host],
      locations: ['header'],
    },
  };
}

describe('networkSecretInfrastructureUrls', () => {
  it('keeps configured infrastructure and adds the token-encoded provider URL', () => {
    expect(networkSecretInfrastructureUrls(env, token)).toEqual([
      'https://backend.example.com',
      'https://provider.example.com',
      'https://ingest.example.com',
      'https://token-provider.example.com',
      CLOUD_AGENT_SESSION_SYNC_ORIGIN,
      'https://worker.example.com',
    ]);
  });

  it('deduplicates configured targets without a token or with an ordinary token', () => {
    expect(networkSecretInfrastructureUrls(env)).toEqual([
      'https://backend.example.com',
      'https://provider.example.com',
      'https://ingest.example.com',
      CLOUD_AGENT_SESSION_SYNC_ORIGIN,
      'https://worker.example.com',
    ]);
    expect(
      networkSecretInfrastructureUrls(
        { ...env, KILO_OPENROUTER_BASE: env.KILOCODE_BACKEND_BASE_URL },
        'ordinary-token'
      )
    ).toEqual([
      'https://backend.example.com',
      'https://ingest.example.com',
      CLOUD_AGENT_SESSION_SYNC_ORIGIN,
      'https://worker.example.com',
    ]);
    expect(
      networkSecretInfrastructureUrls(env, 'https://provider.example.com:token-value')
    ).toEqual(networkSecretInfrastructureUrls(env));
  });

  it('fails closed on invalid environment or token-encoded targets', () => {
    expect(() =>
      networkSecretInfrastructureUrls({
        ...env,
        KILOCODE_BACKEND_BASE_URL: 'http://remote.example.com',
      })
    ).toThrow(NetworkSecretConfigurationError);
    expect(() =>
      networkSecretInfrastructureUrls(env, 'https://provider.example.com/%2f:token-value')
    ).toThrow(NetworkSecretConfigurationError);
  });
});

describe('networkSecretExcludedUrls', () => {
  it('refuses secrets targeting either the configured or token-encoded provider host', () => {
    const source = {
      userId: 'user-1',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      kiloToken: token,
    };
    const excludedUrls = networkSecretExcludedUrls(env, source);

    expect(() =>
      mintNetworkSecretGrants('ses-1', snapshot('provider.example.com'), excludedUrls)
    ).toThrow(NetworkSecretConfigurationError);
    expect(() =>
      mintNetworkSecretGrants('ses-1', snapshot('token-provider.example.com'), excludedUrls)
    ).toThrow(NetworkSecretConfigurationError);
  });

  it('still mints secrets targeting an unrelated host', () => {
    const source = {
      userId: 'user-1',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      kiloToken: token,
    };
    const grants = mintNetworkSecretGrants(
      'ses-1',
      snapshot('api.example.com'),
      networkSecretExcludedUrls(env, source)
    );

    expect(grants).toHaveLength(1);
    expect(grants[0]?.key).toBe('SERVICE_TOKEN');
  });
});
