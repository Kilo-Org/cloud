import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY,
  awsAccessPortalLink,
  awsAccessPortalRoleName,
  awsAccessPortalStartUrl,
  clearLegacyAwsAccessPortalStorage,
} from './aws-access-portal';

describe('AWS access portal legacy storage cleanup', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it('removes the unscoped legacy entry without touching scoped entries', () => {
    const storage = new Map<string, string>([
      [AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY, '{"portalUrl":"https://old.example/start"}'],
      [`${AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY}:user-a:personal`, '{"roleName":"Role"}'],
    ]);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: { removeItem: jest.fn((key: string) => storage.delete(key)) },
      },
    });

    clearLegacyAwsAccessPortalStorage();

    expect(storage.has(AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY)).toBe(false);
    expect(storage.get(`${AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY}:user-a:personal`)).toBe(
      '{"roleName":"Role"}'
    );
  });

  it('does nothing without a browser window', () => {
    Reflect.deleteProperty(globalThis, 'window');
    expect(() => clearLegacyAwsAccessPortalStorage()).not.toThrow();
  });

  it('warns without throwing when the localStorage getter throws', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          get localStorage(): Storage {
            throw new Error('storage blocked');
          },
        },
      });

      expect(() => clearLegacyAwsAccessPortalStorage()).not.toThrow();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY),
        expect.any(Error)
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('warns without throwing when removeItem throws', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          localStorage: {
            removeItem: () => {
              throw new Error('storage blocked');
            },
          },
        },
      });

      expect(() => clearLegacyAwsAccessPortalStorage()).not.toThrow();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY),
        expect.any(Error)
      );
    } finally {
      warn.mockRestore();
    }
  });
});

const destination =
  'https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create/review?templateURL=https%3A%2F%2Fexample.s3.us-east-1.amazonaws.com%2Ft.json&param_A=b';

describe('AWS access portal link', () => {
  it('accepts the portal URL as the browser shows it', () => {
    for (const input of [
      'https://d-1234567890.awsapps.com/start',
      ' https://d-1234567890.awsapps.com/start/#/?tab=accounts ',
      'd-1234567890.awsapps.com/start/',
      'https://D-1234567890.AWSAPPS.com/start',
    ])
      expect(awsAccessPortalStartUrl(input)).toBe('https://d-1234567890.awsapps.com/start');
  });

  it('rejects a URL that is not an AWS access portal', () => {
    for (const input of [
      '',
      'http://d-1234567890.awsapps.com/start',
      'https://d-1234567890.awsapps.com.example.com/start',
      'https://example.com/start',
      'https://user@d-1234567890.awsapps.com/start',
      'https://d-1234567890.awsapps.com:8443/start',
      'https://d-1234567890.awsapps.com/other',
      'javascript:alert(1)',
    ])
      expect(awsAccessPortalStartUrl(input)).toBeNull();
  });

  it('accepts only an IAM role name', () => {
    expect(awsAccessPortalRoleName(' AdministratorAccess ')).toBe('AdministratorAccess');
    expect(awsAccessPortalRoleName('Admin&destination=x')).toBeNull();
    expect(awsAccessPortalRoleName('')).toBeNull();
  });

  it('opens the launch link after the portal signs in', () => {
    const link = awsAccessPortalLink({
      portalUrl: 'https://d-1234567890.awsapps.com/start/#/?tab=accounts',
      roleName: 'AdministratorAccess',
      accountId: '123456789012',
      destination,
    });
    expect(link).not.toBeNull();
    const [start, fragment] = (link ?? '').split('#/console?');
    expect(start).toBe('https://d-1234567890.awsapps.com/start/');
    const query = new URLSearchParams(fragment);
    expect(Object.fromEntries(query)).toEqual({
      account_id: '123456789012',
      role_name: 'AdministratorAccess',
      destination,
    });
  });

  it('gives no link for an invalid account', () => {
    expect(
      awsAccessPortalLink({
        portalUrl: 'https://d-1234567890.awsapps.com/start',
        roleName: 'AdministratorAccess',
        accountId: '1234',
        destination,
      })
    ).toBeNull();
  });
});
