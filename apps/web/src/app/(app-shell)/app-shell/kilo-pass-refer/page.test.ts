import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImpactAdvocateProgramKey, ImpactReferralProduct } from '@kilocode/db/schema-types';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as AdvocateModule from '@/lib/impact/advocate';
import type * as ReferralModule from '@/lib/impact/referral';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockHeaders = jest.fn<() => Promise<Headers>>();

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { insert: jest.fn() },
}));
jest.mock('@kilocode/db/schema', () => ({
  referral_codes: { kilo_user_id: 'kilo_user_id' },
}));
jest.mock('@/lib/app-shell/session', () => ({
  requireAppShellUser: jest.fn(),
}));
jest.mock('@/lib/impact/advocate', () => ({
  getImpactAdvocateProgramKeyForProduct: jest.fn(),
  getImpactAdvocateWidgetId: jest.fn(),
  issueImpactAdvocateVerifiedAccessToken: jest.fn(),
}));
jest.mock('@/lib/impact/referral', () => ({
  countryCodeFromHeaders: jest.fn(),
  localeFromHeaders: jest.fn(),
  queueImpactAdvocateSelfRegistration: jest.fn(),
}));
jest.mock('../components/referral-widget', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    KiloPassReferralWidget: ({ token, widgetId }: { token: string; widgetId: string }) =>
      ReactActual.createElement(
        'output',
        { 'data-referral-widget': 'ready', 'data-token': token, 'data-widget': widgetId },
        'Referral widget'
      ),
  };
});
jest.mock('../components/shell-outcome', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ShellOutcome: ({
      kind,
      title,
      description,
    }: {
      kind: string;
      title: string;
      description: string;
    }) => ReactActual.createElement('output', { 'data-outcome': kind }, `${title}: ${description}`),
  };
});

const { db } = jest.requireMock<{ db: { insert: jest.Mock } }>('@kilocode/web-shared/lib/drizzle');
const { requireAppShellUser } = jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const {
  getImpactAdvocateProgramKeyForProduct,
  getImpactAdvocateWidgetId,
  issueImpactAdvocateVerifiedAccessToken,
} = jest.requireMock<typeof AdvocateModule>('@/lib/impact/advocate');
const { countryCodeFromHeaders, localeFromHeaders, queueImpactAdvocateSelfRegistration } =
  jest.requireMock<typeof ReferralModule>('@/lib/impact/referral');
const AppShellKiloPassReferPage = jest.requireActual<typeof PageModule>('./page').default;

const mockRequireUser = jest.mocked(requireAppShellUser);
const mockProgramKey = jest.mocked(getImpactAdvocateProgramKeyForProduct);
const mockWidgetId = jest.mocked(getImpactAdvocateWidgetId);
const mockIssueToken = jest.mocked(issueImpactAdvocateVerifiedAccessToken);
const mockLocale = jest.mocked(localeFromHeaders);
const mockCountry = jest.mocked(countryCodeFromHeaders);
const mockQueueRegistration = jest.mocked(queueImpactAdvocateSelfRegistration);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const USER = shellUser(USER_ID);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

let requestHeaders: Headers;

beforeEach(() => {
  jest.clearAllMocks();
  requestHeaders = new Headers({
    'accept-language': 'de-DE,de;q=0.9',
    'x-vercel-ip-country': 'DE',
  });
  mockHeaders.mockResolvedValue(requestHeaders);
  mockRequireUser.mockResolvedValue(USER);
  mockProgramKey.mockReturnValue(ImpactAdvocateProgramKey.KiloPass);
  mockWidgetId.mockReturnValue('widget-1');
  mockIssueToken.mockResolvedValue('verified-access-token' as never);
  mockLocale.mockReturnValue('de');
  mockCountry.mockReturnValue('DE');
  mockQueueRegistration.mockResolvedValue(undefined as never);
  const onConflictDoNothing = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const values = jest.fn().mockReturnValue({ onConflictDoNothing });
  db.insert.mockReturnValue({ values });
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(await AppShellKiloPassReferPage());
}

describe('AppShellKiloPassReferPage', () => {
  it('renders the referral widget for a human shell session and queues self-registration', async () => {
    const html = await renderPage();

    expect(html).toContain('data-referral-widget="ready"');
    expect(html).toContain('data-token="verified-access-token"');
    expect(html).toContain('data-widget="widget-1"');
    expect(mockProgramKey).toHaveBeenCalledWith(ImpactReferralProduct.KiloPass);
    expect(mockIssueToken).toHaveBeenCalledWith(USER, expect.any(Date), {
      programKey: ImpactAdvocateProgramKey.KiloPass,
    });
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(mockLocale).toHaveBeenCalledWith(requestHeaders);
    expect(mockCountry).toHaveBeenCalledWith(requestHeaders);
    expect(mockQueueRegistration).toHaveBeenCalledWith({
      programKey: ImpactAdvocateProgramKey.KiloPass,
      user: USER,
      locale: 'de',
      countryCode: 'DE',
    });
  });

  it('rejects a missing shell session without minting a token', async () => {
    mockRequireUser.mockResolvedValue(null);
    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).toContain('Start again from the Kilo App');
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(mockQueueRegistration).not.toHaveBeenCalled();
  });

  it('rejects a bot account without minting a token', async () => {
    mockRequireUser.mockResolvedValue({ ...USER, is_bot: true });
    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).toContain('Referral sharing unavailable');
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(mockQueueRegistration).not.toHaveBeenCalled();
  });

  it('fails closed when the widget token is unavailable', async () => {
    mockIssueToken.mockResolvedValue(null);
    const html = await renderPage();

    expect(html).toContain('Referral sharing unavailable');
    expect(db.insert).not.toHaveBeenCalled();
    expect(mockQueueRegistration).not.toHaveBeenCalled();
  });

  it('fails closed when token issuance rejects', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mockIssueToken.mockRejectedValue(new Error('secrets unavailable') as never);
      const html = await renderPage();

      expect(html).toContain('data-outcome="failure"');
      expect(html).toContain('Referral sharing unavailable');
      expect(consoleError).toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(mockQueueRegistration).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('fails closed when self-registration cannot be queued', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mockQueueRegistration.mockRejectedValue(new Error('queue unavailable') as never);
      const html = await renderPage();

      expect(html).toContain('Referral sharing unavailable');
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
