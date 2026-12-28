import { beforeEach, describe, expect, it, vi } from 'vitest';

import { startLocalForward, startRemoteForward } from './src/forward';

const native = vi.hoisted(() => ({
  startLocalForward: vi.fn(),
  startRemoteForward: vi.fn(),
  stopForward: vi.fn(),
}));

vi.mock('expo', () => ({
  // oxlint-disable-next-line typescript/no-extraneous-class -- the expo mock needs a base class for the module's declared native class
  NativeModule: class {},
  requireNativeModule: () => native,
}));

beforeEach(() => {
  vi.resetAllMocks();
  native.stopForward.mockResolvedValue(undefined);
});

describe('port forwards', () => {
  it('binds local and remote forwards to loopback on an ephemeral port by default', async () => {
    native.startLocalForward.mockResolvedValue({ forwardId: 'local-1', port: 40001 });
    native.startRemoteForward.mockResolvedValue({ forwardId: 'remote-1', port: 40002 });

    const local = await startLocalForward('session-1', {
      destHost: 'db.example.test',
      destPort: 5432,
    });
    const remote = await startRemoteForward('session-1', {
      destHost: 'service.example.test',
      destPort: 8080,
    });

    expect(native.startLocalForward).toHaveBeenCalledWith('session-1', {
      bindHost: '127.0.0.1',
      bindPort: 0,
      destHost: 'db.example.test',
      destPort: 5432,
    });
    expect(native.startRemoteForward).toHaveBeenCalledWith('session-1', {
      bindHost: '127.0.0.1',
      bindPort: 0,
      destHost: 'service.example.test',
      destPort: 8080,
    });
    expect(local.forwardId).toBe('local-1');
    expect(local.port).toBe(40001);
    expect(remote.forwardId).toBe('remote-1');
    expect(remote.port).toBe(40002);
  });

  it('preserves explicit bind host and port overrides', async () => {
    native.startLocalForward.mockResolvedValue({ forwardId: 'local-1', port: 9000 });
    native.startRemoteForward.mockResolvedValue({ forwardId: 'remote-1', port: 9001 });

    await startLocalForward('session-1', {
      bindHost: 'bind.example.test',
      bindPort: 9000,
      destHost: 'db.example.test',
      destPort: 5432,
    });
    await startRemoteForward('session-1', {
      bindHost: 'other.example.test',
      bindPort: 9002,
      destHost: 'service.example.test',
      destPort: 8080,
    });

    expect(native.startLocalForward).toHaveBeenCalledWith('session-1', {
      bindHost: 'bind.example.test',
      bindPort: 9000,
      destHost: 'db.example.test',
      destPort: 5432,
    });
    expect(native.startRemoteForward).toHaveBeenCalledWith('session-1', {
      bindHost: 'other.example.test',
      bindPort: 9002,
      destHost: 'service.example.test',
      destPort: 8080,
    });
  });

  it('stops the forward using the native forward id', async () => {
    native.startLocalForward.mockResolvedValue({ forwardId: 'forward-42', port: 40001 });

    const forward = await startLocalForward('session-1', {
      destHost: 'db.example.test',
      destPort: 5432,
    });
    await forward.stop();

    expect(native.stopForward).toHaveBeenCalledTimes(1);
    expect(native.stopForward).toHaveBeenCalledWith('forward-42');
  });

  it('translates native start failures into guarded SSH errors', async () => {
    native.startLocalForward.mockRejectedValue(
      Object.assign(new Error('bind failed'), { code: 'Forwarding' })
    );
    native.startRemoteForward.mockRejectedValue(
      Object.assign(new Error('boom'), { code: 'UnexpectedCode' })
    );

    await expect(
      startLocalForward('session-1', { destHost: 'db.example.test', destPort: 5432 })
    ).rejects.toMatchObject({ name: 'SshError', code: 'Forwarding', message: 'bind failed' });
    await expect(
      startRemoteForward('session-1', { destHost: 'service.example.test', destPort: 8080 })
    ).rejects.toMatchObject({ name: 'SshError', code: 'Protocol', message: 'boom' });
  });

  it('translates native stop failures into guarded SSH errors', async () => {
    native.startLocalForward.mockResolvedValue({ forwardId: 'forward-42', port: 40001 });
    native.stopForward.mockRejectedValueOnce(
      Object.assign(new Error('timed out'), { code: 'Network' })
    );
    native.stopForward.mockRejectedValueOnce(new Error('already closed'));

    const forward = await startLocalForward('session-1', {
      destHost: 'db.example.test',
      destPort: 5432,
    });

    await expect(forward.stop()).rejects.toMatchObject({
      name: 'SshError',
      code: 'Network',
      message: 'timed out',
    });
    await expect(forward.stop()).rejects.toMatchObject({
      name: 'SshError',
      code: 'Protocol',
      message: 'already closed',
    });
  });
});
