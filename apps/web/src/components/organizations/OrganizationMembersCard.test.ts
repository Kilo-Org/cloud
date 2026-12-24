import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ChildOrganizationMembership,
  OrganizationMember,
  OrganizationMemberResponse,
  OrganizationRole,
  OrganizationWithMembersResponse,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { OrganizationContextProvider } from './OrganizationContext';
import type { OrganizationAdminMembers as OrganizationAdminMembersComponent } from './OrganizationMembersCard';

const mockUpdateSettings = jest.fn();
const mockUpdateMemberLimits = jest.fn();

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({ data: mockOrganizationData, isLoading: false }),
  useSetChildMemberships: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteOrganizationInvitation: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useRemoveMember: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUpdateMemberSpendLimits: () => ({ mutate: mockUpdateMemberLimits, isPending: false }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: ({ mutate }: { mutate?: typeof mockUpdateSettings }) => ({
    mutate,
    mutateAsync: jest.fn(),
    isPending: false,
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: { list: { queryOptions: () => ({}) } },
      settings: {
        updateMemberSpendLimits: { mutationOptions: () => ({ mutate: mockUpdateSettings }) },
      },
      members: { resendInvite: { mutationOptions: () => ({}) } },
    },
  }),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ id: 'viewer', email: 'viewer@example.com' }),
}));

jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));

jest.mock('../../app/admin/components/OrganizationAdmin/AddMemberDialog', () => ({
  AddMemberDialog: () => null,
}));
jest.mock('./members/InviteMemberDialog', () => ({ InviteMemberDialog: () => null }));
jest.mock('./members/MemberRoleDropdown', () => ({ MemberRoleDropdown: () => null }));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => children,
  DialogContent: ({ children }: { children: React.ReactNode }) =>
    createElement('div', { role: 'dialog' }, children),
  DialogDescription: 'p',
  DialogFooter: 'div',
  DialogHeader: 'header',
  DialogTitle: 'h2',
}));
jest.mock('@/components/ui/input', () => ({
  // Linkedom does not support React's synthetic change event for text inputs.
  Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
    createElement('input', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/popover', () => {
  const react = jest.requireActual<typeof React>('react');
  const context = react.createContext<{
    open: boolean;
    setOpen: (open: boolean) => void;
  } | null>(null);

  function Popover({ children }: { children: React.ReactNode }) {
    const [open, setOpen] = react.useState(false);
    return react.createElement(context.Provider, { value: { open, setOpen } }, children);
  }

  function PopoverTrigger({
    children,
  }: {
    children: React.ReactElement<{ onClick?: () => void }>;
  }) {
    const state = react.useContext(context);
    if (!state) throw new Error('Popover context missing');
    return react.cloneElement(children, { onClick: () => state.setOpen(!state.open) });
  }

  function PopoverContent({ children }: { children: React.ReactNode }) {
    const state = react.useContext(context);
    return state?.open ? react.createElement('div', null, children) : null;
  }

  return { Popover, PopoverTrigger, PopoverContent };
});

const mockMemberships = [
  { id: 'owner-team', name: 'Owner team', role: 'owner' },
  { id: 'admin-team', name: 'Admin team', role: 'admin' },
  { id: 'billing-team', name: 'Billing team', role: 'billing_manager' },
  { id: 'member-team', name: 'Member team', role: 'member' },
] satisfies ChildOrganizationMembership[];

const mockMember = {
  id: 'member',
  name: 'Parent member',
  email: 'member@example.com',
  role: 'member',
  status: 'active',
  inviteDate: null,
  dailyUsageLimitUsd: null,
  currentDailyUsageUsd: null,
  childOrganizationMemberships: mockMemberships,
} satisfies OrganizationMemberResponse;

const mockOrganization = {
  id: 'parent',
  name: 'Parent team',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  microdollars_used: 0,
  total_microdollars_acquired: 0,
  next_credit_expiration_at: null,
  stripe_customer_id: null,
  auto_top_up_enabled: false,
  settings: {},
  seat_count: 0,
  require_seats: false,
  created_by_kilo_user_id: null,
  deleted_at: null,
  sso_domains: [],
  parent_organization_id: null,
  plan: 'teams',
  free_trial_end_at: null,
  company_domain: null,
  callerRole: 'owner',
  members: [mockMember],
  childOrganizations: [
    ...mockMemberships.map(({ id, name }) => ({ id, name })),
    { id: 'unassigned-team', name: 'Unassigned team' },
  ],
  effectiveSsoPolicy: { required: false, source: null, domains: [], configurationError: false },
} satisfies OrganizationWithMembersResponse;

let mockOrganizationData: OrganizationWithMembersResponse = mockOrganization;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const { parseHTML } = createRequire(__filename)('linkedom') as LinkedomModule;
const previousReact = Reflect.get(globalThis, 'React');
let OrganizationAdminMembers: typeof OrganizationAdminMembersComponent;
let root: Root | undefined;
let cleanup: (() => void) | undefined;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ OrganizationAdminMembers } = await import('./OrganizationMembersCard'));
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  cleanup?.();
  cleanup = undefined;
  mockOrganizationData = mockOrganization;
  jest.clearAllMocks();
});
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

