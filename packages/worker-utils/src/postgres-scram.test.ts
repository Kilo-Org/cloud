import { describe, expect, it } from 'vitest';
import {
  NotScramError,
  POSTGRES_AUTH_SQLSTATE_PATTERN,
  SCRAM_VERIFIER_PATTERN,
  createScramOnlyAuth,
  postgresErrnoCode,
  postgresSqlState,
  randomPostgresPassword,
  scramVerifier,
} from './postgres-scram';

describe('scramVerifier', () => {
  it('is deterministic for a fixed salt and matches the verifier pattern', async () => {
    const salt = new Uint8Array(16).fill(7);
    const first = await scramVerifier('correct horse battery staple', salt);
    const second = await scramVerifier('correct horse battery staple', salt);

    expect(first).toBe(second);
    expect(first).toMatch(SCRAM_VERIFIER_PATTERN);
    expect(first.startsWith('SCRAM-SHA-256$4096:')).toBe(true);
  });

  it('differs across passwords and across random salts', async () => {
    const salt = new Uint8Array(16).fill(7);
    expect(await scramVerifier('one', salt)).not.toBe(await scramVerifier('two', salt));
    expect(await scramVerifier('one')).not.toBe(await scramVerifier('one'));
  });
});

describe('randomPostgresPassword', () => {
  it('is 43 base64url characters and differs per call', () => {
    const first = randomPostgresPassword();
    const second = randomPostgresPassword();

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
  });

  it('feeds scramVerifier a password whose verifier matches the pattern', async () => {
    expect(await scramVerifier(randomPostgresPassword())).toMatch(SCRAM_VERIFIER_PATTERN);
  });
});

describe('postgresSqlState', () => {
  it('matches only authentication SQLSTATEs', () => {
    expect(POSTGRES_AUTH_SQLSTATE_PATTERN.test('28P01')).toBe(true);
    expect(POSTGRES_AUTH_SQLSTATE_PATTERN.test('28000')).toBe(true);
    expect(POSTGRES_AUTH_SQLSTATE_PATTERN.test('08006')).toBe(false);
    expect(POSTGRES_AUTH_SQLSTATE_PATTERN.test('EPIPE')).toBe(false);
  });

  it('filters Node errno codes while keeping server SQLSTATEs with severity', () => {
    expect(postgresSqlState({ code: '28P01', severity: 'FATAL' })).toBe('28P01');
    expect(postgresSqlState({ code: '08006', severity: 'ERROR' })).toBe('08006');
    expect(postgresSqlState({ code: 'EPIPE' })).toBeNull();
    expect(
      postgresSqlState(Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32 }))
    ).toBeNull();
    expect(
      postgresSqlState(
        Object.assign(new Error('socket closed'), { code: 'ECONNRESET', syscall: 'write' })
      )
    ).toBeNull();
    expect(postgresSqlState({ code: 'EPIPE', severity: 'ERROR' })).toBe('EPIPE');
    expect(postgresSqlState(new Error('no code'))).toBeNull();
    expect(postgresErrnoCode(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).toBe(
      'EPIPE'
    );
  });
});

describe('createScramOnlyAuth', () => {
  function fakeConnection() {
    const listeners = new Map<string, Array<() => void>>();
    const destroyed: Array<Error | undefined> = [];
    return {
      connection: {
        once(event: string, listener: () => void) {
          listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        },
        stream: { destroy: (error?: Error) => destroyed.push(error) },
      },
      emit(event: string) {
        for (const listener of listeners.get(event) ?? []) listener();
      },
      destroyed,
    };
  }

  it.each(['authenticationCleartextPassword', 'authenticationMD5Password'])(
    'refuses %s before returning the password',
    async event => {
      const fake = fakeConnection();
      const auth = createScramOnlyAuth('secret');
      expect(auth.refused()).toBe(false);
      expect(await auth.password()).toBe('secret');
      auth.guard(fake.connection);
      fake.emit(event);
      expect(auth.refused()).toBe(true);
      await expect(auth.password()).rejects.toThrow(
        new NotScramError('server did not ask for SCRAM-SHA-256')
      );
      expect(fake.destroyed).toEqual([]);
    }
  );

  it('destroys the stream with NotScramError when requested', async () => {
    const fake = fakeConnection();
    const auth = createScramOnlyAuth('secret', { destroyStreamOnRefusal: true });
    auth.guard(fake.connection);
    fake.emit('authenticationMD5Password');
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]).toBeInstanceOf(NotScramError);
    expect(fake.destroyed[0]?.message).toBe('server did not ask for SCRAM-SHA-256');
    await expect(auth.password()).rejects.toBeInstanceOf(NotScramError);
  });
});
