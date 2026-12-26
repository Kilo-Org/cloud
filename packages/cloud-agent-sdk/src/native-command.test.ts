import {
  NATIVE_COMMANDS,
  isNativeCommand,
  nativeCommandOutcomeSchema,
  nativeCreateSessionResultSchema,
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
