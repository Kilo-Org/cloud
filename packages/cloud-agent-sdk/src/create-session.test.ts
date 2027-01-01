/**
 * Contract tests for the `create_session` module.
 *
 * `create_session` has two wire forms: the session-scoped viewer form
 * (`createSession` on the user-web socket, fenced to a known Kilo session ID)
 * and the connection-scoped spawn form (`createRemoteSessionOnConnection`),
 * which targets a specific CLI viewer connection and omits `sessionId` on the
 * wire so the CLI provisions a fresh session.
 *
 * Each successful response body must match the strict `protocolVersion: 1`
 * envelope validated by `createSessionResponseV1Schema`.
 */
import {
  createRemoteSessionOnConnection,
  createSessionResponseV1Schema,
  executeCreateSessionCommand,
  parseCreateSessionResponse,
} from './create-session';
import { CommandDeliveredError, UserWebCommandError } from './user-web-connection';

const VALID_SESSION_ID = 'ses_12345678901234567890123456';

describe('executeCreateSessionCommand', () => {
  it('never bare-retries an invalid create_session command when a clone id is present', async () => {
    const send = jest
      .fn()
      .mockRejectedValue(new CommandDeliveredError('invalid create_session command'));

    await expect(
      executeCreateSessionCommand(send, {
        cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
        agent: 'code',
        mutationId: 'clone-key',
      })
    ).rejects.toBeInstanceOf(CommandDeliveredError);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      {
        protocolVersion: 1,
        agent: 'code',
        cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
      },
      'clone-key:ext'
    );
  });

  it('retries extended non-clone creates once with the bare identity', async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: VALID_SESSION_ID });

    await executeCreateSessionCommand(send, { agent: 'code', mutationId: 'intent-key' });

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(
      1,
      { protocolVersion: 1, agent: 'code' },
      'intent-key:ext'
    );
    expect(send).toHaveBeenNthCalledWith(2, { protocolVersion: 1 }, 'intent-key:bare');
  });
});

describe('createSessionResponseV1Schema', () => {
  it('accepts a minimal valid v1 envelope', () => {
    const result = createSessionResponseV1Schema.safeParse({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ protocolVersion: 1, sessionID: VALID_SESSION_ID });
    }
  });

  it('rejects a wrong protocol version', () => {
    expect(
      createSessionResponseV1Schema.safeParse({ protocolVersion: 2, sessionID: VALID_SESSION_ID })
        .success
    ).toBe(false);
  });

  it('rejects a missing sessionID', () => {
    expect(createSessionResponseV1Schema.safeParse({ protocolVersion: 1 }).success).toBe(false);
  });

  it('rejects an empty sessionID', () => {
    expect(
      createSessionResponseV1Schema.safeParse({ protocolVersion: 1, sessionID: '' }).success
    ).toBe(false);
  });

  it('accepts a real generated-form KiloSessionId (hex timestamp + base62)', () => {
    const generatedLike = 'ses_0123456789ab0123456789abcd';
    expect(
      createSessionResponseV1Schema.safeParse({ protocolVersion: 1, sessionID: generatedLike })
        .success
    ).toBe(true);
  });

  it('rejects a sessionID that is one character too short', () => {
    expect(
      createSessionResponseV1Schema.safeParse({
        protocolVersion: 1,
        sessionID: 'ses_1234567890123456789012345',
      }).success
    ).toBe(false);
  });

  it('rejects a sessionID that is one character too long', () => {
    expect(
      createSessionResponseV1Schema.safeParse({
        protocolVersion: 1,
        sessionID: 'ses_123456789012345678901234567',
      }).success
    ).toBe(false);
  });

  it('rejects a sessionID missing the ses_ prefix', () => {
    expect(
      createSessionResponseV1Schema.safeParse({
        protocolVersion: 1,
        sessionID: '12345678901234567890123456',
      }).success
    ).toBe(false);
  });

  it('rejects a sessionID with a trailing underscore instead of ses_', () => {
    expect(
      createSessionResponseV1Schema.safeParse({
        protocolVersion: 1,
        sessionID: 'se_12345678901234567890123456',
      }).success
    ).toBe(false);
  });

  it('rejects a non-string sessionID', () => {
    expect(
      createSessionResponseV1Schema.safeParse({ protocolVersion: 1, sessionID: 123 }).success
    ).toBe(false);
  });

  it('rejects extra fields', () => {
    expect(
      createSessionResponseV1Schema.safeParse({
        protocolVersion: 1,
        sessionID: VALID_SESSION_ID,
        extra: true,
      }).success
    ).toBe(false);
  });

  it('rejects non-objects', () => {
    expect(createSessionResponseV1Schema.safeParse(null).success).toBe(false);
    expect(createSessionResponseV1Schema.safeParse(VALID_SESSION_ID).success).toBe(false);
    expect(createSessionResponseV1Schema.safeParse(1).success).toBe(false);
  });
});

