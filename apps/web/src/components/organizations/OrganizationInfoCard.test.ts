import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import type { OrganizationWithMembersResponse } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationContextProvider as OrganizationContextProviderComponent } from './OrganizationContext';
import type { OrganizationInfoCard as OrganizationInfoCardComponent } from './OrganizationInfoCard';
import type { useExpiringCredits as UseExpiringCreditsHook } from './useExpiringCredits';

const mockUseOrganizationWithMembers = jest.fn();
const mockGetExpiringCreditsQueryOptions = jest.fn(
  (input: unknown, options?: { enabled?: boolean }) => ({ input, ...options })
);
const mockUseQuery = jest.fn();
const mockUpdateOrganizationName = jest.fn();
const mockUpdateCompanyDomain = jest.fn();

let mockIsKiloAdmin = false;
let mockRole: OrganizationsModule.OrganizationRole = 'member';

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({ children, href }: { children?: React.ReactNode; href: string }) =>
      ReactActual.createElement('a', { href }, children),
  };
});

jest.mock('@/app/api/organizations/hooks', () => {
  const hook = () => ({ mutateAsync: jest.fn(), isPending: false });
  return {
    useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
    useUpdateOrganizationName: () => ({
      mutateAsync: mockUpdateOrganizationName,
      isPending: false,
    }),
    useUpdateCompanyDomain: () => ({
      mutateAsync: mockUpdateCompanyDomain,
      isPending: false,
    }),
    useUpdateSuppressTrialMessaging: hook,
    useUpdateKiloEncrypt: hook,
    useUpdateGitHubEgressEnabled: hook,
    useUpdateAllowNonSsoSignInMethods: hook,
  };
});

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useAdminOrganizationHierarchy: () => ({ data: null }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      getExpiringCredits: {
        queryOptions: (input: unknown, options?: { enabled?: boolean }) =>
          mockGetExpiringCreditsQueryOptions(input, options),
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));

jest.mock('./AnimatedDollars', () => ({
  AnimatedDollars: ({ dollars }: { dollars: number }) => {
    const ReactActual = jest.requireActual('react') as typeof React;
    return ReactActual.createElement('span', null, dollars.toFixed(2));
  },
}));

jest.mock('./SpendingAlertsModal', () => ({ SpendingAlertsModal: () => null }));
jest.mock('./OrganizationSalesDemoResetButton', () => ({
  OrganizationSalesDemoResetButton: () => null,
}));
jest.mock('@/components/payment/BuyOrganizationCreditsDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/SeatsRequirementDialog', () => ({
  SeatsRequirementDialog: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/PlanDialog', () => ({
  PlanDialog: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/TrialEndDateDialog', () => ({
  TrialEndDateDialog: () => null,
}));
jest.mock('@/app/admin/components/OrganizationAdmin/OssSponsorshipDialog', () => ({
  OssSponsorshipDialog: () => null,
}));
jest.mock('@/app/admin/support-access/AdminViewOrganizationButton', () => ({
  AdminViewOrganizationButton: () => null,
}));

const mockOrganization = {
  id: 'org_123',
  name: 'Acme Org',
  company_domain: 'acme.com',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  total_microdollars_acquired: 10_000_000,
  microdollars_used: 2_000_000,
  deleted_at: null,
  auto_top_up_enabled: false,
  settings: {},
} as unknown as OrganizationWithMembersResponse;

const mockExpiringCredits = {
  data: {
    expiringCreditGroups: [{ expiry_date: '2027-01-01T00:00:00.000Z', balance_mUsd: 5_000_000 }],
  },
};

const previousReact = Reflect.get(globalThis, 'React');
let OrganizationInfoCard: typeof OrganizationInfoCardComponent;
let OrganizationContextProvider: typeof OrganizationContextProviderComponent;
let useExpiringCredits: typeof UseExpiringCreditsHook;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationContextProvider } = await import('./OrganizationContext'));
  ({ OrganizationInfoCard } = await import('./OrganizationInfoCard'));
  ({ useExpiringCredits } = await import('./useExpiringCredits'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockIsKiloAdmin = false;
  mockRole = 'member';
  mockUseOrganizationWithMembers.mockReturnValue({ data: mockOrganization });
  mockUseQuery.mockReturnValue(mockExpiringCredits);
});

function renderInfoCard() {
  return renderToStaticMarkup(
    createElement(
      OrganizationContextProvider,
      { value: { userRole: mockRole, isKiloAdmin: mockIsKiloAdmin } },
      createElement(OrganizationInfoCard, { organizationId: mockOrganization.id })
    )
  );
}

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

type MountedDom = { root?: Root; cleanup: () => void };

let mountedDom: MountedDom | undefined;

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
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
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mountInfoCard() {
  const dom = installDom();
  const entry: MountedDom = { cleanup: dom.cleanup };
  mountedDom = entry;
  const renderCard = () => {
    entry.root?.render(
      createElement(
        OrganizationContextProvider,
        { value: { userRole: mockRole, isKiloAdmin: mockIsKiloAdmin } },
        createElement(OrganizationInfoCard, { organizationId: mockOrganization.id })
      )
    );
  };
  act(() => {
    entry.root = createRoot(dom.container);
    renderCard();
  });
  return {
    container: dom.container,
    rerender: () => act(() => renderCard()),
  };
}

