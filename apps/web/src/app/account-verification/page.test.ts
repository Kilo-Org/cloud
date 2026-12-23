import * as React from 'react';
import type { User } from '@kilocode/db/schema';
import { StytchClient } from '@/components/auth/StytchClient';
import { AccountCreationScreen } from '@/components/auth/AccountCreationScreen';
import AccountVerificationPage from './page';

// @swc/jest compiles JSX with the classic runtime, and the page imports no
// React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

const mockRedirect = jest.fn<never, [string]>(url => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
jest.mock('next/navigation', () => ({
  redirect: (...args: [string]) => mockRedirect(...args),
}));

const mockGetUserFromAuthOrRedirect = jest.fn<Promise<User>, [string?]>();
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: (...args: [string?]) => mockGetUserFromAuthOrRedirect(...args),
}));

const mockGetStytchStatus = jest.fn();
const mockHandleSignupPromotion = jest.fn();
jest.mock('@/lib/stytch', () => ({
  getStytchStatus: (...args: unknown[]) => mockGetStytchStatus(...args),
  handleSignupPromotion: (...args: unknown[]) => mockHandleSignupPromotion(...args),
}));

const mockCompleteAccountVerification = jest.fn();
jest.mock('@/lib/account-verification', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/account-verification'),
  completeAccountVerification: (...args: unknown[]) => mockCompleteAccountVerification(...args),
}));

jest.mock('@/components/auth/StytchClient', () => ({
  StytchClient: () => null,
}));

jest.mock('@/components/auth/AccountCreationScreen', () => ({
  AccountCreationScreen: () => null,
}));

type TestElementProps = { children?: React.ReactNode; [key: string]: unknown };

function findElement(
  node: React.ReactNode,
  type: unknown
): React.ReactElement<TestElementProps> | undefined {
  if (!React.isValidElement<TestElementProps>(node)) return undefined;
  if (node.type === type) return node;

  let found: React.ReactElement<TestElementProps> | undefined;
  React.Children.forEach(node.props.children, child => {
    found ??= findElement(child, type);
  });
  return found;
}

function makeUser(overrides: Partial<User> = {}): User {
  const now = new Date().toISOString();
  return {
    id: 'user-1',
    google_user_email: 'user@example.com',
    google_user_name: 'Test User',
    google_user_image_url: 'https://example.com/avatar.png',
    stripe_customer_id: 'stripe-user-1',
    hosted_domain: '@@NON_WORKSPACE_GOOGLE_ACCOUNT@@',
    created_at: now,
    updated_at: now,
    microdollars_used: 0,
    kilo_pass_threshold: null,
    total_microdollars_acquired: 0,
    is_admin: false,
    blocked_reason: null,
    has_validation_novel_card_with_hold: false,
    has_validation_stytch: null,
    api_token_pepper: null,
    web_session_pepper: null,
    auto_top_up_enabled: false,
    default_model: null,
    is_bot: false,
    next_credit_expiration_at: null,
    cohorts: {},
    completed_welcome_form: false,
    linkedin_url: null,
    github_url: null,
    discord_server_membership_verified_at: null,
    openrouter_upstream_safety_identifier: null,
    openrouter_downstream_safety_identifier: null,
    customer_source: null,
    ...overrides,
  } as User;
}

describe('GET /account-verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('ignores telemetry_id on GET for unverified users, never calls Stytch, and renders StytchClient', async () => {
    mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: null }));

    const element = await AccountVerificationPage({
      searchParams: Promise.resolve({ telemetry_id: 'attacker-banned-telemetry-id' }),
      params: Promise.resolve(undefined),
    });

    expect(mockCompleteAccountVerification).not.toHaveBeenCalled();
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
    expect(mockHandleSignupPromotion).not.toHaveBeenCalled();
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(findElement(element, StytchClient)).toBeDefined();
    expect(findElement(element, AccountCreationScreen)).toBeDefined();
  });

  it('ignores telemetry_id alongside bonus callbackPath on GET and renders StytchClient', async () => {
    mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: null }));

    const element = await AccountVerificationPage({
      searchParams: Promise.resolve({
        telemetry_id: 'attacker-telemetry-id',
        callbackPath: '/openclaw-advisor?code=ABCD-1234',
      }),
      params: Promise.resolve(undefined),
    });

    expect(mockCompleteAccountVerification).not.toHaveBeenCalled();
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
    expect(mockHandleSignupPromotion).not.toHaveBeenCalled();
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(findElement(element, StytchClient)).toBeDefined();
  });

  it.each([true, false])(
    'redirects already-validated users (has_validation_stytch=%s) without calling Stytch even when telemetry_id is present',
    async validationStatus => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(
        makeUser({ has_validation_stytch: validationStatus })
      );

      await expect(
        AccountVerificationPage({
          searchParams: Promise.resolve({
            telemetry_id: 'attacker-telemetry-id',
            callbackPath: '/get-started',
          }),
          params: Promise.resolve(undefined),
        })
      ).rejects.toThrow('NEXT_REDIRECT:/get-started');

      expect(mockCompleteAccountVerification).not.toHaveBeenCalled();
      expect(mockGetStytchStatus).not.toHaveBeenCalled();
      expect(mockHandleSignupPromotion).not.toHaveBeenCalled();
    }
  );

  it('strips /c/ callbacks and applies app-link interstitial for already-validated users', async () => {
    mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: true }));

    await expect(
      AccountVerificationPage({
        searchParams: Promise.resolve({ callbackPath: '/c/summit' }),
        params: Promise.resolve(undefined),
      })
    ).rejects.toThrow('NEXT_REDIRECT:/get-started');

    await expect(
      AccountVerificationPage({
        searchParams: Promise.resolve({ callbackPath: '/organizations/org-123' }),
        params: Promise.resolve(undefined),
      })
    ).rejects.toThrow('NEXT_REDIRECT:/users/continue?to=%2Forganizations%2Forg-123');

    expect(mockCompleteAccountVerification).not.toHaveBeenCalled();
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
  });
});
