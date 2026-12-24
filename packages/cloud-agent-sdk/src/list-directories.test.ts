import { listDirectoriesOnConnection } from './list-directories';
import { listDirectoriesV1Schema } from './schemas';
import { CommandDeliveredError, UserWebCommandError } from './user-web-connection';

function makeFakeConnection() {
  return {
    sendCommandToConnection: jest.fn(),
  };
}

describe('listDirectoriesOnConnection', () => {
  it('sends list_directories with protocolVersion 1 and omits path when undefined', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      path: '',
      directories: [],
    });

    const result = await listDirectoriesOnConnection(connection, 'cli-owner-1');

    expect(result).toEqual({ ok: true, path: '', directories: [] });
    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'list_directories',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('forwards path in the wire data when provided', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      path: 'src',
      directories: [],
    });

    await listDirectoriesOnConnection(connection, 'cli-owner-1', 'src');

    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'list_directories',
      data: { protocolVersion: 1, path: 'src' },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('parses a valid listing with directories', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      path: 'src',
      directories: [
        { name: 'app', path: 'src/app' },
        { name: 'lib', path: 'src/lib' },
      ],
    });

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1', 'src')).resolves.toEqual({
      ok: true,
      path: 'src',
      directories: [
        { name: 'app', path: 'src/app' },
        { name: 'lib', path: 'src/lib' },
      ],
    });
  });

  it('classifies a resolved payload outside the strict schema as invalid', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      path: 'src',
      directories: [{ name: 'app', path: 'src/app' }],
      sneaky: 'value',
    });

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('classifies an absolute entry path as invalid', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      path: '',
      directories: [{ name: 'apps', path: '/workspace/x/apps' }],
    });

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('classifies a parent-climbing entry path as invalid', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      path: '',
      directories: [{ name: 'apps', path: '../apps' }],
    });

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it.each(['C:\\Users', 'c:/Users', '\\\\host\\share', '\\Windows', 'src\\..\\..\\etc'])(
    'classifies the Windows root or parent path %s as invalid in either position',
    path => {
      const listing = { protocolVersion: 1, path: '', directories: [{ name: 'x', path: 'src' }] };
      expect(listDirectoriesV1Schema.safeParse(listing).success).toBe(true);
      expect(listDirectoriesV1Schema.safeParse({ ...listing, path }).success).toBe(false);
      expect(
        listDirectoriesV1Schema.safeParse({ ...listing, directories: [{ name: 'x', path }] })
          .success
      ).toBe(false);
    }
  );

  it('accepts a relative path with Windows separators', () => {
    expect(
      listDirectoriesV1Schema.safeParse({
        protocolVersion: 1,
        path: 'src',
        directories: [{ name: 'app', path: 'src\\app' }],
      }).success
    ).toBe(true);
  });

  it('classifies an old-CLI unknown command as unsupported', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new CommandDeliveredError('unknown command: list_directories')
    );

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('classifies an invalid-request delivery as unsupported', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new CommandDeliveredError('invalid list_directories request')
    );

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('classifies invalid list_directories path as transport with its cause', async () => {
    const connection = makeFakeConnection();
    const failure = new CommandDeliveredError('invalid list_directories path');
    connection.sendCommandToConnection.mockRejectedValue(failure);

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'transport',
      cause: failure,
    });
  });

  it('classifies failed to list directories as transport with its cause', async () => {
    const connection = makeFakeConnection();
    const failure = new CommandDeliveredError('failed to list directories');
    connection.sendCommandToConnection.mockRejectedValue(failure);

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'transport',
      cause: failure,
    });
  });

  it('classifies CLI_UPGRADE_REQUIRED as unsupported', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new UserWebCommandError({ code: 'CLI_UPGRADE_REQUIRED', message: 'upgrade required' })
    );

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('classifies every retryable relay code as transport', async () => {
    const retryableCodes = [
      'SESSION_OWNER_CHANGED',
      'CATALOG_REQUEST_PENDING',
      'COMMAND_EXPIRED',
      'PENDING_COMMAND_LIMIT',
    ];

    for (const code of retryableCodes) {
      const connection = makeFakeConnection();
      const failure = new UserWebCommandError({ code, message: 'try again' });
      connection.sendCommandToConnection.mockRejectedValue(failure);

      await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
        ok: false,
        reason: 'transport',
        cause: failure,
      });
    }
  });

  it('classifies a plain transport-level rejection as transport with its cause', async () => {
    const connection = makeFakeConnection();
    const failure = new Error('Command timed out');
    connection.sendCommandToConnection.mockRejectedValue(failure);

    await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'transport',
      cause: failure,
    });
  });

  it('classifies an unexpected strict-parse throw as transport and never rejects', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({ any: 'payload' });
    const failure = new Error('strict parse exploded');
    const parseSpy = jest.spyOn(listDirectoriesV1Schema, 'safeParse').mockImplementation(() => {
      throw failure;
    });
    try {
      await expect(listDirectoriesOnConnection(connection, 'cli-owner-1')).resolves.toEqual({
        ok: false,
        reason: 'transport',
        cause: failure,
      });
    } finally {
      parseSpy.mockRestore();
    }
  });
});