function card(viewerRole: OrganizationRole) {
  return createElement(
    OrganizationContextProvider,
    { value: { userRole: viewerRole } },
    createElement(OrganizationAdminMembers, { organizationId: mockOrganization.id })
  );
}

function installDom() {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const values = {
    window,
    self: window,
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
  };
  const previous = Object.keys(values).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mountCard(role: OrganizationRole) {
  const dom = installDom();
  cleanup = dom.cleanup;
  root = createRoot(dom.container);
  act(() => root?.render(card(role)));
  return dom.container;
}

describe('member spending limits', () => {
  it.each(['teams', 'enterprise'] as const)(
    'shows the %s editor only when opted in and authorized',
    plan => {
      mockOrganizationData = { ...mockOrganization, plan, require_seats: true };
      const edit = 'Set limits for Parent member';
      const disabled = renderToStaticMarkup(card('admin'));
      expect(disabled).toContain('Member spending limits');
      expect(disabled).not.toContain('Include estimated BYOK costs');
      expect(disabled).not.toContain(edit);

      mockOrganizationData = { ...mockOrganizationData, settings: { enable_usage_limits: true } };
      expect(renderToStaticMarkup(card('owner'))).toContain(edit);
      expect(renderToStaticMarkup(card('admin'))).toContain(edit);
      for (const role of ['member', 'billing_manager'] as const) {
        const html = renderToStaticMarkup(card(role));
        expect(html).not.toContain('Member spending limits');
        expect(html).not.toContain(edit);
      }
    }
  );

  it('allows non-seat daily limits without offering monthly limits or pausing', () => {
    const container = mountCard('admin');
    expect(container.querySelector('[aria-label="Member spending limits"]')).toBeNull();
    const form = openLimitsForm(container);
    expect(Array.from(form.querySelectorAll('label'), label => label.textContent)).toEqual([
      'Daily limit (USD)',
    ]);
  });

  it('shows saved limits while paused but hides the editor and BYOK switch', () => {
    mockOrganizationData = {
      ...mockOrganization,
      require_seats: true,
      settings: { enable_usage_limits: false, include_byok_in_usage_limits: true },
      members: [{ ...mockMember, dailyUsageLimitUsd: 0, monthlyUsageLimitUsd: 100 }],
    };
    const html = renderToStaticMarkup(card('admin'));
    expect(html).toContain('Limits paused');
    expect(html).toContain('Daily limit: $0.00');
    expect(html).toContain('Monthly limit: $100.00');
    expect(html).not.toContain('Edit limits for Parent member');
    expect(html).not.toContain('Include estimated BYOK costs');
  });

  it('defaults estimated BYOK costs off and only changes that setting when requested', () => {
    mockOrganizationData = {
      ...mockOrganization,
      require_seats: true,
      settings: { enable_usage_limits: true },
    };
    const container = mountCard('admin');
    const byok = container.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Include estimated BYOK costs"]'
    );
    const limits = container.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Member spending limits"]'
    );
    if (!byok || !limits) throw new Error('Spending limit settings missing');

    expect(byok.getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('guardrails, not hard caps');
    expect(container.textContent).toContain('Only models with a cost-tracking checkmark');
    expect(container.querySelector('a[href$="/byok"]')?.textContent).toBe('BYOK model list');
    act(() => byok.click());
    act(() => limits.click());
    expect(mockUpdateSettings.mock.calls).toEqual([
      [{ organizationId: mockOrganization.id, enabled: true, includeByok: true }],
      [{ organizationId: mockOrganization.id, enabled: false }],
    ]);
  });

  it.each([
    {
      savedDaily: 50,
      savedMonthly: null,
      daily: '0',
      monthly: '100000',
      expected: { dailyUsageLimitUsd: 0, monthlyUsageLimitUsd: 100_000 },
    },
    {
      savedDaily: 50,
      savedMonthly: 250,
      daily: '',
      monthly: '250',
      expected: { dailyUsageLimitUsd: null },
    },
    {
      savedDaily: 19.999,
      savedMonthly: undefined,
      daily: '19.999',
      monthly: '12.34',
      expected: { monthlyUsageLimitUsd: 12.34 },
    },
  ])(
    'edits both periods independently ($savedDaily daily, $savedMonthly monthly)',
    ({ savedDaily, savedMonthly, daily, monthly, expected }) => {
      const { inputs, save, form } = openLimitsEditor({
        ...mockMember,
        dailyUsageLimitUsd: savedDaily,
        monthlyUsageLimitUsd: savedMonthly,
      });
      expect(save.disabled).toBe(true);
      setInputValue(inputs.daily, daily);
      setInputValue(inputs.monthly, monthly);
      expect(save.disabled).toBe(false);
      act(() => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });

      expect(mockUpdateMemberLimits).toHaveBeenCalledWith(
        { organizationId: mockOrganization.id, memberId: mockMember.id, ...expected },
        expect.any(Object)
      );
    }
  );

  it('rejects sub-cent values and amounts over either maximum', () => {
    const { inputs, save } = openLimitsEditor(mockMember);
    setInputValue(inputs.daily, '2000.01');
    setInputValue(inputs.monthly, '12.345');
    expect(inputs.daily.getAttribute('aria-invalid')).toBe('true');
    expect(inputs.monthly.getAttribute('aria-invalid')).toBe('true');
    expect(save.disabled).toBe(true);

    setInputValue(inputs.daily, '2000');
    setInputValue(inputs.monthly, '100000.01');
    expect(inputs.daily.getAttribute('aria-invalid')).toBe('false');
    expect(inputs.monthly.getAttribute('aria-invalid')).toBe('true');
    expect(save.disabled).toBe(true);
  });
});

