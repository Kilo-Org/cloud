import {
  NATIVE_COMMANDS,
  commandResult,
  createdSession,
  isNativeCommand,
  nativeCommandOutcomeSchema,
  nativeCreateSessionResultSchema,
  sendNativePrompt,
  transcriptText,
} from './native-command';

it('keeps one allowlist for native runner commands', () => {
  expect(NATIVE_COMMANDS).toEqual(['compact', 'new', 'skill', 'models', 'agents']);
  for (const command of NATIVE_COMMANDS) expect(isNativeCommand(command)).toBe(true);
  expect(isNativeCommand('clear')).toBe(false);
  expect(isNativeCommand('shell')).toBe(false);
  expect(isNativeCommand(undefined)).toBe(false);
});

it('preserves command outcome fields shared with model discovery', () => {
  expect(nativeCommandOutcomeSchema.parse({ status: 'succeeded', result: { ok: true } })).toEqual({
    status: 'succeeded',
    result: { ok: true },
  });
  expect(
    nativeCommandOutcomeSchema.parse({
      status: 'failed',
      error: { message: 'Catalog changed', code: 'catalog_changed' },
    })
  ).toEqual({
    status: 'failed',
    error: { message: 'Catalog changed', code: 'catalog_changed' },
  });
  expect(nativeCommandOutcomeSchema.parse({ status: 'unknown' })).toEqual({ status: 'unknown' });
});

it('requires a non-empty session ID in create_session results', () => {
  expect(nativeCreateSessionResultSchema.parse({ sessionID: 'ses-created' })).toEqual({
    sessionID: 'ses-created',
  });
  expect(nativeCreateSessionResultSchema.safeParse({ sessionID: '' }).success).toBe(false);
  expect(nativeCreateSessionResultSchema.safeParse({}).success).toBe(false);
  expect(nativeCreateSessionResultSchema.safeParse(null).success).toBe(false);
});

it('reads command results and maps failed, unknown, and malformed outcomes', () => {
  expect(commandResult({ status: 'succeeded', result: { ok: true } })).toEqual({ ok: true });
  expect(() => commandResult({ status: 'failed', error: { message: 'No permission' } })).toThrow(
    'No permission'
  );
  expect(() => commandResult({ status: 'failed' })).toThrow('Runner command failed');
  expect(() => commandResult({ status: 'unknown' })).toThrow(
    'Command outcome unknown. Refresh before retrying.'
  );
  expect(() => commandResult({ status: 'replied' })).toThrow('Invalid runner reply');
});

it('validates created sessions and allows localized messages', () => {
  expect(createdSession({ status: 'succeeded', result: { sessionID: 'ses-created' } })).toBe(
    'ses-created'
  );
  expect(() => createdSession({ status: 'succeeded', result: { sessionID: '' } })).toThrow(
    'Invalid runner reply'
  );
  expect(() => createdSession({ status: 'succeeded', result: {} })).toThrow('Invalid runner reply');
  expect(() => createdSession(null)).toThrow('Invalid runner reply');
  expect(() => createdSession({ status: 'unknown' })).toThrow(
    'Command outcome unknown. Refresh before retrying.'
  );
  expect(() => createdSession({ status: 'failed', error: { message: 'Host refused' } })).toThrow(
    'Host refused'
  );
  expect(() => createdSession({ status: 'failed' })).toThrow('Runner command failed');
  expect(() =>
    createdSession(
      { status: 'succeeded', result: {} },
      { invalidReply: 'nativeRemote.invalidReply' }
    )
  ).toThrow('nativeRemote.invalidReply');
  expect(() =>
    createdSession({ status: 'unknown' }, { creationUnknown: 'nativeRemote.creationUnknown' })
  ).toThrow('nativeRemote.creationUnknown');
});

it('projects transcript text without returning undefined', () => {
  expect(transcriptText('delta')).toBe('delta');
  expect(transcriptText([{ type: 'text', text: '<script>hi</script>' }, { text: 'there' }])).toBe(
    '<script>hi</script>\nthere'
  );
  expect(transcriptText({ type: 'text', text: 'part' })).toBe('part');
  expect(transcriptText({ type: 'tool', state: 'running' })).toContain('running');
  expect(transcriptText(undefined)).toBe('');
});

it('sends prompts with trimmed input, local /clear, and only safe slash commands', async () => {
  const connection = {
    sendMessage: jest.fn().mockResolvedValue('message-id'),
    sendCommand: jest.fn().mockResolvedValue('command-id'),
    clear: jest.fn(),
  };
  await expect(sendNativePrompt(connection, ' hello ', true)).resolves.toBe('message-id');
  expect(connection.sendMessage).toHaveBeenCalledWith('hello', { queueIfOffline: true });
  await expect(sendNativePrompt(connection, '/models provider/model', false)).resolves.toBe(
    'command-id'
  );
  expect(connection.sendCommand).toHaveBeenCalledWith('models', 'provider/model');
  await expect(sendNativePrompt(connection, ' /clear ', true)).resolves.toBe('');
  expect(connection.clear).toHaveBeenCalledTimes(1);
  expect(connection.sendMessage).toHaveBeenCalledTimes(1);
  expect(connection.sendCommand).toHaveBeenCalledTimes(1);
  await expect(
    sendNativePrompt(connection, '/shell rm -rf', true, { unsafeCommand: 'unsafe' })
  ).rejects.toThrow('unsafe');
  expect(connection.sendMessage).toHaveBeenCalledTimes(1);
  expect(connection.sendCommand).toHaveBeenCalledTimes(1);
});