function clickButton(button: Element) {
  act(() => {
    button.dispatchEvent(new Event('click', { bubbles: true }));
  });
}

afterEach(() => {
  if (mountedDom?.root) act(() => mountedDom?.root?.unmount());
  mountedDom?.cleanup();
  mountedDom = undefined;
});

describe('useExpiringCredits', () => {
  function CreditsProbe() {
    const groups = useExpiringCredits('org_123');
    return createElement('div', null, `groups:${groups.length}`);
  }

  it('defaults to enabled so existing callers keep fetching expiring credits', () => {
    const html = renderToStaticMarkup(createElement(CreditsProbe));

    expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      { enabled: true }
    );
    expect(html).toContain('groups:1');
  });
});

describe('OrganizationInfoCard billing capability gating', () => {
  it('disables the expiring-credits query for members who cannot manage billing', () => {
    mockRole = 'member';

    const html = renderInfoCard();

    expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      { enabled: false }
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      expect.objectContaining({ input: { organizationId: 'org_123' }, enabled: false })
    );
    expect(html).not.toContain('Balance');
  });

  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'keeps fetching and rendering expiring credits for an effective %s role',
    role => {
      mockRole = role;

      const html = renderInfoCard();

      expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
        { organizationId: 'org_123' },
        { enabled: true }
      );
      expect(html).toContain('Balance');
      expect(html).toContain('expiring at');
    }
  );

  it('keeps fetching and rendering expiring credits for Kilo admins in member orgs', () => {
    mockIsKiloAdmin = true;
    mockRole = 'member';

    const html = renderInfoCard();

    expect(mockGetExpiringCreditsQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org_123' },
      { enabled: true }
    );
    expect(html).toContain('Balance');
    expect(html).toContain('expiring at');
  });
});

describe('OrganizationInfoCard edit draft seeding', () => {
  const refreshedOrganization = {
    ...mockOrganization,
    name: 'Refreshed Org',
    company_domain: 'refreshed.example',
  } as unknown as OrganizationWithMembersResponse;

  it('seeds edit inputs from refreshed organization data and keeps saves as no-ops', () => {
    mockRole = 'owner';
    const { container, rerender } = mountInfoCard();

    mockUseOrganizationWithMembers.mockReturnValue({ data: refreshedOrganization });
    rerender();

    const nameEditButton = container.querySelector(
      'button[title="Edit organization name"]'
    ) as HTMLButtonElement | null;
    expect(nameEditButton).not.toBeNull();
    clickButton(nameEditButton!);

    const nameInput = container.querySelector('input') as HTMLInputElement;
    expect(nameInput.value).toBe('Refreshed Org');

    const nameContainer = nameInput.parentElement!;
    const nameSaveButton = nameContainer.querySelectorAll('button')[0];
    clickButton(nameSaveButton);

    expect(mockUpdateOrganizationName).not.toHaveBeenCalled();

    const domainEditButton = container.querySelector(
      'button[title="Edit company domain"]'
    ) as HTMLButtonElement | null;
    expect(domainEditButton).not.toBeNull();
    clickButton(domainEditButton!);

    const domainInput = container.querySelector('input') as HTMLInputElement;
    expect(domainInput.value).toBe('refreshed.example');

    const domainContainer = domainInput.parentElement!;
    const domainSaveButton = domainContainer.querySelectorAll('button')[0];
    clickButton(domainSaveButton);

    expect(mockUpdateCompanyDomain).not.toHaveBeenCalled();
  });
});

describe('OrganizationInfoCard inline edit accessibility', () => {
  it('associates the inline edit inputs with their visible labels', () => {
    mockRole = 'owner';
    const { container } = mountInfoCard();

    const findLabel = (text: string) =>
      Array.from(container.querySelectorAll('label')).find(
        label => label.textContent?.trim() === text
      );
    const nameLabel = findLabel('Name');
    const domainLabel = findLabel('Company Domain');
    expect(nameLabel).toBeDefined();
    expect(domainLabel).toBeDefined();

    clickButton(container.querySelector('button[title="Edit organization name"]')!);
    const nameInput = container.querySelector('input') as HTMLInputElement;
    expect(nameInput.id).toBeTruthy();
    expect(nameLabel?.getAttribute('for')).toBe(nameInput.id);
    expect(container.querySelector('button[aria-label="Save organization name"]')).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Cancel organization name edit"]')
    ).not.toBeNull();

    clickButton(container.querySelector('button[title="Edit company domain"]')!);
    const domainInput = Array.from(container.querySelectorAll('input')).find(
      input => input.id !== nameInput.id
    ) as HTMLInputElement | undefined;
    expect(domainInput).toBeDefined();
    expect(domainInput?.id).toBeTruthy();
    expect(domainInput?.id).not.toBe(nameInput.id);
    expect(domainLabel?.getAttribute('for')).toBe(domainInput?.id);
    expect(container.querySelector('button[aria-label="Save company domain"]')).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Cancel company domain edit"]')
    ).not.toBeNull();
  });
});
