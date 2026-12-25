import { describe, expect, it } from 'vitest';
import {
  UTS_SECRET_ALIASES,
  UTS_SECRET_NAMES,
  WORKER_SECRET_CONTRACTS,
  workerSecretPolicyGrants,
  type WorkerSecretContract,
  type WorkerSecretWorkload,
} from './worker-secrets';

const WORKLOADS = Object.keys(WORKER_SECRET_CONTRACTS) as WorkerSecretWorkload[];

describe('WORKER_SECRET_CONTRACTS', () => {
  it.each(WORKLOADS)(
    '%s declares no duplicate secret names and a complete binding map',
    workload => {
      const contract: WorkerSecretContract = WORKER_SECRET_CONTRACTS[workload];
      expect(new Set(contract.secrets).size).toBe(contract.secrets.length);
      if (contract.bindings !== undefined) {
        expect(Object.keys(contract.bindings).sort()).toEqual([...contract.secrets].sort());
        for (const binding of Object.values(contract.bindings)) {
          expect(contract.secrets).toContain(binding.replace(/_PROD$/, ''));
        }
      }
      for (const name of contract.nonProductionReaderNames ?? []) {
        expect(contract.secrets).toContain(name);
      }
      for (const name of contract.localOnlySecrets ?? []) {
        expect(contract.secrets).toContain(name);
      }
      for (const name of Object.keys(contract.productionAliases ?? {})) {
        expect(contract.secrets).toContain(name);
      }
    }
  );

  it('keeps the UTS secret names and aliases as the canonical exported lists', () => {
    expect(WORKER_SECRET_CONTRACTS.uts.secrets).toBe(UTS_SECRET_NAMES);
    expect(WORKER_SECRET_CONTRACTS.uts.productionAliases).toBe(UTS_SECRET_ALIASES);
  });

  it.each(WORKLOADS)(
    '%s derives base secrets disjoint from its separate grant fields',
    workload => {
      const contract: WorkerSecretContract = WORKER_SECRET_CONTRACTS[workload];
      const grants = workerSecretPolicyGrants(workload);
      const separate = new Set<string>([
        ...(contract.localOnlySecrets ?? []),
        ...(contract.nonProductionReaderNames ?? []),
        ...(contract.productionSecrets ?? []),
      ]);
      expect(grants.secrets.filter(name => separate.has(name))).toEqual([]);
      expect(new Set(grants.secrets).size).toBe(grants.secrets.length);
    }
  );

  it('derives the production-only grants and aliases from the same declaration', () => {
    expect(workerSecretPolicyGrants('uts')).toEqual({
      secrets: UTS_SECRET_NAMES.filter(name => name !== 'UTS_RUNTIME_DELEGATION_PEPPER'),
      environmentGrants: {
        production: {
          secrets: ['UTS_RUNTIME_DELEGATION_PEPPER'],
          aliases: { ...UTS_SECRET_ALIASES },
        },
      },
    });
    expect(workerSecretPolicyGrants('security-auto-analysis')).toEqual({
      secrets: ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'],
      environmentGrants: {
        production: { secrets: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET'] },
      },
    });
    expect(workerSecretPolicyGrants('session-ingest')).toEqual({
      secrets: ['NEXTAUTH_SECRET', 'SESSION_SHARE_JWT_SECRET'],
      environmentGrants: {},
    });
    expect(workerSecretPolicyGrants('session-sync')).toEqual({
      secrets: ['NEXTAUTH_SECRET', 'SESSION_SYNC_SECRET', 'CLIENT_GEO_HASH_KEY'],
      environmentGrants: {},
    });
    expect(workerSecretPolicyGrants('user-data-export')).toEqual({
      secrets: ['NEXTAUTH_SECRET', 'USER_DATA_EXPORT_DISPATCH_SECRET', 'CLIENT_GEO_HASH_KEY'],
      localOnlySecrets: ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
      environmentGrants: {},
    });
  });
});
