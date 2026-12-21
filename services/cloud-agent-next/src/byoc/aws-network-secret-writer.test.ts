import { describe, expect, it } from 'vitest';
import { createAwsNetworkSecretWriter } from './aws-network-secret-writer.js';

const installation = '0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e';
const otherInstallation = '1c8e2d0f-3a5b-4d9c-8f2e-4b6a8d0c2e3f';

function writer(
  answer: (target: string, body: Record<string, unknown>) => Response | Promise<Response>
) {
  const calls: Array<{ target: string; body: Record<string, unknown> }> = [];
  const ssm = createAwsNetworkSecretWriter({
    credentials: { accessKeyId: 'ASIATEST000000000000', secretAccessKey: 'test-secret' },
    region: 'us-east-1',
    installation,
    fetch: async request => {
      const target = request.headers.get('x-amz-target') ?? '';
      const body = (await request.json()) as Record<string, unknown>;
      calls.push({ target, body });
      return answer(target, body);
    },
  });
  return { ssm, calls };
}

describe('AWS network secret writer', () => {
  it('keeps a secret name across values and names a secret from another stack again', async () => {
    let version = 0;
    const { ssm, calls } = writer(() => Response.json({ Version: ++version, Tier: 'Standard' }));
    const signal = AbortSignal.timeout(5_000);
    const first = await ssm.put('invented-value-1', undefined, signal);
    expect(first).toMatchObject({ installation, version: 1 });
    expect(first.parameter).toMatch(new RegExp(`^/kilo/${installation}/secrets/[0-9a-f-]{36}$`));
    expect(calls[0]).toEqual({
      target: 'AmazonSSM.PutParameter',
      body: {
        Name: first.parameter,
        Value: 'invented-value-1',
        Type: 'SecureString',
        KeyId: `alias/kilo-${installation}`,
        Overwrite: true,
        Tier: 'Intelligent-Tiering',
      },
    });

    await expect(ssm.put('invented-value-2', first, signal)).resolves.toEqual({
      ...first,
      version: 2,
    });
    const moved = await ssm.put(
      'invented-value-3',
      {
        installation: otherInstallation,
        parameter: `/kilo/${otherInstallation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e1b`,
        version: 4,
      },
      signal
    );
    expect(moved.installation).toBe(installation);
    expect(moved.parameter).not.toBe(first.parameter);
    expect(moved.parameter.startsWith(`/kilo/${installation}/secrets/`)).toBe(true);
  });

  it('deletes only this stack parameters and treats a missing one as deleted', async () => {
    const { ssm, calls } = writer((_target, body) =>
      String(body.Name).endsWith('0e1b')
        ? Response.json(
            { __type: 'com.amazonaws.ssm#ParameterNotFound' },
            { status: 400, headers: { 'x-amzn-errortype': 'ParameterNotFound:' } }
          )
        : Response.json({})
    );
    const own = `/kilo/${installation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e1a`;
    const missing = `/kilo/${installation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e1b`;
    const foreign = `/kilo/${otherInstallation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e1c`;
    await ssm.delete([own, missing, foreign, own], AbortSignal.timeout(5_000));
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([
        { target: 'AmazonSSM.DeleteParameter', body: { Name: own } },
        { target: 'AmazonSSM.DeleteParameter', body: { Name: missing } },
      ])
    );
  });

  it('bounds delete concurrency and still deletes every own parameter', async () => {
    let active = 0;
    let peak = 0;
    const deleted: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let waveStarted!: () => void;
    const concurrent = new Promise<void>(resolve => {
      waveStarted = resolve;
    });
    const { ssm } = writer((_target, body) => {
      active++;
      peak = Math.max(peak, active);
      deleted.push(String(body.Name));
      if (active === 6) waveStarted();
      return gate.then(() => {
        active--;
        return Response.json({});
      });
    });
    const own = Array.from(
      { length: 12 },
      (_, index) =>
        `/kilo/${installation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c${String(index).padStart(4, '0')}`
    );
    const foreign = `/kilo/${otherInstallation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0e1c`;
    const pending = ssm.delete([...own, own[0], foreign], AbortSignal.timeout(30_000));
    await concurrent;
    expect(active).toBe(6);
    release();
    await pending;
    expect(peak).toBe(6);
    expect(deleted.sort()).toEqual([...own].sort());
  });

  it('rejects delete with the first non-missing error', async () => {
    let calls = 0;
    const { ssm } = writer(() => {
      calls++;
      if (calls === 1)
        return Response.json(
          { __type: 'AccessDeniedException' },
          { status: 400, headers: { 'x-amzn-errortype': 'AccessDeniedException:' } }
        );
      return new Promise<Response>(resolve => setTimeout(() => resolve(Response.json({})), 0));
    });
    const own = Array.from(
      { length: 6 },
      (_, index) =>
        `/kilo/${installation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c${String(index).padStart(4, '0')}`
    );
    await expect(ssm.delete(own, AbortSignal.timeout(5_000))).rejects.toThrow(
      'AWS request failed (400, AccessDeniedException)'
    );
  });

  it('reports a failed write without its response text', async () => {
    const { ssm } = writer(() =>
      Response.json(
        { __type: 'AccessDeniedException', message: 'invented detail' },
        { status: 400 }
      )
    );
    await expect(ssm.put('invented-value', undefined, AbortSignal.timeout(5_000))).rejects.toThrow(
      'AWS request failed (400, AccessDeniedException)'
    );
  });
});
