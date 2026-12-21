import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Secrets, SecretsValues } from '@kilocode/secrets-client';
import type * as SecretsClient from '@kilocode/secrets-client';

const mocks = vi.hoisted(() => ({ workerSecretsFor: vi.fn() }));

vi.mock('@kilocode/secrets-client', async () => {
  const actual = await vi.importActual<typeof SecretsClient>('@kilocode/secrets-client');
  return { ...actual, workerSecretsFor: mocks.workerSecretsFor };
});

import { readCloudAgentNextAttachmentsR2Credentials } from './secrets';

const ID = 'R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID';
const SECRET = 'R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY';
const PHASE_ONE = '0ebd35a0ab4771f6d230dd09364e0cc0';

function snapshot(values: Record<string, string>, missing: string[] = []): SecretsValues {
  return {
    etag: '"etag"',
    fetchedAt: '2026-12-07T00:00:00.000Z',
    stale: false,
    values,
    missing: new Set(missing),
  };
}

function client(getMany: Mock) {
  const get = vi.fn();
  mocks.workerSecretsFor.mockReturnValue({ get, getMany } as unknown as Secrets);
  return { get };
}

const env = {
  SECRETS_SOURCE: 'sts',
  STS: { getBundle: vi.fn() },
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
};

beforeEach(() => {
  mocks.workerSecretsFor.mockReset();
});

describe('readCloudAgentNextAttachmentsR2Credentials', () => {
  it('reads both halves from one getMany snapshot and never a separate read', async () => {
    const getMany = vi.fn(async () => snapshot({ [ID]: 'bundle-id', [SECRET]: 'bundle-secret' }));
    const { get } = client(getMany);

    await expect(readCloudAgentNextAttachmentsR2Credentials(env)).resolves.toEqual({
      accessKeyId: 'bundle-id',
      secretAccessKey: 'bundle-secret',
    });
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany).toHaveBeenCalledWith([ID, SECRET], undefined);
    expect(get).not.toHaveBeenCalled();
  });

  it('never pairs halves from two bundle versions across a rotation', async () => {
    client(
      vi
        .fn()
        .mockResolvedValueOnce(snapshot({ [ID]: 'old-id', [SECRET]: 'old-secret' }))
        .mockResolvedValueOnce(snapshot({ [ID]: 'new-id', [SECRET]: 'new-secret' }))
    );

    await expect(readCloudAgentNextAttachmentsR2Credentials(env)).resolves.toEqual({
      accessKeyId: 'old-id',
      secretAccessKey: 'old-secret',
    });
    await expect(readCloudAgentNextAttachmentsR2Credentials(env)).resolves.toEqual({
      accessKeyId: 'new-id',
      secretAccessKey: 'new-secret',
    });
  });

  it('serves the phase-one id only when the snapshot marks it missing', async () => {
    client(vi.fn(async () => snapshot({ [SECRET]: 'bundle-secret' }, [ID])));

    await expect(readCloudAgentNextAttachmentsR2Credentials(env)).resolves.toEqual({
      accessKeyId: PHASE_ONE,
      secretAccessKey: 'bundle-secret',
    });
  });

  it('fails closed when the snapshot does not grant the id', async () => {
    client(vi.fn(async () => snapshot({ [SECRET]: 'bundle-secret' })));

    await expect(readCloudAgentNextAttachmentsR2Credentials(env)).resolves.toBeUndefined();
  });

  it('fails closed when the bundle read fails', async () => {
    client(
      vi.fn(async () => {
        throw new Error('STS unavailable');
      })
    );

    await expect(readCloudAgentNextAttachmentsR2Credentials(env)).resolves.toBeUndefined();
  });
});
