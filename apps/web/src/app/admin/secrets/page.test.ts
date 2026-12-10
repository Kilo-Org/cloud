import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import type AdminSecretsPageComponent from './page';

type MockRequest = {
  id: string;
  operation: string;
  folder: string;
  key: string;
  status: string;
  approvals: number;
  slotExpiresAt: string | null;
  reasonCode: string;
  ticketRef: string;
  requesterSub: string;
  approver1Sub: string | null;
  approver2Sub: string | null;
  infisicalVersion: number | null;
  failureCode: string | null;
};

const mockPermissions = { resolved: true, isSuperadmin: false };
const mockRefetch = jest.fn<() => Promise<unknown>>();
const mockValidateCalls: Array<{ enabled: boolean | undefined; input: unknown }> = [];
let mockValidateKind: 'success' | 'refusal' | 'retryable' | 'loading' = 'success';
let mockRequests: MockRequest[] = [];
let mockActors: Record<string, { name: string; email: string }> = {};
let mockDevSecrets: Array<{
  folder: string;
  key: string;
  version: number;
  updatedAt: string | null;
}> = [];
let mockProdSecrets: Array<{
  folder: string;
  key: string;
  version: number;
  updatedAt: string | null;
}> = [];

function procedure(kind: string) {
  return {
    queryOptions: (input?: unknown) => ({ __mockKind: kind, input }),
    mutationOptions: (options?: object) => ({ __mockKind: kind, ...(options ?? {}) }),
    queryKey: () => [kind],
  };
}

const mockSecretsProcedure = {
  prodList: procedure('prodList'),
  devList: procedure('devList'),
  listRequests: procedure('listRequests'),
  validate: procedure('validate'),
  submitRequest: procedure('submitRequest'),
  approvalChallenge: procedure('approvalChallenge'),
  approve: procedure('approve'),
  reject: procedure('reject'),
  openSlot: procedure('openSlot'),
  executeWrite: procedure('executeWrite'),
  executeDelete: procedure('executeDelete'),
  devWrite: procedure('devWrite'),
  devDelete: procedure('devDelete'),
  devRead: procedure('devRead'),
  devExport: procedure('devExport'),
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __mockKind?: string; enabled?: boolean; input?: unknown }) => {
    const kind = options.__mockKind;
    if (kind === 'validate') {
      mockValidateCalls.push({ enabled: options.enabled, input: options.input });
      const base = {
        refetch: mockRefetch,
        isLoading: false,
        isFetching: false,
        isError: false,
        isSuccess: false,
        error: null,
        data: undefined,
      };
      if (options.enabled !== true) return base;
      if (mockValidateKind === 'loading') return { ...base, isLoading: true, isFetching: true };
      if (mockValidateKind === 'success') return { ...base, isSuccess: true, data: { ok: true } };
      if (mockValidateKind === 'refusal') {
        return { ...base, isError: true, error: new Error('undeclared_in_production_policy') };
      }
      return { ...base, isError: true, error: new Error('network unavailable') };
    }
    if (kind === 'prodList') {
      return { data: { secrets: mockProdSecrets }, isLoading: false, isError: false, error: null };
    }
    if (kind === 'devList') {
      return { data: { secrets: mockDevSecrets }, isLoading: false, isError: false, error: null };
    }
    if (kind === 'listRequests') {
      return {
        data: {
          requests: mockRequests,
          actors: mockActors,
          activeHasMore: false,
          activeCursor: null,
        },
        isLoading: false,
        isError: false,
        error: null,
      };
    }
    return { data: undefined, isLoading: false, isError: false, error: null };
  },
  useQueryClient: () => ({
    invalidateQueries: jest.fn(),
    fetchQuery: jest.fn(async () => ({
      requests: [],
      actors: {},
      activeHasMore: false,
      activeCursor: null,
    })),
  }),
  useMutation: () => ({ isPending: false, mutate: jest.fn() }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: { secrets: mockSecretsProcedure, getPermissions: procedure('getPermissions') },
  }),
}));

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({
    isPermissionResolved: mockPermissions.resolved,
    isSuperadmin: mockPermissions.isSuperadmin,
  }),
}));

jest.mock('@/app/admin/components/AdminPage', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children }: { children?: ReactNode }) => react.createElement('div', null, children),
  };
});
// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    createElement('input', { ...props, onInput: onChange }),
}));
// Linkedom does not emulate the browser change-event plugin for checkboxes either.
jest.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    id,
  }: {
    checked?: boolean | 'indeterminate';
    onCheckedChange?: (checked: boolean) => void;
    id?: string;
  }) =>
    createElement('input', {
      id,
      type: 'checkbox',
      checked: checked === true,
      onClick: (event: { target: { checked: boolean } }) => onCheckedChange?.(event.target.checked),
    }),
}));

jest.mock('@/components/admin/step-up/StepUpSignInAgainButton', () => ({
  StepUpSignInAgainButton: () => null,
  reauthRequiredFromSearch: () => false,
  scrubbedReauthUrl: (pathname: string) => pathname,
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), message: jest.fn() },
}));

