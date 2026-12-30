import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UnifiedInvoice } from '@/types/billing';
import type * as StripeClient from '@kilocode/web-shared/lib/stripe-client';
import type {
  InvoicesErrorState as InvoicesErrorStateComponent,
  InvoicesPageClient as InvoicesPageClientComponent,
} from './InvoicesPageClient';
import type InvoicesLoadingComponent from './loading';
import type InvoicesPageComponent from './page';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockGetUserFromAuthOrRedirect =
  jest.fn<
    (url: string) => Promise<{ id: string; google_user_email: string; stripe_customer_id: string }>
  >();
const mockGetStripeInvoices = jest.fn<(customerId: string) => Promise<UnifiedInvoice[]>>();
const mockRetrieveCustomer = jest.fn<(customerId: string) => Promise<unknown>>();
const mockGetStripeClient =
  jest.fn<() => Promise<{ customers: { retrieve: typeof mockRetrieveCustomer } }>>();
const mockCaptureException = jest.fn<(error: unknown, context?: unknown) => void>();
const mockRouterRefresh = jest.fn<() => void>();

jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({
    title,
    subtitle,
    headerActions,
    children,
  }: {
    title?: React.ReactNode;
    subtitle?: React.ReactNode;
    headerActions?: React.ReactNode;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      'div',
      null,
      React.createElement('h1', null, title),
      subtitle ? React.createElement('div', { 'data-testid': 'page-subtitle' }, subtitle) : null,
      headerActions,
      children
    ),
}));

jest.mock('@/components/invoices/ChangeBillingEmailDialog', () => ({
  ChangeBillingEmailDialog: ({
    children,
    onEmailUpdated,
  }: {
    children: React.ReactNode;
    onEmailUpdated?: (email: string) => void;
  }) =>
    React.createElement(
      React.Fragment,
      null,
      children,
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'update-billing-email',
          onClick: () => onEmailUpdated?.('updated@example.com'),
        },
        'Update billing email in test'
      )
    ),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => mockRouterRefresh() }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement('a', { href, ...props }, children),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: (url: string) => mockGetUserFromAuthOrRedirect(url),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const actual = jest.requireActual<typeof StripeClient>('@kilocode/web-shared/lib/stripe-client');
  return {
    ...actual,
    getStripeClient: () => mockGetStripeClient(),
  };
});

jest.mock('@/lib/stripe', () => ({
  getStripeInvoices: (customerId: string) => mockGetStripeInvoices(customerId),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: (error: unknown, context?: unknown) => mockCaptureException(error, context),
}));

let InvoicesPageClient!: typeof InvoicesPageClientComponent;
let InvoicesErrorState!: typeof InvoicesErrorStateComponent;
let InvoicesLoading!: typeof InvoicesLoadingComponent;
let InvoicesPage!: typeof InvoicesPageComponent;

