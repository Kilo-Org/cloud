import { describe, expect, it } from 'vitest';
import {
  ADMIN_READ_PROXY_PATH,
  ADMIN_SECRETS_PATH,
  ADMIN_SECRETS_PRODUCTION_PATH,
  ADMIN_SIGN_IN_CALLBACK_PATHS,
  ADMIN_SIGNING_KEYS_PATH,
  ADMIN_STEP_UP_PATHS,
  DEFAULT_ADMIN_RETURN_PATH,
  MAX_ADMIN_RETURN_PATH_LENGTH,
  PRODUCTION_SECRETS_REAUTH_PATH,
  REAUTH_REQUIRED_PARAM,
  REAUTH_REQUIRED_VALUE,
  markReauthRequired,
  reauthRequiredFromSearch,
  safeAdminReturnPath,
  scrubbedReauthUrl,
} from './signin';

describe('the admin return-path and re-auth contract', () => {
  it('pins the exact admin sign-in callback destinations', () => {
    expect(ADMIN_SIGN_IN_CALLBACK_PATHS).toEqual([
      '/admin/secrets',
      '/admin/secrets?tab=production',
      '/admin/signing-keys',
    ]);
    expect(ADMIN_SECRETS_PATH).toBe('/admin/secrets');
    expect(ADMIN_SECRETS_PRODUCTION_PATH).toBe('/admin/secrets?tab=production');
    expect(ADMIN_SIGNING_KEYS_PATH).toBe('/admin/signing-keys');
    // Every exact callback destination names a shared step-up admin path.
    for (const callbackPath of ADMIN_SIGN_IN_CALLBACK_PATHS) {
      const pathname = new URL(callbackPath, 'https://admin.invalid').pathname;
      expect(ADMIN_STEP_UP_PATHS).toContain(pathname);
    }
  });

  it('pins the step-up admin path prefixes', () => {
    expect(ADMIN_STEP_UP_PATHS).toEqual([
      ADMIN_SECRETS_PATH,
      ADMIN_READ_PROXY_PATH,
      ADMIN_SIGNING_KEYS_PATH,
    ]);
    expect(ADMIN_READ_PROXY_PATH).toBe('/admin/read-proxy');
  });

  it('builds the recovery path from the shared parameter and value', () => {
    expect(REAUTH_REQUIRED_PARAM).toBe('reauth_required');
    expect(REAUTH_REQUIRED_VALUE).toBe('1');
    expect(PRODUCTION_SECRETS_REAUTH_PATH).toBe('/admin/secrets?tab=production&reauth_required=1');
    expect(PRODUCTION_SECRETS_REAUTH_PATH.startsWith(`${ADMIN_SECRETS_PRODUCTION_PATH}&`)).toBe(
      true
    );
  });

  it('detects only reauth_required=1 and scrubs only that flag', () => {
    expect(reauthRequiredFromSearch('?reauth_required=1')).toBe(true);
    expect(reauthRequiredFromSearch('?reauth_required=0')).toBe(false);
    expect(reauthRequiredFromSearch('?reauth_required')).toBe(false);
    expect(reauthRequiredFromSearch('?other=1')).toBe(false);
    expect(reauthRequiredFromSearch('')).toBe(false);

    expect(scrubbedReauthUrl('/admin/secrets', '?reauth_required=1', '')).toBe('/admin/secrets');
    expect(scrubbedReauthUrl('/admin/secrets', '?a=1&reauth_required=1&b=2', '#frag')).toBe(
      '/admin/secrets?a=1&b=2#frag'
    );
  });

  it('validates admin return paths from one shared contract', () => {
    expect(DEFAULT_ADMIN_RETURN_PATH).toBe('/admin');
    expect(MAX_ADMIN_RETURN_PATH_LENGTH).toBe(2048);
    expect(safeAdminReturnPath('/admin/secrets?tab=production')).toBe(
      '/admin/secrets?tab=production'
    );
    expect(safeAdminReturnPath('/admin/secrets%2F%2Fevil')).toBe('/admin/secrets%2F%2Fevil');
    expect(
      safeAdminReturnPath(`/admin?pad=${'a'.repeat(2048 - '/admin?pad='.length)}`)
    ).not.toBeNull();
    expect(safeAdminReturnPath(`/admin?pad=${'a'.repeat(2048)}`)).toBeNull();
    for (const candidate of [
      null,
      undefined,
      '',
      '/users/sign_in',
      '/admin/../users',
      '/admin/secrets//evil',
      '/admin?next=//evil.test',
      '/admin#//evil.test',
      '/admin?next=/\t/evil.test',
      '/admin/\t/evil.test',
      '/admin?next=/\n/evil.test',
      '/admin?next=/\r/evil.test',
      '/admin?next=/\x00/evil.test',
      '/admin?next=/\x7f/evil.test',
      '/admin/secrets\u00e9',
      '/admin/secrets\x80',
      '/admin@evil.test',
      String.raw`/admin\evil`,
      'https://app.kilo.ai/admin/secrets',
    ]) {
      expect(safeAdminReturnPath(candidate)).toBeNull();
    }
    const origin = 'https://app.kilo.ai';
    expect(safeAdminReturnPath(`${origin}/admin/secrets`, origin)).toBe('/admin/secrets');
    expect(safeAdminReturnPath(`${origin}/admin?next=//evil.test`, origin)).toBeNull();
    expect(safeAdminReturnPath(`${origin}/admin#//evil.test`, origin)).toBeNull();
    expect(safeAdminReturnPath(`${origin}/admin?next=/\t/evil.test`, origin)).toBeNull();
    expect(safeAdminReturnPath(`${origin}/admin/\t/evil.test`, origin)).toBeNull();
    expect(safeAdminReturnPath('https://evil.test/admin', origin)).toBeNull();
    expect(safeAdminReturnPath('https://user@example.com/admin', origin)).toBeNull();
    expect(safeAdminReturnPath(`${origin}/admin/secrets`, 'https://other.kilo.ai')).toBeNull();
  });

  it('marks a destination with the shared recovery flag', () => {
    const marked = markReauthRequired(
      new URL('https://app.kilo.ai/admin/secrets?tab=production#approval')
    );
    expect(marked.toString()).toBe(
      'https://app.kilo.ai/admin/secrets?tab=production&reauth_required=1#approval'
    );
    expect(reauthRequiredFromSearch(marked.search)).toBe(true);
  });
});