describe('parseCreateSessionResponse', () => {
  it('returns the branded KiloSessionId for a valid envelope', () => {
    const result = parseCreateSessionResponse({ protocolVersion: 1, sessionID: VALID_SESSION_ID });
    expect(result).toEqual({ ok: true, kiloSessionId: VALID_SESSION_ID });
  });

  it('rejects an envelope with a wrong protocol version', () => {
    const result = parseCreateSessionResponse({ protocolVersion: 2, sessionID: VALID_SESSION_ID });
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects a missing sessionID', () => {
    const result = parseCreateSessionResponse({ protocolVersion: 1 });
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects a non-string sessionID', () => {
    const result = parseCreateSessionResponse({ protocolVersion: 1, sessionID: 42 });
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects an empty sessionID', () => {
    const result = parseCreateSessionResponse({ protocolVersion: 1, sessionID: '' });
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects a sessionID that is not a KiloSessionId', () => {
    const result = parseCreateSessionResponse({ protocolVersion: 1, sessionID: 'ses_abc' });
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects extra fields', () => {
    const result = parseCreateSessionResponse({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
      sneaky: 'value',
    });
    expect(result).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects null, undefined, and primitives', () => {
    expect(parseCreateSessionResponse(null)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCreateSessionResponse(undefined)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCreateSessionResponse(VALID_SESSION_ID)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCreateSessionResponse(1)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('createRemoteSessionOnConnection', () => {
  function makeFakeConnection() {
    return {
      sendCommandToConnection: jest.fn(),
    };
  }

  it('issues a connection-scoped create_session with protocolVersion: 1 and the expected connectionId', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });

    const result = await createRemoteSessionOnConnection(connection, 'cli-owner-1');

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    expect(parseCreateSessionResponse(result)).toEqual({
      ok: true,
      kiloSessionId: VALID_SESSION_ID,
    });
  });

  it('resolves with the raw reply and lets the caller see a malformed response', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({ not: 'a v1 envelope' });

    const result = await createRemoteSessionOnConnection(connection, 'cli-owner-1');

    expect(parseCreateSessionResponse(result)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('propagates a delivered bare-string error as a CommandDeliveredError', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new CommandDeliveredError('Session owner not found')
    );

    await expect(createRemoteSessionOnConnection(connection, 'cli-owner-1')).rejects.toBeInstanceOf(
      CommandDeliveredError
    );
  });

  it('propagates a structured UserWebCommandError as itself', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new UserWebCommandError({
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'upgrade required',
      })
    );

    await expect(createRemoteSessionOnConnection(connection, 'cli-owner-1')).rejects.toBeInstanceOf(
      UserWebCommandError
    );
  });

  it('propagates a transport-level rejection as a plain (non-CommandDeliveredError) Error', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(new Error('Connection destroyed'));

    const rejection = await createRemoteSessionOnConnection(connection, 'cli-owner-1').catch(
      (error: unknown) => error
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).not.toBeInstanceOf(CommandDeliveredError);
    expect(rejection).not.toBeInstanceOf(UserWebCommandError);
  });

  it('spreads defined inheritance fields into wire data', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });

    await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      agent: 'architect',
      model: { providerID: 'kilo', modelID: 'kilo-auto', variant: 'efficient' },
      orgId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      directory: 'src/app',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: {
        protocolVersion: 1,
        agent: 'architect',
        model: { providerID: 'kilo', modelID: 'kilo-auto', variant: 'efficient' },
        orgId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        directory: 'src/app',
      },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('treats directory alone as an extended field and omits it from the bare retry', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: VALID_SESSION_ID });

    const result = await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      directory: 'src/app',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(2);
    expect(connection.sendCommandToConnection).toHaveBeenNthCalledWith(1, {
      command: 'create_session',
      data: { protocolVersion: 1, directory: 'src/app' },
      expectedConnectionId: 'cli-owner-1',
    });
    expect(connection.sendCommandToConnection).toHaveBeenNthCalledWith(2, {
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    expect(parseCreateSessionResponse(result)).toEqual({
      ok: true,
      kiloSessionId: VALID_SESSION_ID,
    });
  });

  it('retries once with bare protocolVersion on exact invalid create_session command error', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: VALID_SESSION_ID });

    const result = await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      agent: 'code',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(2);
    expect(connection.sendCommandToConnection).toHaveBeenNthCalledWith(1, {
      command: 'create_session',
      data: { protocolVersion: 1, agent: 'code' },
      expectedConnectionId: 'cli-owner-1',
    });
    expect(connection.sendCommandToConnection).toHaveBeenNthCalledWith(2, {
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
    expect(parseCreateSessionResponse(result)).toEqual({
      ok: true,
      kiloSessionId: VALID_SESSION_ID,
    });
  });

  it('does not retry invalid create_session when wire data had no extended fields', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new CommandDeliveredError('invalid create_session command')
    );

    await expect(createRemoteSessionOnConnection(connection, 'cli-owner-1')).rejects.toBeInstanceOf(
      CommandDeliveredError
    );
    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('does not retry other CommandDeliveredError messages', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new CommandDeliveredError('Session owner not found')
    );

    await expect(
      createRemoteSessionOnConnection(connection, 'cli-owner-1', { agent: 'code' })
    ).rejects.toBeInstanceOf(CommandDeliveredError);
    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
  });

  it('surfaces the shared bad-sessionId string after one bare retry', async () => {
    // Same delivered string covers malformed sessionId (harmless retry).
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new CommandDeliveredError('invalid create_session command')
    );

    await expect(
      createRemoteSessionOnConnection(connection, 'cli-owner-1', { agent: 'code' })
    ).rejects.toBeInstanceOf(CommandDeliveredError);
    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(2);
    expect(connection.sendCommandToConnection).toHaveBeenLastCalledWith({
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('forwards the caller mutationId as the extended wire identity (`${key}:ext`)', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });

    await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      mutationId: 'spawn-key-1',
      agent: 'code',
      directory: 'src/app',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: { protocolVersion: 1, agent: 'code', directory: 'src/app' },
      expectedConnectionId: 'cli-owner-1',
      mutationId: 'spawn-key-1:ext',
    });
  });

  it('uses the distinct bare identity (`${key}:bare`) for the old-CLI retry', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: VALID_SESSION_ID });

    const result = await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      mutationId: 'spawn-key-1',
      agent: 'code',
      directory: 'src/app',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(2);
    expect(connection.sendCommandToConnection).toHaveBeenNthCalledWith(1, {
      command: 'create_session',
      data: { protocolVersion: 1, agent: 'code', directory: 'src/app' },
      expectedConnectionId: 'cli-owner-1',
      mutationId: 'spawn-key-1:ext',
    });
    expect(connection.sendCommandToConnection).toHaveBeenNthCalledWith(2, {
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
      mutationId: 'spawn-key-1:bare',
    });
    expect(parseCreateSessionResponse(result)).toEqual({
      ok: true,
      kiloSessionId: VALID_SESSION_ID,
    });
  });

  it('omits mutationId on both attempts when the caller provides none', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection
      .mockRejectedValueOnce(new CommandDeliveredError('invalid create_session command'))
      .mockResolvedValueOnce({ protocolVersion: 1, sessionID: VALID_SESSION_ID });

    await createRemoteSessionOnConnection(connection, 'cli-owner-1', { agent: 'code' });

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(2);
    for (const call of connection.sendCommandToConnection.mock.calls) {
      expect(call[0]).not.toHaveProperty('mutationId');
    }
  });

  it('sends only cloneFromKiloSessionId when it is the sole input field', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });

    await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: {
        protocolVersion: 1,
        cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
      },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('sends cloneUpToMessageId beside cloneFromKiloSessionId', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });

    await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
      cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: {
        protocolVersion: 1,
        cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
        cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('never sends cloneUpToMessageId without a clone source', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });

    await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: { protocolVersion: 1 },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('sends cloneFromKiloSessionId together with agent', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockResolvedValue({
      protocolVersion: 1,
      sessionID: VALID_SESSION_ID,
    });

    await createRemoteSessionOnConnection(connection, 'cli-owner-1', {
      cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
      agent: 'code',
    });

    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
    expect(connection.sendCommandToConnection).toHaveBeenCalledWith({
      command: 'create_session',
      data: {
        protocolVersion: 1,
        agent: 'code',
        cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
      },
      expectedConnectionId: 'cli-owner-1',
    });
  });

  it('does not bare-retry an invalid create_session command when a clone id is present', async () => {
    const connection = makeFakeConnection();
    connection.sendCommandToConnection.mockRejectedValue(
      new CommandDeliveredError('invalid create_session command')
    );

    await expect(
      createRemoteSessionOnConnection(connection, 'cli-owner-1', {
        cloneFromKiloSessionId: 'ses_clone_123456789012345678901',
        agent: 'code',
      })
    ).rejects.toBeInstanceOf(CommandDeliveredError);
    expect(connection.sendCommandToConnection).toHaveBeenCalledTimes(1);
  });
});
