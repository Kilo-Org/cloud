import { listInstanceModels } from './instance-model-catalog';
import { REMOTE_MODEL_CATALOG_MAX_SERIALIZED_BYTES, remoteModelCatalogV1Schema } from './schemas';
import {
  createCatalogWithSerializedBytes,
  createSdkModel,
  createSdkProvider,
  createWireCatalog,
  getSerializedByteLength,
} from './test-helpers';
import { CommandDeliveredError, UserWebCommandError } from './user-web-connection';

function makeFakeConnection() {
  return {
    sendCommandToConnection: jest.fn(),
  };
}

describe('listInstanceModels', () => {
  it('sends exactly one sessionless list_models with protocol version 1 and no session or mutation id', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      all: [],
      default: {},
      connected: [],
      failed: [],
      truncated: false,
    });

    const result = await listInstanceModels(connection, 'cli-owner-1');

    expect(result).toEqual({
      ok: true,
      catalog: { protocolVersion: 1, providers: [], truncated: false },
    });
    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
    const recorded = connection.sendCommandToConnection.mock.calls[0]?.[0];
    expect(recorded).toEqual({
      command: 'list_models',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    expect(recorded).not.toHaveProperty('mutationId');
    expect(recorded).not.toHaveProperty('sessionId');
    expect(recorded?.data).not.toHaveProperty('sessionId');
  });

  it('resolves a valid wire catalog with the transformed connected-only sorted shape', async () => {
    const connection = makeFakeConnection();
    const zeta = createSdkProvider('zeta-provider');
    zeta.name = 'Zeta Provider';
    const alpha = createSdkProvider('alpha-provider', [
      createSdkModel('alpha-provider', 'beta', [], 'Beta'),
      createSdkModel('alpha-provider', 'alpha', [], 'Alpha'),
    ]);
    alpha.name = 'Alpha Provider';
    const disconnected = createSdkProvider('disconnected');
    connection.sendCommandToConnection.mockResolvedValue({
      ...createWireCatalog([zeta, alpha, disconnected]),
      connected: ['zeta-provider', 'alpha-provider'],
    });

    const result = await listInstanceModels(connection, 'cli-owner-1');

    expect(result).toEqual({
      ok: true,
      catalog: {
        protocolVersion: 1,
        providers: [
          {
            id: 'alpha-provider',
            name: 'Alpha Provider',
            models: [
              {
                id: 'alpha',
                name: 'Alpha',
                variants: [],
                capabilities: { attachment: true, reasoning: true },
                limits: { context: 128_000, output: 16_000 },
              },
              {
                id: 'beta',
                name: 'Beta',
                variants: [],
                capabilities: { attachment: true, reasoning: true },
                limits: { context: 128_000, output: 16_000 },
              },
            ],
          },
          {
            id: 'zeta-provider',
            name: 'Zeta Provider',
            models: [
              {
                id: 'model-zeta-provider',
                name: 'model-zeta-provider',
                variants: [],
                capabilities: { attachment: true, reasoning: true },
                limits: { context: 128_000, output: 16_000 },
              },
            ],
          },
        ],
        truncated: false,
      },
    });
  });

  it.each([
    new CommandDeliveredError('unknown command: list_models'),
    new CommandDeliveredError('invalid list_models command'),
  ])('classifies %p as unsupported', async error => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(error);

    await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
  });

  it('classifies any other delivered CommandDeliveredError as transport with its cause', async () => {
    const connection = makeFakeConnection();
    const failure = new CommandDeliveredError('failed to list models');
    connection.sendCommandToConnection.mockRejectedValue(failure);

    await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'transport',
      cause: failure,
    });
  });

  it('classifies a structured relay error with a non-retryable code as unsupported', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new UserWebCommandError({ code: 'CLI_UPGRADE_REQUIRED', message: 'upgrade required' })
    );

    await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('classifies an over-cap catalog relay code as unsupported so it is never retried', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new UserWebCommandError({ code: 'CATALOG_TOO_LARGE', message: 'catalog too large' })
    );

    await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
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

      await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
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

    await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'transport',
      cause: failure,
    });
  });

  it('classifies a resolved payload with an unknown top-level key as invalid', async () => {
    const connection = makeFakeConnection();
    const wire = createWireCatalog([createSdkProvider('provider')]);
    connection.sendCommandToConnection.mockResolvedValue({ ...wire, sneaky: 'value' });

    await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('classifies an unexpected strict-parse throw as transport and never rejects', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({ any: 'payload' });
    const failure = new Error('strict parse exploded');
    const parseSpy = jest.spyOn(remoteModelCatalogV1Schema, 'safeParse').mockImplementation(() => {
      throw failure;
    });
    try {
      await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
        ok: false,
        reason: 'transport',
        cause: failure,
      });
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('classifies a resolved payload over the serialized byte limit as invalid', async () => {
    const connection = makeFakeConnection();
    const overLimit = createCatalogWithSerializedBytes(
      REMOTE_MODEL_CATALOG_MAX_SERIALIZED_BYTES + 1
    );
    connection.sendCommandToConnection.mockResolvedValue(overLimit);

    expect(getSerializedByteLength(overLimit)).toBe(REMOTE_MODEL_CATALOG_MAX_SERIALIZED_BYTES + 1);
    await expect(listInstanceModels(connection, 'cli-owner-1')).resolves.toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('keeps a schema-valid catalog with an empty-model connected provider SDK-valid', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue(
      createWireCatalog([createSdkProvider('provider', [])])
    );

    const result = await listInstanceModels(connection, 'cli-owner-1');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.catalog.providers).toEqual([{ id: 'provider', name: 'provider', models: [] }]);
    }
  });
});