function pendingRequest(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    operation: 'create',
    folder: '/workloads/web',
    key: 'PENDING_KEY',
    status: 'pending_approvals',
    approvals: 0,
    slotExpiresAt: null,
    reasonCode: 'new_integration',
    ticketRef: 'PR#1',
    requesterSub: 'sub-requester',
    approver1Sub: null,
    approver2Sub: null,
    infisicalVersion: null,
    failureCode: null,
    ...overrides,
  };
}

describe('AdminSecretsPage production creation guidance', () => {
  let container: HTMLElement;
  let root: Root | undefined;
  let cleanup: () => void;
  let Page: typeof AdminSecretsPageComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockPermissions.resolved = true;
    mockPermissions.isSuperadmin = false;
    mockValidateKind = 'success';
    mockValidateCalls.length = 0;
    mockRequests = [];
    mockActors = {};
    mockDevSecrets = [];
    mockProdSecrets = [];
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    if (!window.location) {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { hash: '', search: '', pathname: '/' },
      });
    }
    document.oninput = null;
    Object.defineProperty(window.HTMLInputElement.prototype, 'checked', {
      configurable: true,
      get(this: HTMLInputElement) {
        return Reflect.get(this, '__checked') === true;
      },
      set(this: HTMLInputElement, value: boolean) {
        Reflect.set(this, '__checked', value);
      },
    });
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
      requestAnimationFrame: (callback: FrameRequestCallback) =>
        setTimeout(() => callback(Date.now()), 0) as unknown as number,
      cancelAnimationFrame: () => undefined,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    // Dynamic imports: the linkedom DOM globals above must exist before react-dom/client loads.
    const { createRoot } = await import('react-dom/client');
    Page = (await import('./page')).default;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    jest.useRealTimers();
    root = undefined;
    cleanup?.();
  });

  function renderPage() {
    if (!root) throw new Error('Root missing');
    act(() => root?.render(createElement(Page)));
  }

  function buttonByText(text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === text
    );
    if (!button) throw new Error(`Button missing: ${text}`);
    return button as HTMLButtonElement;
  }

  function goProduction() {
    act(() => buttonByText('PRODUCTION').click());
  }

  function inputByLabel(label: string): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    if (!input) throw new Error(`Input missing: ${label}`);
    return input;
  }

  function typeInto(input: HTMLInputElement, value: string) {
    input.value = value;
    act(() => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function selectOperation(value: string) {
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Operation"]');
    if (!select) throw new Error('Operation select missing');
    for (const option of select.options) {
      if (option.value !== value) option.selected = false;
    }
    for (const option of select.options) {
      if (option.value === value) option.selected = true;
    }
    act(() => {
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  function checkAttestation(index: number) {
    const box = container.querySelector<HTMLInputElement>(`#secret-attestation-${index}`);
    if (!box) throw new Error(`Attestation checkbox missing: ${index}`);
    act(() => {
      box.checked = true;
      box.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  function flushDebounce() {
    act(() => {
      jest.advanceTimersByTime(300);
    });
  }

  function sectionByHeading(heading: string): HTMLElement {
    const title = Array.from(container.querySelectorAll('h3')).find(
      candidate => candidate.textContent === heading
    );
    if (!title) throw new Error(`Heading missing: ${heading}`);
    const section = title.closest('section');
    if (!section) throw new Error(`Section missing for: ${heading}`);
    return section as HTMLElement;
  }

  function submitButton(): HTMLButtonElement {
    return buttonByText('Submit for super-admin approval');
  }

  function fillCreateTarget(key: string) {
    typeInto(inputByLabel('Key'), key);
    typeInto(inputByLabel('Ticket or PR reference'), 'PR#1234');
  }

  it('renders Production inventory after Request a production change', () => {
    renderPage();
    goProduction();

    const headings = Array.from(container.querySelectorAll('h3'), heading => heading.textContent);
    const requestIndex = headings.indexOf('Request a production change');
    const inventoryIndex = headings.indexOf('Production inventory (metadata only — no reveal)');
    expect(requestIndex).toBeGreaterThanOrEqual(0);
    expect(inventoryIndex).toBeGreaterThan(requestIndex);

    const requestHeading = Array.from(container.querySelectorAll('h3')).find(
      heading => heading.textContent === 'Request a production change'
    );
    const inventoryHeading = Array.from(container.querySelectorAll('h3')).find(
      heading => heading.textContent === 'Production inventory (metadata only — no reveal)'
    );
    const requestSection = requestHeading?.closest('section');
    const inventorySection = inventoryHeading?.closest('section');
    if (!requestSection || !inventorySection) throw new Error('Section elements missing');
    // DOCUMENT_POSITION_FOLLOWING (4): the inventory section follows the request section.
    expect(requestSection.compareDocumentPosition(inventorySection) & 4).toBe(4);
  });

  it('gates non-super-admin production create on all three attestations and resets on operation change', () => {
    renderPage();
    goProduction();
    fillCreateTarget('NEW_SECRET_KEY');

    expect(container.textContent).toContain('Secret values only.');
    expect(container.textContent).toContain('Tokenless access first.');
    expect(container.textContent).toContain('Infisical integrations.');
    expect(submitButton().disabled).toBe(true);

    checkAttestation(0);
    checkAttestation(1);
    expect(submitButton().disabled).toBe(true);
    checkAttestation(2);
    expect(submitButton().disabled).toBe(false);

    selectOperation('update');
    expect(container.querySelector('#secret-attestation-0')).toBeNull();
    expect(submitButton().disabled).toBe(false);

    selectOperation('create');
    expect(submitButton().disabled).toBe(true);
    for (const index of [0, 1, 2]) {
      const box = container.querySelector<HTMLInputElement>(`#secret-attestation-${index}`);
      expect(box?.checked).toBe(false);
    }
  });

  it('lets a super-admin create directly without the attestation gate', () => {
    mockPermissions.isSuperadmin = true;
    renderPage();
    goProduction();
    fillCreateTarget('NEW_SECRET_KEY');

    expect(container.querySelector('#secret-attestation-0')).toBeNull();
    expect(container.textContent).not.toContain('Confirm all three before submitting');
    expect(submitButton().disabled).toBe(false);
  });

  it('shows the public-browser error and disables submit for NEXT_PUBLIC keys', async () => {
    renderPage();
    goProduction();
    fillCreateTarget('NEXT_PUBLIC_FOO');
    checkAttestation(0);
    checkAttestation(1);
    checkAttestation(2);

    expect(container.textContent).toContain('NEXT_PUBLIC_* values are public, never secrets');
    expect(submitButton().disabled).toBe(true);

    await flushDebounce();
    const validateCalls = mockValidateCalls.filter(call => call.enabled !== undefined);
    expect(validateCalls.length).toBeGreaterThan(0);
    expect(validateCalls[validateCalls.length - 1]?.enabled).toBe(false);
  });

  it('renders plain-English guidance for an undeclared production key', async () => {
    mockValidateKind = 'refusal';
    renderPage();
    goProduction();
    fillCreateTarget('UNDECLARED_KEY');
    await flushDebounce();

    expect(container.textContent).toContain('not declared in the production STS policy');
    expect(container.textContent).toContain('services/sts/policy/<workload>.yaml');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Retry policy check'
      )
    ).toBe(false);
  });

  it('offers a Retry button for a retryable policy check failure', async () => {
    mockRefetch.mockResolvedValue(undefined);
    mockValidateKind = 'retryable';
    renderPage();
    goProduction();
    fillCreateTarget('SOME_KEY');
    await flushDebounce();

    expect(container.textContent).toContain('Policy check failed');
    const retry = buttonByText('Retry policy check');
    act(() => retry.click());
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('shows the passed policy check for a declared key', async () => {
    renderPage();
    goProduction();
    fillCreateTarget('DECLARED_KEY');
    await flushDebounce();

    expect(container.textContent).toContain('Policy check passed — key is declared for production');
  });

  it('shows resolved requester and approver names in pending approvals and audit history', () => {
    mockActors = {
      'sub-requester': { name: 'Rita Requester', email: 'rita@example.com' },
      'sub-approver': { name: 'Adam Approver', email: 'adam@example.com' },
    };
    mockRequests = [
      pendingRequest({
        id: '11111111-1111-4111-8111-111111111111',
        key: 'PENDING_KEY',
        approver1Sub: 'sub-approver',
        approver2Sub: 'sub-approver',
      }),
      pendingRequest({
        id: '22222222-2222-4222-8222-222222222222',
        key: 'DONE_KEY',
        status: 'executed',
        approvals: 1,
        requesterSub: 'sub-ghost',
        approver1Sub: 'sub-missing',
        infisicalVersion: 3,
      }),
    ];
    renderPage();
    goProduction();

    const pending = sectionByHeading('Pending approvals').textContent ?? '';
    expect(pending).toContain('Requested by Rita Requester (rita@example.com)');
    expect(pending).toContain('Approved by Adam Approver (adam@example.com)');
    expect(pending.split('Adam Approver').length - 1).toBe(1);

    const audit = sectionByHeading('Audit history').textContent ?? '';
    expect(audit).toContain('Requested by sub-ghost');
    expect(audit).toContain('Approved by sub-missing');
  });

  it('shows non-blocking dev guidance for non-super-admins on new keys and hides it for existing keys', () => {
    mockDevSecrets = [{ folder: '/workloads/web', key: 'EXISTING', version: 1, updatedAt: null }];
    renderPage();

    expect(container.textContent).toContain('Before you create a secret');
    expect(container.querySelector('#secret-attestation-0')).toBeNull();

    typeInto(inputByLabel('Key'), 'EXISTING');
    expect(container.textContent).not.toContain('Before you create a secret');
  });

  it('hides dev guidance for super-admins', () => {
    mockPermissions.isSuperadmin = true;
    renderPage();

    expect(container.textContent).not.toContain('Before you create a secret');
  });
});
