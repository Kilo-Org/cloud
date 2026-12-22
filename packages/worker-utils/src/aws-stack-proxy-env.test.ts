import { describe, expect, it } from 'vitest';
import {
  awsStackProxyEnvKeySchemas,
  awsStackProxyEnvV1Schema,
  awsStackProxyEnvV2Schema,
  awsStackProxyEnvV3Schema,
  awsStackProxyEnvVersions,
} from './aws-stack-proxy-env.js';
import {
  awsStackProxyInstallationIdSchema,
  awsStackProxyVersionSchema,
} from './aws-stack-proxy.js';

const v1 = {
  KILO_ORIGIN: 'https://cloud-agent.example.com',
  KILO_INSTALLATION_ID: '00000000-0000-4000-8000-000000000001',
  KILO_PROXY_ADDRESS: '10.84.0.10',
  KILO_LAUNCH_BUCKET: 'kilo-artifacts-example',
  KILO_KMS_KEY_ARN: 'arn:aws:kms:us-east-1:123456789012:key/00000000-0000-4000-8000-000000000002',
};
const v2 = {
  ...v1,
  KILO_EGRESS_ALLOCATION_ID: 'eipalloc-0123456789abcdef0',
  KILO_PROXY_RELEASE_PARAM: '/kilo/00000000-0000-4000-8000-000000000001/proxy-release',
  KILO_STACK_NAME: 'kilo-00000000000000000000000000000001',
  KILO_PROXY_RESOURCE_ID: 'ProxyInstance',
  KILO_PUBLIC_SUBNET_ID: 'subnet-0123456789abcdef0',
};
const v3 = { ...v2, KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT: 'false' };

describe('stack proxy user-data environment contract', () => {
  it('pins the versioned header and ordered key lists', () => {
    expect(awsStackProxyEnvVersions.v1.header).toBe('#kilo-proxy-env v1');
    expect(awsStackProxyEnvVersions.v2.header).toBe('#kilo-proxy-env v2');
    expect(awsStackProxyEnvVersions.v3.header).toBe('#kilo-proxy-env v3');
    expect([...awsStackProxyEnvVersions.v1.keys]).toEqual(Object.keys(v1));
    expect([...awsStackProxyEnvVersions.v2.keys]).toEqual(Object.keys(v2));
    expect([...awsStackProxyEnvVersions.v3.keys]).toEqual(Object.keys(v3));
  });

  it('keeps one schema per key and only schema keys in the versioned contract', () => {
    const keys = [...awsStackProxyEnvVersions.v3.keys];
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(Object.keys(awsStackProxyEnvKeySchemas).sort());
  });

  it('accepts v1 user data and preserves non-strict process environment parsing', () => {
    expect(awsStackProxyEnvV1Schema.parse(v1)).toEqual(v1);
    expect(awsStackProxyEnvV1Schema.parse({ ...v1, UNRELATED: 'ignored' })).toEqual(v1);
  });

  it('keeps v2 user data valid without the v3 key', () => {
    expect(awsStackProxyEnvV2Schema.parse(v2)).toEqual(v2);
    expect(awsStackProxyEnvV2Schema.parse({ ...v2, UNRELATED: 'ignored' })).toEqual(v2);
  });

  it('requires every v3 key and ignores unrelated process environment variables', () => {
    expect(awsStackProxyEnvV3Schema.parse(v3)).toEqual(v3);
    expect(awsStackProxyEnvV3Schema.parse({ ...v3, UNRELATED: 'ignored' })).toEqual(v3);
    for (const key of Object.keys(v3) as Array<keyof typeof v3>) {
      const withoutKey = Object.fromEntries(
        Object.entries(v3).filter(([entryKey]) => entryKey !== key)
      );
      expect(awsStackProxyEnvV3Schema.safeParse(withoutKey).success).toBe(false);
    }
  });

  it('rejects unsafe values for each versioned key', () => {
    const invalid: Record<keyof typeof v3, string[]> = {
      KILO_ORIGIN: [''],
      KILO_INSTALLATION_ID: ['not-a-uuid'],
      KILO_PROXY_ADDRESS: ['999.1.1.1'],
      KILO_LAUNCH_BUCKET: ['Bad_Bucket'],
      KILO_KMS_KEY_ARN: ['arn:aws:kms:us-east-1:12345:key/not-a-key'],
      KILO_EGRESS_ALLOCATION_ID: ['eipalloc-nope'],
      KILO_PROXY_RELEASE_PARAM: [''],
      KILO_STACK_NAME: ['', 'x'.repeat(129)],
      KILO_PROXY_RESOURCE_ID: ['', 'x'.repeat(129)],
      KILO_PUBLIC_SUBNET_ID: ['subnet-nope'],
      KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT: ['', 'yes', 'TRUE', '1'],
    };
    for (const [key, values] of Object.entries(invalid) as Array<[keyof typeof v3, string[]]>) {
      for (const value of values) {
        const schema =
          key in v1
            ? awsStackProxyEnvV1Schema
            : key in v2
              ? awsStackProxyEnvV2Schema
              : awsStackProxyEnvV3Schema;
        const input = { ...(key in v1 ? v1 : key in v2 ? v2 : v3), [key]: value };
        expect(schema.safeParse(input).success, `${key}=${value}`).toBe(false);
      }
    }
  });

  it('keeps the existing public exports compatible', () => {
    expect(awsStackProxyInstallationIdSchema.safeParse(v1.KILO_INSTALLATION_ID).success).toBe(true);
    expect(awsStackProxyVersionSchema.safeParse('2026.12.20-1').success).toBe(true);
  });
});