beforeAll(async () => {
  ({ InvoicesPageClient, InvoicesErrorState } = await import('./InvoicesPageClient'));
  InvoicesLoading = (await import('./loading')).default;
  InvoicesPage = (await import('./page')).default;
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    linkedom = requireFromNext('linkedom') as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  for (const name of names) previous.set(name, globals[name]);
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

function reactProps(element: Element): Record<string, (...args: any[]) => any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

const paidInvoice: UnifiedInvoice = {
  id: 'in_1234567890',
  number: 'INV-2042',
  status: 'paid',
  amount_due: 2500,
  currency: 'usd',
  created: 1735689600,
  hosted_invoice_url: 'https://invoice.stripe.com/i/123',
  invoice_pdf: 'https://invoice.stripe.com/pdf/123',
  description: 'Kilo Code Pro subscription',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserFromAuthOrRedirect.mockResolvedValue({
    id: 'user-1',
    google_user_email: 'login@example.com',
    stripe_customer_id: 'cus_123',
  });
  mockGetStripeInvoices.mockResolvedValue([]);
  mockRetrieveCustomer.mockResolvedValue({ id: 'cus_123', email: 'billing@example.com' });
  mockGetStripeClient.mockResolvedValue({ customers: { retrieve: mockRetrieveCustomer } });
  mockCaptureException.mockReturnValue(undefined);
});

describe('InvoicesPageClient', () => {
  it('renders guided empty state with billing email context and next-step links', () => {
    const html = renderToStaticMarkup(
      createElement(InvoicesPageClient, {
        invoices: [],
        billingEmail: 'owner@example.com',
      })
    );

    expect(html).toContain('View and download invoices for your Kilo Code account.');
    expect(html).toContain('Billing email');
    expect(html).toContain('owner@example.com');
    expect(html).toContain('Change billing email');
    expect(html).not.toContain('Change Billing Email');
    expect(html).toContain('No invoices yet');
    expect(html).not.toContain('No invoices found.');
    expect(html).toContain('href="/credits"');
    expect(html).toContain('Add credits');
    expect(html).toContain('href="/subscriptions"');
    expect(html).toContain('View subscriptions');
  });

  it('renders accessible invoice cards with semantic status badges and safe external links', () => {
    const html = renderToStaticMarkup(
      createElement(InvoicesPageClient, {
        invoices: [paidInvoice],
        billingEmail: 'owner@example.com',
      })
    );

    expect(html).toContain('Invoice INV-2042');
    expect(html).toContain('Paid');
    expect(html).toContain('text-status-success');
    expect(html).not.toContain('bg-green-900/20');
    expect(html).toContain('Kilo Code Pro subscription');
    expect(html).toContain('$25.00');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('font-mono');
    expect(html).toContain('href="https://invoice.stripe.com/i/123"');
    expect(html).toContain('href="https://invoice.stripe.com/pdf/123"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
    expect(html).not.toContain('No invoices yet');
  });

  it('renders void and uncollectible invoices with destructive semantic badges', () => {
    const html = renderToStaticMarkup(
      createElement(InvoicesPageClient, {
        invoices: [
          { ...paidInvoice, id: 'in_void', number: 'INV-2043', status: 'Void' },
          {
            ...paidInvoice,
            id: 'in_uncollectible',
            number: 'INV-2044',
            status: 'uncollectible',
          },
        ],
        billingEmail: 'owner@example.com',
      })
    );

    expect(html).toContain('Void');
    expect(html).toContain('Uncollectible');
    expect(html).toContain('text-status-destructive');
    expect(html).not.toContain('text-status-success');
  });

  it('refreshes server data when the dialog reports a save and keeps the server prop until refreshed', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      act(() => {
        root = createRoot(dom.container);
        root.render(
          createElement(InvoicesPageClient, {
            invoices: [],
            billingEmail: 'old@example.com',
          })
        );
      });
      expect(dom.container.textContent).toContain('old@example.com');

      const updateButton = dom.container.querySelector('[data-testid="update-billing-email"]');
      if (!updateButton) throw new Error('email update trigger missing');
      act(() => {
        reactProps(updateButton).onClick();
      });

      expect(mockRouterRefresh).toHaveBeenCalledTimes(1);
      expect(dom.container.textContent).toContain('old@example.com');
      expect(dom.container.textContent).not.toContain('updated@example.com');
    } finally {
      if (root) {
        act(() => root?.unmount());
      }
      dom.cleanup();
    }
  });

  it('resyncs the visible billing email when the server prop changes', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      act(() => {
        root = createRoot(dom.container);
        root.render(
          createElement(InvoicesPageClient, {
            invoices: [],
            billingEmail: 'first@example.com',
          })
        );
      });
      expect(dom.container.textContent).toContain('first@example.com');

      act(() => {
        root?.render(
          createElement(InvoicesPageClient, {
            invoices: [],
            billingEmail: 'second@example.com',
          })
        );
      });

      expect(dom.container.textContent).toContain('second@example.com');
      expect(dom.container.textContent).not.toContain('first@example.com');
    } finally {
      if (root) {
        act(() => root?.unmount());
      }
      dom.cleanup();
    }
  });
});

describe('InvoicesLoading', () => {
  it('marks the loading layout busy and mirrors the billing row and invoice cards', () => {
    const html = renderToStaticMarkup(createElement(InvoicesLoading));

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Loading invoices');
    expect(html).toContain('animate-pulse');
    expect(html).toContain('flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between');
    expect(html).not.toContain('Change Billing Email');
  });
});

