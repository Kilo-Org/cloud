import { describe, expect, it } from 'vitest';
import { isRetryableDeleteConflict, isSerializationFailure } from './session-delete-serialization';

describe('session delete race classification', () => {
  it('retries a serialization failure, also when it is wrapped', () => {
    expect(isSerializationFailure({ code: '40001' })).toBe(true);
    expect(isRetryableDeleteConflict({ code: '40001' })).toBe(true);
    expect(isRetryableDeleteConflict(new Error('wrapped', { cause: { code: '40001' } }))).toBe(
      true
    );
  });

  it('retries a PostgreSQL deadlock reported by the driver', () => {
    expect(isRetryableDeleteConflict(new Error('wrapped', { cause: { code: '40P01' } }))).toBe(
      true
    );
  });

  it('retries only the session tree parent constraint, not another foreign key', () => {
    expect(
      isRetryableDeleteConflict({
        code: '23503',
        constraint: 'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      })
    ).toBe(true);
    expect(isRetryableDeleteConflict({ code: '23503', constraint: 'another_table_fk' })).toBe(
      false
    );
    expect(isRetryableDeleteConflict({ code: '23505' })).toBe(false);
  });
});