function openLimitsEditor(member: Extract<OrganizationMember, { status: 'active' }>) {
  mockOrganizationData = {
    ...mockOrganization,
    require_seats: true,
    settings: { enable_usage_limits: true },
    members: [member],
  };
  const form = openLimitsForm(mountCard('admin'));
  const [daily, monthly] = form.querySelectorAll('input');
  const save = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!daily || !monthly || !save) throw new Error('Member spending limits editor missing');
  expect(Array.from(form.querySelectorAll('label'), label => label.textContent)).toEqual([
    'Daily limit (USD)',
    'Monthly limit (USD)',
  ]);
  return { inputs: { daily, monthly }, save, form };
}

function openLimitsForm(container: HTMLElement) {
  const edit = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Edit limits for Parent member"], button[aria-label="Set limits for Parent member"]'
  );
  if (!edit) throw new Error('Member spending limits button missing');
  act(() => edit.click());

  const form = container.querySelector('[role="dialog"] form');
  if (!form) throw new Error('Member spending limits form missing');
  return form;
}

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('OrganizationMembersCard child team roles', () => {
  it.each([
    { viewerRole: 'owner', tag: 'A' },
    { viewerRole: 'member', tag: 'SPAN' },
  ] as const)('shows correct child role badges for a $viewerRole viewer', ({ viewerRole, tag }) => {
    const html = renderToStaticMarkup(card(viewerRole));
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const badges = Array.from(document.querySelectorAll('[data-slot="badge"]'));

    expect(badges.map(badge => badge.textContent)).toEqual([
      'Owner team · Owner',
      'Admin team · Admin',
      'Billing team · Billing',
      'Member team',
    ]);
    expect(badges.map(badge => badge.tagName)).toEqual([tag, tag, tag, tag]);
    if (viewerRole === 'owner') {
      expect(badges.map(badge => badge.getAttribute('href'))).toEqual(
        mockMemberships.map(child => `/organizations/${child.id}`)
      );
    }
  });

  it('shows the correct locked role details while leaving member assignments editable', () => {
    const container = mountCard('owner');

    const editButton = container.querySelector<HTMLButtonElement>('button[title="Edit member"]');
    if (!editButton) throw new Error('Edit member button missing');
    act(() => {
      editButton.dispatchEvent(new Event('click', { bubbles: true }));
    });

    const childTeamsButton = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'Child teams'
    );
    if (!childTeamsButton) throw new Error('Child teams button missing');
    act(() => {
      childTeamsButton.dispatchEvent(new Event('click', { bubbles: true }));
    });

    const rows = Array.from(container.querySelectorAll('label'));
    const expectedRows = [
      { name: 'Owner team', detail: 'Owner in child team', checked: true, disabled: true },
      { name: 'Admin team', detail: 'Admin in child team', checked: true, disabled: true },
      {
        name: 'Billing team',
        detail: 'Billing manager in child team',
        checked: true,
        disabled: true,
      },
      { name: 'Member team', detail: '', checked: true, disabled: false },
      { name: 'Unassigned team', detail: '', checked: false, disabled: false },
    ];

    expect(rows).toHaveLength(expectedRows.length);
    for (const expected of expectedRows) {
      const row = rows.find(label => label.textContent?.startsWith(expected.name));
      if (!row) throw new Error(`Child team row missing: ${expected.name}`);
      const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!checkbox) throw new Error(`Child team checkbox missing: ${expected.name}`);
      expect(row.textContent).toBe(`${expected.name}${expected.detail}`);
      expect(checkbox.checked).toBe(expected.checked);
      expect(checkbox.disabled).toBe(expected.disabled);
    }
  });
});