describe('InvoicesErrorState', () => {
  it('offers a retry action for retryable failures using destructive semantic tokens', () => {
    const html = renderToStaticMarkup(createElement(InvoicesErrorState, { retryable: true }));

    expect(html).toContain('role="alert"');
    expect(html).toContain('Unable to load invoices');
    expect(html).toContain('Try again');
    expect(html).toContain('text-status-destructive');
    expect(html).not.toContain('text-red-600');
  });

  it('offers a support path with page context for non-retryable billing profile failures', () => {
    const html = renderToStaticMarkup(createElement(InvoicesErrorState, { retryable: false }));

    expect(html).toContain('role="alert"');
    expect(html).toContain('Billing profile unavailable');
    expect(html).not.toContain('Try again');
    expect(html).toContain('View and download invoices for your Kilo Code account.');
    expect(html).toContain('href="https://kilo.ai/support"');
    expect(html).toContain('Contact support');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});

describe('InvoicesPage', () => {
  it('shows the Stripe customer billing email and preserves auth redirect handling', async () => {
    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith('/users/sign_in');
    expect(mockRetrieveCustomer).toHaveBeenCalledWith('cus_123');
    expect(markup).toContain('billing@example.com');
    expect(markup).not.toContain('Unable to load invoices');
  });

  it('falls back to the account email when the Stripe customer lookup fails', async () => {
    mockRetrieveCustomer.mockRejectedValue(new Error('Stripe is unavailable'));

    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(markup).toContain('login@example.com');
    expect(markup).not.toContain('Unable to load invoices');
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ section: 'invoices', step: 'billing-email' }),
      })
    );
  });

  it('renders a retryable alert when the invoice service fails transiently', async () => {
    mockGetStripeInvoices.mockRejectedValue(
      Object.assign(new Error('Stripe API error'), { type: 'StripeAPIError' })
    );

    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Unable to load invoices');
    expect(markup).toContain('Try again');
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { section: 'invoices' },
        extra: { userId: 'user-1' },
      })
    );
  });

  it('renders a retryable alert when the Stripe secret cannot be read transiently', async () => {
    mockGetStripeInvoices.mockRejectedValue(
      Object.assign(new Error('Secret temporarily unavailable'), {
        name: 'SecretUnavailableError',
      })
    );

    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Unable to load invoices');
    expect(markup).toContain('Try again');
    expect(markup).not.toContain('Billing profile unavailable');
  });

  it('renders a guided empty state when the Stripe customer no longer exists', async () => {
    mockRetrieveCustomer.mockRejectedValue(
      Object.assign(new Error('Customer cus_123 does not exist'), {
        type: 'StripeInvalidRequestError',
        code: 'resource_missing',
      })
    );
    mockGetStripeInvoices.mockRejectedValue(
      Object.assign(new Error('Customer cus_123 does not exist'), {
        type: 'StripeInvalidRequestError',
        code: 'resource_missing',
      })
    );

    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain('Billing profile unavailable');
    expect(markup).toContain('No invoices yet');
    expect(markup).toContain('login@example.com');
    expect(markup).toContain('href="/credits"');
    expect(markup).toContain('href="/subscriptions"');
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('renders a guided empty state without calling Stripe when no customer is stored', async () => {
    mockGetUserFromAuthOrRedirect.mockResolvedValue({
      id: 'user-2',
      google_user_email: 'new@example.com',
      stripe_customer_id: '',
    });

    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(mockGetStripeInvoices).not.toHaveBeenCalled();
    expect(mockRetrieveCustomer).not.toHaveBeenCalled();
    expect(markup).not.toContain('role="alert"');
    expect(markup).toContain('No invoices yet');
    expect(markup).toContain('new@example.com');
    expect(markup).toContain('href="/credits"');
  });

  it('skips Stripe and shows the guided empty state when local Stripe is disabled', async () => {
    process.env.SKIP_STRIPE_API = 'true';
    try {
      const markup = renderToStaticMarkup(await InvoicesPage());

      expect(mockGetStripeInvoices).not.toHaveBeenCalled();
      expect(mockRetrieveCustomer).not.toHaveBeenCalled();
      expect(markup).not.toContain('role="alert"');
      expect(markup).toContain('No invoices yet');
      expect(markup).toContain('login@example.com');
    } finally {
      delete process.env.SKIP_STRIPE_API;
    }
  });

  it('renders a non-retryable billing profile alert for invalid Stripe requests', async () => {
    mockGetStripeInvoices.mockRejectedValue(
      Object.assign(new Error('Invalid API parameter'), { type: 'StripeInvalidRequestError' })
    );

    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Billing profile unavailable');
    expect(markup).toContain('href="https://kilo.ai/support"');
    expect(markup).not.toContain('Try again');
  });

  it('renders a non-retryable alert for untyped configuration errors', async () => {
    mockGetStripeInvoices.mockRejectedValue(
      new Error('STRIPE_SECRET_KEY environment variable is not set')
    );

    const markup = renderToStaticMarkup(await InvoicesPage());

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Billing profile unavailable');
    expect(markup).not.toContain('Try again');
  });
});
