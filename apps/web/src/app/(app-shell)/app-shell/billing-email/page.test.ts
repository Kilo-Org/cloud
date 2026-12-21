const mockRequireAppShellUser = jest.fn();
const mockGetStripeClient = jest.fn();
const mockCaptureException = jest.fn();

jest.mock('@/lib/app-shell/session', () => ({
  requireAppShellUser: () => mockRequireAppShellUser(),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: () => mockGetStripeClient(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

jest.mock('../components/billing-email-form', () => ({
  BillingEmailForm: ({ currentEmail }: { currentEmail: string }) => `FORM:${currentEmail}`,
}));

jest.mock('../components/shell-outcome', () => ({
  ShellOutcome: ({ title }: { title: string }) => `OUTCOME:${title}`,
}));

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AppShellBillingEmailPage from './page';

const globalWithReact = globalThis as typeof globalThis & { React?: typeof React };
globalWithReact.React = React;

const user = {
  id: 'user-1',
  google_user_email: 'owner@example.com',
  stripe_customer_id: 'cus_123',
};

const savedSkipStripe = process.env.SKIP_STRIPE_API;

beforeEach(() => {
  jest.resetAllMocks();
  mockRequireAppShellUser.mockResolvedValue(user);
  mockCaptureException.mockResolvedValue(undefined);
  if (savedSkipStripe === undefined) delete process.env.SKIP_STRIPE_API;
  else process.env.SKIP_STRIPE_API = savedSkipStripe;
});

afterEach(() => {
  if (savedSkipStripe === undefined) delete process.env.SKIP_STRIPE_API;
  else process.env.SKIP_STRIPE_API = savedSkipStripe;
});

test('renders the shell failure when the app-shell session is absent', async () => {
  mockRequireAppShellUser.mockResolvedValue(null);

  const html = renderToStaticMarkup(await AppShellBillingEmailPage());

  expect(html).toContain('OUTCOME:Start again from the Kilo App');
  expect(mockGetStripeClient).not.toHaveBeenCalled();
});

test('falls back to the account email when no Stripe customer is linked', async () => {
  mockRequireAppShellUser.mockResolvedValue({ ...user, stripe_customer_id: null });

  const html = renderToStaticMarkup(await AppShellBillingEmailPage());

  expect(html).toContain('FORM:owner@example.com');
  expect(mockGetStripeClient).not.toHaveBeenCalled();
});

test('skips Stripe in local development and uses the account email', async () => {
  process.env.SKIP_STRIPE_API = 'true';

  const html = renderToStaticMarkup(await AppShellBillingEmailPage());

  expect(html).toContain('FORM:owner@example.com');
  expect(mockGetStripeClient).not.toHaveBeenCalled();
});

test('renders the live Stripe customer billing email when present', async () => {
  mockGetStripeClient.mockResolvedValue({
    customers: {
      retrieve: jest.fn().mockResolvedValue({
        deleted: false,
        email: 'billing@example.com',
      }),
    },
  });

  const html = renderToStaticMarkup(await AppShellBillingEmailPage());

  expect(html).toContain('FORM:billing@example.com');
  expect(mockCaptureException).not.toHaveBeenCalled();
});

test('falls back to the account email when the Stripe customer is missing', async () => {
  mockGetStripeClient.mockResolvedValue({
    customers: {
      retrieve: jest.fn().mockRejectedValue({ code: 'resource_missing' }),
    },
  });

  const html = renderToStaticMarkup(await AppShellBillingEmailPage());

  expect(html).toContain('FORM:owner@example.com');
  expect(mockCaptureException).not.toHaveBeenCalled();
});

test('falls back to the account email when Stripe returns a deleted customer', async () => {
  mockGetStripeClient.mockResolvedValue({
    customers: {
      retrieve: jest.fn().mockResolvedValue({ deleted: true, email: null }),
    },
  });

  const html = renderToStaticMarkup(await AppShellBillingEmailPage());

  expect(html).toContain('FORM:owner@example.com');
});

test('reports unexpected Stripe failures and still falls back', async () => {
  const failure = new Error('Stripe unavailable');
  mockGetStripeClient.mockResolvedValue({
    customers: {
      retrieve: jest.fn().mockRejectedValue(failure),
    },
  });

  const html = renderToStaticMarkup(await AppShellBillingEmailPage());

  expect(html).toContain('FORM:owner@example.com');
  expect(mockCaptureException).toHaveBeenCalledWith(
    failure,
    expect.objectContaining({ tags: expect.objectContaining({ section: 'billing-email' }) })
  );
});
