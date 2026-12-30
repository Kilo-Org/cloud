import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { SECRET_CRUD_CONFIRM_RETURN_PARAMS } from '@kilocode/sts-contracts';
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
  rejectedBySub?: string | null;
  infisicalVersion: number | null;
  failureCode: string | null;
};

const mockPermissions = { resolved: true, isSuperadmin: false, isLoading: false };
const mockRefetch = jest.fn<() => Promise<unknown>>();
const mockToastError = jest.fn();
const mockToastSuccess = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockCancelQueries = jest.fn(async () => {});
const mockResetDevRead = jest.fn();
const mockResetDevExport = jest.fn();
let mockBrowserUserId = 'admin-one';
let mockBrowserViewerAttempt: string | null = 'session-one';
let mockBrowserViewerSession = 'session-one';
const mockValidateCalls: Array<{ enabled: boolean | undefined; input: unknown }> = [];
const mockMutateCalls: Array<{ kind: string; variables: unknown }> = [];
let mockValidateKind: 'success' | 'refusal' | 'retryable' | 'loading' | 'stepup' = 'success';
let mockRequests: MockRequest[] = [];
let mockRequestsLoading = false;
let mockRequestsError: string | null = null;
let mockDevListError: string | null = null;
let mockProdListError: string | null = null;
let mockUtsStepUp: { issuer: string; sessionId: string } | null = null;
let mockReauthFromSearch = false;
const mockMutationErrors: Record<string, string> = {};
let mockDevExportResult: {
  folders: Array<{ folder: string; entries: Array<{ key: string; value: string }> }>;
} | null = null;
let mockExecuteDeleteError = 'recent_reads_in_axiom';
let mockDeferredWriteError: Error | null = null;
let mockPendingWriteOnError: ((error: Error, variables: unknown) => void) | null = null;
let mockPendingWriteOnSuccess: ((data: unknown, variables: unknown) => void) | null = null;
let mockPendingWriteVariables: unknown = null;
let mockDeferDevExport = false;
let mockPendingDevExportOnSuccess: ((data: unknown, variables: unknown) => void) | null = null;
let mockPendingDevExportVariables: unknown = null;
let mockDevReadResult: string | null = null;
let mockDeferDevRead = false;
let mockPendingDevReadOnSuccess: ((data: unknown, variables: unknown) => void) | null = null;
let mockPendingDevReadVariables: unknown = null;
let mockApprovalChallengePending = false;
let mockApprovalChallengeResult: { approvalNonce: string; confirmUrl: string } | null = null;
let mockRequestsActiveHasMore = false;
let mockRequestsActiveCursor: string | null = null;
const mockFetchNextPage = jest.fn((_options?: unknown) => Promise.resolve());
const mockRawListRequestsQuery = jest.fn(async (_input?: unknown, _options?: unknown) => ({
  requests: mockRequests,
  actors: mockActors,
  activeHasMore: mockRequestsActiveHasMore,
  activeCursor: mockRequestsActiveCursor,
  viewerSub: mockViewerSub,
}));
let mockRequestsFetching = false;
let mockLastInfiniteOptions: {
  queryKey?: readonly unknown[];
  queryFn?: (ctx: { pageParam: string | undefined; signal?: AbortSignal }) => Promise<unknown>;
  getNextPageParam?: (lastPage: {
    activeHasMore: boolean;
    activeCursor: string | null;
  }) => string | undefined;
} | null = null;
let mockDevListLoading = false;
let mockProdListLoading = false;
let mockDevListCalls = 0;
let mockActors: Record<string, { name: string; email: string }> = {};
let mockViewerSub = 'sub-requester';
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
      if (mockValidateKind === 'stepup') {
        return { ...base, isError: true, error: new Error('uts_step_up_required') };
      }
      return { ...base, isError: true, error: new Error('network unavailable') };
    }
    if (kind === 'prodList') {
      return {
        data: { secrets: mockProdSecrets },
        isLoading: mockProdListLoading,
        isSuccess: !mockProdListLoading && mockProdListError === null,
        refetch: mockRefetch,
        isError: mockProdListError !== null,
        error: mockProdListError === null ? null : new Error(mockProdListError),
      };
    }
    if (kind === 'devList') {
      mockDevListCalls += 1;
      return {
        data: { secrets: mockDevSecrets },
        isLoading: mockDevListLoading,
        isSuccess: !mockDevListLoading && mockDevListError === null,
        refetch: mockRefetch,
        isError: mockDevListError !== null,
        error: mockDevListError === null ? null : new Error(mockDevListError),
      };
    }
    if (kind === 'stepUpStatus') {
      return {
        data: { utsStepUp: mockUtsStepUp },
        isLoading: false,
        isError: false,
        error: null,
      };
    }
    return { data: undefined, isLoading: false, isError: false, error: null };
  },
  useInfiniteQuery: (options: {
    queryKey?: readonly unknown[];
    queryFn?: (ctx: { pageParam: string | undefined; signal?: AbortSignal }) => Promise<unknown>;
    getNextPageParam?: (lastPage: {
      activeHasMore: boolean;
      activeCursor: string | null;
    }) => string | undefined;
  }) => {
    mockLastInfiniteOptions = options;
    return {
      data: {
        pages: [
          {
            requests: mockRequests,
            actors: mockActors,
            activeHasMore: mockRequestsActiveHasMore,
            activeCursor: mockRequestsActiveCursor,
            viewerSub: mockViewerSub,
          },
        ],
        pageParams: [undefined],
      },
      isLoading: mockRequestsLoading,
      isFetching: mockRequestsFetching,
      isError: mockRequestsError !== null,
      error: mockRequestsError === null ? null : new Error(mockRequestsError),
      hasNextPage: mockRequestsActiveHasMore,
      isFetchingNextPage: false,
      fetchNextPage: mockFetchNextPage,
      refetch: mockRefetch,
    };
  },
  useQueryClient: () => ({
    cancelQueries: mockCancelQueries,
    invalidateQueries: mockInvalidateQueries,
  }),
  useMutation: (options: { __mockKind?: string; onSuccess?: unknown; onError?: unknown }) => ({
    reset: options.__mockKind === 'devRead' ? mockResetDevRead : mockResetDevExport,
    isPending:
      (options.__mockKind === 'devRead' && mockDeferDevRead) ||
      (options.__mockKind === 'approvalChallenge' && mockApprovalChallengePending),
    mutate: (
      variables: unknown,
      callbacks?: {
        onSuccess?: (data: unknown, variables: unknown) => void;
        onError?: (error: Error, variables: unknown) => void;
      }
    ) => {
      mockMutateCalls.push({ kind: options.__mockKind ?? 'unknown', variables });
      const invokeSuccess = (data: unknown) => {
        (options.onSuccess as ((data: unknown, variables: unknown) => void) | undefined)?.(
          data,
          variables
        );
        callbacks?.onSuccess?.(data, variables);
      };
      const invokeError = (error: Error) => {
        (options.onError as ((error: Error, variables: unknown) => void) | undefined)?.(
          error,
          variables
        );
        callbacks?.onError?.(error, variables);
      };
      if (options.__mockKind === 'executeDelete') {
        invokeError(new Error(mockExecuteDeleteError));
      } else if (options.__mockKind === 'devRead' && mockDeferDevRead) {
        mockPendingDevReadOnSuccess = (data: unknown) => invokeSuccess(data);
        mockPendingDevReadVariables = variables;
      } else if (options.__mockKind === 'executeWrite' && mockDeferredWriteError !== null) {
        mockPendingWriteOnError =
          (options.onError as ((error: Error, variables: unknown) => void) | undefined) ?? null;
        mockPendingWriteOnSuccess =
          (options.onSuccess as ((data: unknown, variables: unknown) => void) | undefined) ?? null;
        mockPendingWriteVariables = variables;
        mockDeferredWriteError = null;
      } else if (
        options.__mockKind !== undefined &&
        options.__mockKind !== 'executeDelete' &&
        mockMutationErrors[options.__mockKind] !== undefined
      ) {
        invokeError(new Error(mockMutationErrors[options.__mockKind] ?? 'mutation failed'));
      } else if (options.__mockKind === 'devRead' && mockDevReadResult !== null) {
        invokeSuccess({ value: mockDevReadResult, version: 1 });
      } else if (options.__mockKind === 'devWrite') {
        invokeSuccess({ version: 2 });
      } else if (
        options.__mockKind === 'approvalChallenge' &&
        mockApprovalChallengeResult !== null
      ) {
        invokeSuccess(mockApprovalChallengeResult);
      } else if (options.__mockKind === 'devDelete') {
        invokeSuccess({ ok: true });
      } else if (options.__mockKind === 'devExport' && mockDeferDevExport) {
        mockPendingDevExportOnSuccess = data => invokeSuccess(data);
        mockPendingDevExportVariables = variables;
      } else if (options.__mockKind === 'devExport' && mockDevExportResult !== null) {
        invokeSuccess(mockDevExportResult);
      }
    },
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: { secrets: mockSecretsProcedure, getPermissions: procedure('getPermissions') },
    stepUp: { getStatus: procedure('stepUpStatus') },
  }),
  useRawTRPCClient: () => ({
    admin: {
      secrets: {
        listRequests: { query: mockRawListRequestsQuery },
      },
    },
  }),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ status: 'authenticated', kiloUserId: mockBrowserUserId }),
  useUtsBrowserStatus: () => ({
    viewerAttempt: mockBrowserViewerAttempt,
    viewerSession: mockBrowserViewerSession,
  }),
}));

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({
    isPermissionResolved: mockPermissions.resolved,
    isSuperadmin: mockPermissions.isSuperadmin,
    isLoading: mockPermissions.isLoading,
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

jest.mock('@/components/admin/step-up/StepUpSignInAgainButton', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    StepUpSignInAgainButton: (props: { revokeAllBrowsers?: boolean; callbackPath?: string }) =>
      react.createElement('div', {
        'data-testid': 'step-up-reauth-button',
        'data-revoke-all-browsers': String(props.revokeAllBrowsers ?? 'default'),
        'data-callback-path': props.callbackPath ?? '',
      }),
    reauthRequiredFromSearch: () => mockReauthFromSearch,
    scrubbedReauthUrl: (pathname: string) => pathname,
  };
});

jest.mock('sonner', () => ({
  toast: { success: mockToastSuccess, error: mockToastError, message: jest.fn() },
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

describe('secret creation attestation helpers', () => {
  it('derives length and confirmation from the checklist', async () => {
    // Import after the module-level mocks so the component test uses the mocked Checkbox.
    const {
      allSecretCreationAttestationsConfirmed,
      emptySecretCreationAttestation,
      SECRET_CREATION_ATTESTATIONS,
    } = await import('./SecretCreationGuidance');
    expect(emptySecretCreationAttestation()).toHaveLength(SECRET_CREATION_ATTESTATIONS.length);
    expect(emptySecretCreationAttestation().every(value => value === false)).toBe(true);
    expect(allSecretCreationAttestationsConfirmed([])).toBe(false);
    expect(allSecretCreationAttestationsConfirmed(emptySecretCreationAttestation())).toBe(false);
    const complete = emptySecretCreationAttestation().map(() => true);
    expect(allSecretCreationAttestationsConfirmed(complete)).toBe(true);
    expect(allSecretCreationAttestationsConfirmed(complete.slice(0, -1))).toBe(false);
  });
});

describe('AdminSecretsPage production creation guidance', () => {
  let container: HTMLElement;
  let root: Root | undefined;
  let cleanup: () => void;
  let restoreDomOverrides: (() => void) | undefined;
  let Page: typeof AdminSecretsPageComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockPermissions.resolved = true;
    mockPermissions.isSuperadmin = false;
    mockPermissions.isLoading = false;
    mockValidateKind = 'success';
    mockValidateCalls.length = 0;
    mockMutateCalls.length = 0;
    mockExecuteDeleteError = 'recent_reads_in_axiom';
    mockDeferredWriteError = null;
    mockPendingWriteOnError = null;
    mockPendingWriteOnSuccess = null;
    mockPendingWriteVariables = null;
    mockRequests = [];
    mockRequestsLoading = false;
    mockRequestsError = null;
    mockDevListError = null;
    mockProdListError = null;
    mockUtsStepUp = null;
    mockReauthFromSearch = false;
    for (const kind of Object.keys(mockMutationErrors)) delete mockMutationErrors[kind];
    mockDevExportResult = null;
    mockDeferDevExport = false;
    mockPendingDevExportOnSuccess = null;
    mockPendingDevExportVariables = null;
    mockDevReadResult = null;
    mockDeferDevRead = false;
    mockPendingDevReadOnSuccess = null;
    mockPendingDevReadVariables = null;
    mockApprovalChallengePending = false;
    mockApprovalChallengeResult = null;
    mockRequestsActiveHasMore = false;
    mockRequestsActiveCursor = null;
    mockDevListLoading = false;
    mockProdListLoading = false;
    mockDevListCalls = 0;
    mockActors = {};
    mockViewerSub = 'sub-requester';
    mockBrowserUserId = 'admin-one';
    mockBrowserViewerAttempt = 'session-one';
    mockBrowserViewerSession = 'session-one';
    mockDevSecrets = [];
    mockProdSecrets = [];
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const originalWindowLocation = Object.getOwnPropertyDescriptor(window, 'location');
    const originalGlobalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const originalChecked = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'checked'
    );
    const originalGlobalUrl = Object.getOwnPropertyDescriptor(globalThis, 'URL');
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
    restoreDomOverrides = () => {
      if (originalWindowLocation) Object.defineProperty(window, 'location', originalWindowLocation);
      else Reflect.deleteProperty(window, 'location');
      if (originalGlobalLocation)
        Object.defineProperty(globalThis, 'location', originalGlobalLocation);
      else Reflect.deleteProperty(globalThis, 'location');
      if (originalChecked)
        Object.defineProperty(window.HTMLInputElement.prototype, 'checked', originalChecked);
      else Reflect.deleteProperty(window.HTMLInputElement.prototype, 'checked');
      if (originalGlobalUrl) Object.defineProperty(globalThis, 'URL', originalGlobalUrl);
      else Reflect.deleteProperty(globalThis, 'URL');
    };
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
      restoreDomOverrides?.();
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

  it('partitions every lifecycle status into pending approvals or audit history exclusively', () => {
    const statuses = [
      'pending_approvals',
      'approved_awaiting_write',
      'executing',
      'executed',
      'expired',
      'rejected',
      'failed',
    ] as const;
    const active = new Set(['pending_approvals', 'approved_awaiting_write', 'executing']);
    mockRequests = statuses.map((status, index) =>
      pendingRequest({
        id: `00000000-0000-4000-8000-00000000000${index + 1}`,
        key: `STATUS_${status.toUpperCase()}`,
        status,
      })
    );
    renderPage();
    goProduction();

    const pending = sectionByHeading('Pending approvals').textContent ?? '';
    const history = sectionByHeading('Audit history').textContent ?? '';
    for (const status of statuses) {
      const key = `STATUS_${status.toUpperCase()}`;
      if (active.has(status)) {
        expect(pending).toContain(key);
        expect(history).not.toContain(key);
      } else {
        expect(history).toContain(key);
        expect(pending).not.toContain(key);
      }
    }
  });

  it('shows Rejected by in audit history for a request rejected while pending, with raw-sub fallback', () => {
    mockActors = {
      'sub-requester': { name: 'Rita Requester', email: 'rita@example.com' },
      'sub-rejector': { name: 'Rob Rejector', email: 'rob@example.com' },
    };
    mockRequests = [
      pendingRequest({
        id: '33333333-3333-4333-8333-333333333333',
        key: 'REJECTED_KEY',
        status: 'rejected',
        rejectedBySub: 'sub-rejector',
      }),
      pendingRequest({
        id: '44444444-4444-4444-8444-444444444444',
        key: 'REJECTED_GHOST_KEY',
        status: 'rejected',
        rejectedBySub: 'sub-ghost-rejector',
      }),
    ];
    renderPage();
    goProduction();

    const audit = sectionByHeading('Audit history').textContent ?? '';
    expect(audit).toContain('Requested by Rita Requester (rita@example.com)');
    expect(audit).toContain('Rejected by Rob Rejector (rob@example.com)');
    expect(audit).toContain('Rejected by sub-ghost-rejector');
    expect(audit).not.toContain('Revoked by');
  });

  it('shows Approved by and Rejected by (never Revoked by) for a rejected row with an approver', () => {
    mockActors = {
      'sub-requester': { name: 'Rita Requester', email: 'rita@example.com' },
      'sub-approver': { name: 'Adam Approver', email: 'adam@example.com' },
      'sub-rejector': { name: 'Ruth Rejector', email: 'ruth@example.com' },
    };
    mockRequests = [
      pendingRequest({
        id: '55555555-5555-4555-8555-555555555555',
        key: 'REJECTED_WITH_APPROVER_KEY',
        status: 'rejected',
        approver1Sub: 'sub-approver',
        rejectedBySub: 'sub-rejector',
      }),
    ];
    renderPage();
    goProduction();

    const audit = sectionByHeading('Audit history').textContent ?? '';
    expect(audit).toContain('Requested by Rita Requester (rita@example.com)');
    expect(audit).toContain('Approved by Adam Approver (adam@example.com)');
    expect(audit).toContain('Rejected by Ruth Rejector (ruth@example.com)');
    expect(audit).not.toContain('Revoked by');
  });

  it('renders a legacy rejected row without rejectedBySub cleanly, with no rejector label', () => {
    mockActors = {
      'sub-requester': { name: 'Rita Requester', email: 'rita@example.com' },
    };
    mockRequests = [
      pendingRequest({
        id: '66666666-6666-4666-8666-666666666666',
        key: 'LEGACY_REJECTED_KEY',
        status: 'rejected',
      }),
    ];
    renderPage();
    goProduction();

    const audit = sectionByHeading('Audit history').textContent ?? '';
    expect(audit).toContain('Requested by Rita Requester (rita@example.com)');
    expect(audit).not.toContain('Rejected by');
    expect(audit).not.toContain('Revoked by');
  });

  it('does not render Rejected by for a blank rejectedBySub', () => {
    mockActors = {
      'sub-requester': { name: 'Rita Requester', email: 'rita@example.com' },
    };
    mockRequests = [
      pendingRequest({
        id: '77777777-7777-4777-8777-777777777777',
        key: 'BLANK_REJECTOR_KEY',
        status: 'rejected',
        rejectedBySub: '',
      }),
      pendingRequest({
        id: '88888888-8888-4888-8888-888888888888',
        key: 'WHITESPACE_REJECTOR_KEY',
        status: 'rejected',
        rejectedBySub: '  ',
      }),
    ];
    renderPage();
    goProduction();

    const audit = sectionByHeading('Audit history').textContent ?? '';
    expect(audit).toContain('Requested by Rita Requester (rita@example.com)');
    expect(audit).not.toContain('Rejected by');
    expect(audit).not.toContain('Revoked by');
  });

  it('keeps the secrets advisory permanently visible at the top across permission load, super-admin resolution, tabs, and operations', () => {
    mockPermissions.resolved = false;
    mockPermissions.isSuperadmin = false;
    mockPermissions.isLoading = true;
    mockDevSecrets = [{ folder: '/workloads/web', key: 'EXISTING', version: 1, updatedAt: null }];
    renderPage();

    const requireAdvisory = () => {
      const element = container.querySelector('section[aria-label="Secret creation guidance"]');
      if (!element) throw new Error('Secrets advisory section missing');
      return element;
    };
    expect(requireAdvisory().textContent).toContain('Before you create a secret');
    const devTabButton = buttonByText('DEV');
    // DOCUMENT_POSITION_FOLLOWING (4): the tab controls follow the top advisory.
    expect(requireAdvisory().compareDocumentPosition(devTabButton) & 4).toBe(4);

    // Permissions resolve to super-admin in the same mounted page: advisory must stay visible.
    mockPermissions.resolved = true;
    mockPermissions.isSuperadmin = true;
    mockPermissions.isLoading = false;
    renderPage();
    expect(requireAdvisory().textContent).toContain('Before you create a secret');
    expect(container.querySelector('#secret-attestation-0')).toBeNull();

    // Typing an existing dev key must not hide the top advisory.
    typeInto(inputByLabel('Key'), 'EXISTING');
    expect(requireAdvisory().textContent).toContain('Before you create a secret');

    // Switching to production and non-create operations keeps the advisory on top.
    goProduction();
    expect(requireAdvisory().textContent).toContain('Before you create a secret');
    const requestSection = sectionByHeading('Request a production change');
    expect(requireAdvisory().compareDocumentPosition(requestSection) & 4).toBe(4);
    selectOperation('update');
    expect(requireAdvisory().textContent).toContain('Before you create a secret');
    selectOperation('delete');
    expect(requireAdvisory().textContent).toContain('Before you create a secret');
  });

  it('shows dev key-name hints for new keys for all admins and hides them for existing keys', () => {
    mockPermissions.isSuperadmin = true;
    mockDevSecrets = [
      { folder: '/workloads/web', key: 'EXISTING_URL', version: 1, updatedAt: null },
    ];
    renderPage();

    typeInto(inputByLabel('Key'), 'NEW_API_URL');
    expect(container.textContent).toContain('This name looks like non-secret configuration');
    expect(container.querySelector('#secret-attestation-0')).toBeNull();

    typeInto(inputByLabel('Key'), 'EXISTING_URL');
    expect(container.textContent).not.toContain('This name looks like non-secret configuration');
  });

  it('does not flash production attestation checkboxes while permissions load, and falls back fail-safe on error', () => {
    mockPermissions.resolved = false;
    mockPermissions.isSuperadmin = false;
    mockPermissions.isLoading = true;
    renderPage();
    goProduction();
    fillCreateTarget('NEW_SECRET_KEY');

    expect(container.querySelector('#secret-attestation-0')).toBeNull();
    expect(submitButton().disabled).toBe(true);

    // If permissions resolve to super-admin, checkboxes never appear and submit unlocks.
    mockPermissions.resolved = true;
    mockPermissions.isSuperadmin = true;
    mockPermissions.isLoading = false;
    renderPage();
    expect(container.querySelector('#secret-attestation-0')).toBeNull();
    expect(submitButton().disabled).toBe(false);

    // If permissions fail (not loading, not resolved), attestation renders fail-safe so submit is not deadlocked.
    mockPermissions.resolved = false;
    mockPermissions.isSuperadmin = false;
    mockPermissions.isLoading = false;
    renderPage();
    expect(container.querySelector('#secret-attestation-0')).not.toBeNull();
    expect(submitButton().disabled).toBe(true);
  });
  function textareaByLabel(label: string): HTMLTextAreaElement {
    const textarea = container.querySelector<HTMLTextAreaElement>(
      `textarea[aria-label="${label}"]`
    );
    if (!textarea) throw new Error(`Textarea missing: ${label}`);
    return textarea;
  }

  function typeIntoTextarea(textarea: HTMLTextAreaElement, value: string) {
    let proto: object | null = Object.getPrototypeOf(textarea);
    let setter: ((value: string) => void) | undefined;
    while (proto !== null) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor?.set) {
        setter = descriptor.set.bind(textarea);
        break;
      }
      proto = Object.getPrototypeOf(proto);
    }
    if (setter) setter(value);
    else textarea.value = value;
    act(() => {
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }

  function submitFormContaining(buttonText: string) {
    const form = buttonByText(buttonText).closest('form');
    if (!form) throw new Error(`Form missing for button: ${buttonText}`);
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  function lastMutateVariables(kind: string): Record<string, unknown> {
    const call = [...mockMutateCalls].reverse().find(candidate => candidate.kind === kind);
    if (!call) throw new Error(`No mutate call recorded for: ${kind}`);
    return call.variables as Record<string, unknown>;
  }

  function checkboxInLabel(text: string): HTMLInputElement {
    const label = Array.from(container.querySelectorAll('label')).find(candidate =>
      candidate.textContent?.includes(text)
    );
    if (!label) throw new Error(`Label missing: ${text}`);
    const box = label.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!box) throw new Error(`Checkbox missing in label: ${text}`);
    return box;
  }

  function toggleCheckbox(box: HTMLInputElement) {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'checked');
    if (descriptor?.set) descriptor.set.call(box, true);
    else box.checked = true;
    act(() => {
      box.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
  }

  function textSecurity(textarea: HTMLTextAreaElement): string {
    const byName = textarea.style.getPropertyValue('-webkit-text-security');
    if (byName) return byName;
    const styleRecord = textarea.style as unknown as Record<string, string | undefined>;
    const expando = styleRecord['webkitTextSecurity'];
    if (expando) return expando;
    if (textarea.style.cssText.includes('disc')) return 'disc';
    return textarea.style.cssText.includes('none') ? 'none' : textarea.style.cssText;
  }

  function approvedRequest(id: string, key: string): MockRequest {
    return pendingRequest({ id, key, status: 'approved_awaiting_write', approvals: 1 });
  }

  function enterSecretValueForKey(key: string) {
    const section = sectionByHeading('Pending approvals');
    const button = Array.from(section.querySelectorAll('button')).find(
      candidate =>
        candidate.textContent?.startsWith('Enter secret value') &&
        candidate.closest('div')?.textContent?.includes(`/${key}`)
    );
    if (!button) throw new Error(`Enter-secret-value button missing for: ${key}`);
    act(() => (button as HTMLButtonElement).click());
  }

  it('prod blind write starts masked, Show while editing unmasks, and switching requests resets to masked', () => {
    mockRequests = [
      approvedRequest('33333333-3333-4333-8333-333333333333', 'FIRST_KEY'),
      approvedRequest('44444444-4444-4444-8444-444444444444', 'SECOND_KEY'),
    ];
    renderPage();
    goProduction();
    enterSecretValueForKey('FIRST_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), '  padded value\n');

    const textarea = textareaByLabel('Secret value');
    expect(textSecurity(textarea)).toBe('disc');
    toggleCheckbox(checkboxInLabel('Show while editing'));
    expect(textSecurity(textareaByLabel('Secret value'))).toBe('none');
    toggleCheckbox(checkboxInLabel('Keep leading/trailing whitespace'));
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(true);

    enterSecretValueForKey('SECOND_KEY');
    const reset = textareaByLabel('Secret value');
    expect(reset.value).toBe('');
    expect(textSecurity(reset)).toBe('disc');
    typeIntoTextarea(reset, '  second padded\n');
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(false);
    submitFormContaining('Submit blind write (single use)');
    expect(lastMutateVariables('executeWrite')).toMatchObject({ value: 'second padded' });
  });

  it('clears the prod blind-write draft when the viewer changes', () => {
    mockRequests = [approvedRequest('33333333-3333-4333-8333-333333333333', 'FIRST_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('FIRST_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'typed-prod-secret');
    expect(textareaByLabel('Secret value').value).toBe('typed-prod-secret');

    mockBrowserUserId = 'admin-two';
    renderPage();

    expect(() => textareaByLabel('Secret value')).toThrow();
    expect(container.textContent).not.toContain('typed-prod-secret');
  });

  it('dev value shows no whitespace notice when clean and submits the exact value', () => {
    renderPage();
    typeInto(inputByLabel('Key'), 'MY_KEY');
    typeIntoTextarea(textareaByLabel('Value'), 'cleansecret');

    expect(container.textContent).not.toContain('will be trimmed on save');
    expect(
      Array.from(container.querySelectorAll('label')).some(label =>
        label.textContent?.includes('Keep leading/trailing whitespace')
      )
    ).toBe(false);

    submitFormContaining('Create / update');
    expect(lastMutateVariables('devWrite')).toMatchObject({ key: 'MY_KEY', value: 'cleansecret' });
  });

  it('dev clean multiline value shows the LF normalization note without the opt-out checkbox', () => {
    renderPage();
    typeInto(inputByLabel('Key'), 'MY_KEY');
    typeIntoTextarea(textareaByLabel('Value'), 'line1\nline2');

    expect(container.textContent).toContain(
      'Multiline input normalizes pasted line endings to LF.'
    );
    expect(
      Array.from(container.querySelectorAll('label')).some(label =>
        label.textContent?.includes('Keep leading/trailing whitespace')
      )
    ).toBe(false);
  });

  it('dev value trims edge whitespace by default and preserves it on opt-in', () => {
    renderPage();
    typeInto(inputByLabel('Key'), 'MY_KEY');
    typeIntoTextarea(textareaByLabel('Value'), '  spaced secret\n');

    expect(container.textContent).toContain(
      'Leading or trailing whitespace/newlines detected — will be trimmed on save (line endings normalize to LF).'
    );
    const keep = checkboxInLabel('Keep leading/trailing whitespace');
    expect(keep.checked).toBe(false);

    submitFormContaining('Create / update');
    expect(lastMutateVariables('devWrite')).toMatchObject({ value: 'spaced secret' });

    typeIntoTextarea(textareaByLabel('Value'), '  line1\nline2\n  ');
    toggleCheckbox(checkboxInLabel('Keep leading/trailing whitespace'));
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(true);
    expect(container.textContent).toContain(
      'Leading or trailing whitespace will be kept on save (line endings normalize to LF).'
    );
    submitFormContaining('Create / update');
    expect(lastMutateVariables('devWrite')).toMatchObject({ value: '  line1\nline2\n  ' });
  });

  it('dev whitespace-only value warns and disables submit', () => {
    renderPage();
    typeInto(inputByLabel('Key'), 'MY_KEY');
    typeIntoTextarea(textareaByLabel('Value'), '  \n ');

    expect(container.textContent).toContain('only whitespace and cannot be saved');
    expect(buttonByText('Create / update').disabled).toBe(true);
  });

  it('prod blind write shows no whitespace notice when clean and submits the exact value', () => {
    mockRequests = [approvedRequest('55555555-5555-4555-8555-555555555555', 'BLIND_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('BLIND_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'blindsecret');

    expect(container.textContent).not.toContain('will be trimmed on save');

    submitFormContaining('Submit blind write (single use)');
    expect(lastMutateVariables('executeWrite')).toMatchObject({
      requestId: '55555555-5555-4555-8555-555555555555',
      value: 'blindsecret',
    });
  });

  it('prod blind write trims edge whitespace by default and preserves it on opt-in', () => {
    mockRequests = [approvedRequest('66666666-6666-4666-8666-666666666666', 'BLIND_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('BLIND_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), '  blind secret\r\n');

    expect(container.textContent).toContain(
      'Leading or trailing whitespace/newlines detected — will be trimmed on save (line endings normalize to LF).'
    );
    submitFormContaining('Submit blind write (single use)');
    expect(lastMutateVariables('executeWrite')).toMatchObject({ value: 'blind secret' });
  });

  it('prod blind write preserves exact whitespace when Keep leading/trailing whitespace is checked', () => {
    mockRequests = [approvedRequest('77777777-7777-4777-8777-777777777777', 'BLIND_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('BLIND_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), '  exact blind\n');
    toggleCheckbox(checkboxInLabel('Keep leading/trailing whitespace'));
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(true);

    submitFormContaining('Submit blind write (single use)');
    expect(lastMutateVariables('executeWrite')).toMatchObject({ value: '  exact blind\n' });
  });

  it('prod whitespace-only blind value warns and disables submit', () => {
    mockRequests = [approvedRequest('88888888-8888-4888-8888-888888888888', 'BLIND_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('BLIND_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), ' \n\t');

    expect(container.textContent).toContain('only whitespace and cannot be saved');
    expect(buttonByText('Submit blind write (single use)').disabled).toBe(true);
  });

  it('dev whitespace opt-out resets when the value becomes clean or whitespace-only', () => {
    renderPage();
    typeInto(inputByLabel('Key'), 'MY_KEY');
    typeIntoTextarea(textareaByLabel('Value'), '  padded\n');
    toggleCheckbox(checkboxInLabel('Keep leading/trailing whitespace'));
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(true);

    typeIntoTextarea(textareaByLabel('Value'), 'padded');
    typeIntoTextarea(textareaByLabel('Value'), '  padded again\n');
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(false);

    toggleCheckbox(checkboxInLabel('Keep leading/trailing whitespace'));
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(true);
    typeIntoTextarea(textareaByLabel('Value'), '   ');
    typeIntoTextarea(textareaByLabel('Value'), '  padded once more\n');
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(false);
    submitFormContaining('Create / update');
    expect(lastMutateVariables('devWrite')).toMatchObject({ value: 'padded once more' });
  });

  it('hides Approve, Reject, and Revoke approval buttons from non-super-admins', () => {
    mockRequests = [
      pendingRequest({
        id: '99999999-9999-4999-8999-999999999999',
        key: 'PENDING_KEY',
        status: 'pending_approvals',
      }),
      approvedRequest('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'AWAITING_KEY'),
    ];
    renderPage();
    goProduction();

    const pending = sectionByHeading('Pending approvals').textContent ?? '';
    expect(pending).not.toContain('Approve (super-admin)');
    expect(pending).not.toContain('Revoke approval');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Reject'
      )
    ).toBe(false);
  });

  it('shows Approve, Reject, and Revoke approval buttons to resolved super-admins', () => {
    mockPermissions.isSuperadmin = true;
    mockRequests = [
      pendingRequest({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        key: 'PENDING_KEY',
        status: 'pending_approvals',
        requesterSub: 'sub-other',
      }),
      {
        ...approvedRequest('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'AWAITING_KEY'),
        requesterSub: 'sub-other',
      },
    ];
    renderPage();
    goProduction();

    const pending = sectionByHeading('Pending approvals').textContent ?? '';
    expect(pending).toContain('Approve (super-admin)');
    expect(pending).toContain('Reject');
    expect(pending).toContain('Revoke approval');
  });

  it('explains why a super-admin cannot submit a NEXT_PUBLIC key', () => {
    mockPermissions.isSuperadmin = true;
    renderPage();
    goProduction();
    fillCreateTarget('NEXT_PUBLIC_FOO');

    expect(container.textContent).toContain('NEXT_PUBLIC_* values are public, never secrets');
    expect(container.textContent).toContain('Vercel environment variables');
    expect(submitButton().disabled).toBe(true);
  });

  it('routes a uts_step_up_required validate failure to re-authentication instead of Retry', async () => {
    mockValidateKind = 'stepup';
    renderPage();
    goProduction();
    fillCreateTarget('SOME_KEY');
    await flushDebounce();

    expect(container.textContent).toContain('fresh Kilo sign-in');
    expect(container.textContent).toContain('Sign in again to continue');
    expect(container.textContent).toContain('cannot reach the secrets service');
    expect(container.textContent).not.toContain('Re-authenticate with UTS Passkey');
    expect(container.textContent).not.toContain('sign in again with your passkey');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Retry policy check'
      )
    ).toBe(false);
  });

  it('shows loading state instead of empty states while requests load', () => {
    mockRequestsLoading = true;
    renderPage();
    goProduction();

    const pending = sectionByHeading('Pending approvals').textContent ?? '';
    expect(pending).toContain('Loading requests…');
    expect(pending).not.toContain('No pending requests.');
    const audit = sectionByHeading('Audit history').textContent ?? '';
    expect(audit).toContain('Loading requests…');
    expect(audit).not.toContain('No completed requests yet.');
  });

  it('shows error state instead of empty states when requests fail to load', () => {
    mockRequestsError = 'boom';
    renderPage();
    goProduction();

    const pending = sectionByHeading('Pending approvals').textContent ?? '';
    expect(pending).toContain('Failed to load requests: boom');
    expect(pending).not.toContain('No pending requests.');
    const audit = sectionByHeading('Audit history').textContent ?? '';
    expect(audit).toContain('Failed to load requests: boom');
    expect(audit).not.toContain('No completed requests yet.');
  });

  it('surfaces the plain-English recent-reads explanation when a delete is refused', () => {
    mockRequests = [
      pendingRequest({
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        key: 'DELETE_KEY',
        status: 'approved_awaiting_write',
        operation: 'delete',
        approvals: 1,
      }),
    ];
    renderPage();
    goProduction();
    act(() => buttonByText('Execute delete').click());

    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining('744-hour window'));
    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('request state refreshed; do not retry blindly')
    );
  });

  it('switching away and back to the same request resets the draft', () => {
    mockRequests = [
      approvedRequest('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'REOPEN_KEY'),
      approvedRequest('abababab-abab-4aba-8aba-abababababab', 'OTHER_KEY'),
    ];
    renderPage();
    goProduction();
    enterSecretValueForKey('REOPEN_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), '  draft value\n');
    toggleCheckbox(checkboxInLabel('Show while editing'));
    expect(textSecurity(textareaByLabel('Secret value'))).toBe('none');
    toggleCheckbox(checkboxInLabel('Keep leading/trailing whitespace'));
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(true);
    toggleCheckbox(
      checkboxInLabel('Proceed even if a /shared secret already holds the same value')
    );
    expect(
      checkboxInLabel('Proceed even if a /shared secret already holds the same value').checked
    ).toBe(true);

    enterSecretValueForKey('OTHER_KEY');
    enterSecretValueForKey('REOPEN_KEY');

    const reset = textareaByLabel('Secret value');
    expect(reset.value).toBe('');
    expect(textSecurity(reset)).toBe('disc');
    expect(
      checkboxInLabel('Proceed even if a /shared secret already holds the same value').checked
    ).toBe(false);
    typeIntoTextarea(reset, '  fresh draft\n');
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(false);
    submitFormContaining('Submit blind write (single use)');
    const variables = lastMutateVariables('executeWrite');
    expect(variables).toMatchObject({ value: 'fresh draft' });
    expect(variables).not.toHaveProperty('slotToken');
  });

  it('surfaces the re-authenticate banner when executeDelete needs step-up', () => {
    mockExecuteDeleteError = 'uts_step_up_required';
    mockRequests = [
      pendingRequest({
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        key: 'DELETE_KEY',
        status: 'approved_awaiting_write',
        operation: 'delete',
        approvals: 1,
      }),
    ];
    renderPage();
    goProduction();
    act(() => buttonByText('Execute delete').click());

    expect(container.textContent).toContain('Sign in again to continue');
    expect(container.textContent).not.toContain('Re-authenticate with UTS Passkey');
  });

  it('keeps the replacement draft when an old executeWrite refusal arrives late', () => {
    mockDeferredWriteError = new Error('write_failed');
    mockRequests = [
      approvedRequest('12121212-1212-4212-8212-121212121212', 'DEFERRED_KEY'),
      approvedRequest('23232323-2323-4232-8232-232323232323', 'REPLACEMENT_KEY'),
    ];
    renderPage();
    goProduction();
    enterSecretValueForKey('DEFERRED_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'old draft');
    submitFormContaining('Submit blind write (single use)');
    expect(mockPendingWriteOnError).not.toBeNull();
    const firstVariables = mockPendingWriteVariables as Record<string, unknown>;

    enterSecretValueForKey('REPLACEMENT_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), '  replacement draft\n');
    toggleCheckbox(checkboxInLabel('Show while editing'));
    expect(textSecurity(textareaByLabel('Secret value'))).toBe('none');

    act(() => mockPendingWriteOnError?.(new Error('write_failed'), firstVariables));

    const replacement = textareaByLabel('Secret value');
    expect(replacement.value).toBe('  replacement draft\n');
    expect(textSecurity(replacement)).toBe('none');
    submitFormContaining('Submit blind write (single use)');
    const secondVariables = lastMutateVariables('executeWrite');
    expect(secondVariables).toMatchObject({ value: 'replacement draft' });
    expect(secondVariables).not.toHaveProperty('slotToken');
  });

  it('keeps the newly selected draft when selecting B and a deferred A refusal land in one batch', () => {
    mockDeferredWriteError = new Error('write_failed');
    mockRequests = [
      approvedRequest('13131313-1313-4313-8313-131313131313', 'ALPHA_KEY'),
      approvedRequest('14141414-1414-4414-8414-141414141414', 'BETA_KEY'),
    ];
    renderPage();
    goProduction();
    enterSecretValueForKey('ALPHA_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'alpha draft');
    submitFormContaining('Submit blind write (single use)');
    expect(mockPendingWriteOnError).not.toBeNull();
    const firstVariables = mockPendingWriteVariables as Record<string, unknown>;

    const section = sectionByHeading('Pending approvals');
    const enterBeta = Array.from(section.querySelectorAll('button')).find(
      candidate =>
        candidate.textContent?.startsWith('Enter secret value') &&
        candidate.closest('div')?.textContent?.includes('/BETA_KEY')
    );
    if (!enterBeta) throw new Error('Enter-secret-value button missing for BETA_KEY');
    act(() => {
      (enterBeta as HTMLButtonElement).click();
      mockPendingWriteOnError?.(new Error('write_failed'), firstVariables);
    });

    const betaForm = textareaByLabel('Secret value');
    expect(container.textContent).toContain('/workloads/web/BETA_KEY');
    typeIntoTextarea(betaForm, '  beta draft\n');
    submitFormContaining('Submit blind write (single use)');
    const secondVariables = lastMutateVariables('executeWrite');
    expect(secondVariables).toMatchObject({
      requestId: '14141414-1414-4414-8414-141414141414',
      value: 'beta draft',
    });
    expect(secondVariables).not.toHaveProperty('slotToken');
  });

  it('keeps the replacement draft when a deferred executeWrite success for the old request arrives late', () => {
    mockDeferredWriteError = new Error('write_failed');
    mockRequests = [
      approvedRequest('15151515-1515-4515-8515-151515151515', 'STALE_SUCCESS_KEY'),
      approvedRequest('16161616-1616-4616-8616-161616161616', 'REPLACEMENT_KEY'),
    ];
    renderPage();
    goProduction();
    enterSecretValueForKey('STALE_SUCCESS_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'old draft');
    submitFormContaining('Submit blind write (single use)');
    expect(mockPendingWriteOnSuccess).not.toBeNull();
    const firstVariables = mockPendingWriteVariables as Record<string, unknown>;

    enterSecretValueForKey('REPLACEMENT_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), '  replacement draft\n');
    toggleCheckbox(checkboxInLabel('Show while editing'));
    expect(textSecurity(textareaByLabel('Secret value'))).toBe('none');

    act(() => mockPendingWriteOnSuccess?.({}, firstVariables));

    const replacement = textareaByLabel('Secret value');
    expect(replacement.value).toBe('  replacement draft\n');
    expect(textSecurity(replacement)).toBe('none');
    submitFormContaining('Submit blind write (single use)');
    const secondVariables = lastMutateVariables('executeWrite');
    expect(secondVariables).toMatchObject({ value: 'replacement draft' });
    expect(secondVariables).not.toHaveProperty('slotToken');
  });

  it('does not offer the blind write to a staff member who did not submit the request', () => {
    mockViewerSub = 'sub-other-staff';
    mockRequests = [approvedRequest('24242424-2424-4424-8424-242424242424', 'SOMEONE_ELSES_KEY')];
    renderPage();
    goProduction();

    const section = sectionByHeading('Pending approvals');
    expect(section.textContent).toContain('/SOMEONE_ELSES_KEY');
    expect(
      Array.from(section.querySelectorAll('button')).some(candidate =>
        candidate.textContent?.startsWith('Enter secret value')
      )
    ).toBe(false);
    expect(container.textContent).not.toContain('Blind write — value is sent once');
  });

  it('keeps the blind-write form and explains a not_requester refusal', () => {
    mockDeferredWriteError = new Error('write_failed');
    mockRequests = [approvedRequest('25252525-2525-4525-8525-252525252525', 'REQUESTER_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('REQUESTER_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'requester draft');
    submitFormContaining('Submit blind write (single use)');
    const variables = mockPendingWriteVariables as Record<string, unknown>;

    act(() => mockPendingWriteOnError?.(new Error('not_requester'), variables));

    expect(textareaByLabel('Secret value').value).toBe('requester draft');
    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('Only the person who submitted this request can execute it')
    );
    expect(mockToastError).not.toHaveBeenCalledWith(
      expect.stringContaining('do not retry blindly')
    );
  });

  it('does not offer the delete to a staff member who did not submit the request', () => {
    mockViewerSub = 'sub-other-staff';
    mockRequests = [
      pendingRequest({
        id: '28282828-2828-4828-8828-282828282828',
        key: 'FOREIGN_DELETE_KEY',
        status: 'approved_awaiting_write',
        operation: 'delete',
        approvals: 1,
      }),
    ];
    renderPage();
    goProduction();

    const section = sectionByHeading('Pending approvals');
    expect(section.textContent).toContain('/FOREIGN_DELETE_KEY');
    expect(
      Array.from(section.querySelectorAll('button')).some(
        candidate => candidate.textContent?.trim() === 'Execute delete'
      )
    ).toBe(false);
  });

  it('asks for re-authentication and keeps the draft when executeWrite needs step-up', () => {
    mockDeferredWriteError = new Error('write_failed');
    mockRequests = [approvedRequest('29292929-2929-4929-8929-292929292929', 'STEP_UP_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('STEP_UP_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'step-up draft');
    submitFormContaining('Submit blind write (single use)');
    const variables = mockPendingWriteVariables as Record<string, unknown>;

    act(() => mockPendingWriteOnError?.(new Error('uts_step_up_required'), variables));

    expect(container.textContent).toContain('Sign in again to continue');
    expect(container.textContent).not.toContain('Re-authenticate with UTS Passkey');
    expect(textareaByLabel('Secret value').value).toBe('step-up draft');
    expect(container.textContent).toContain('Blind write — value is sent once');
    expect(mockToastError).not.toHaveBeenCalledWith(
      expect.stringContaining('do not retry blindly')
    );
  });

  it('keeps the blind-write draft when the approval slot is invalid', () => {
    mockDeferredWriteError = new Error('write_failed');
    mockRequests = [approvedRequest('31313131-3131-4131-8131-313131313131', 'INVALID_SLOT_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('INVALID_SLOT_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'invalid slot draft');
    submitFormContaining('Submit blind write (single use)');
    const variables = mockPendingWriteVariables as Record<string, unknown>;

    act(() => mockPendingWriteOnError?.(new Error('slot_invalid'), variables));

    expect(textareaByLabel('Secret value').value).toBe('invalid slot draft');
    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining('still-active approval'));
    expect(mockToastError).not.toHaveBeenCalledWith(
      expect.stringContaining('do not retry blindly')
    );
  });

  it('explains a consumed approval instead of asking for a new slot', () => {
    mockDeferredWriteError = new Error('write_failed');
    mockRequests = [approvedRequest('26262626-2626-4626-8626-262626262626', 'SETTLED_KEY')];
    renderPage();
    goProduction();
    enterSecretValueForKey('SETTLED_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'settled draft');
    submitFormContaining('Submit blind write (single use)');
    const variables = mockPendingWriteVariables as Record<string, unknown>;

    act(() => mockPendingWriteOnError?.(new Error('slot_consumed'), variables));

    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('submit a new production change request')
    );
    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('request state refreshed; do not retry blindly')
    );
    expect(container.textContent).not.toContain('Blind write — value is sent once');
  });

  it('keeps the three attestations checked while the folder or key is edited', () => {
    renderPage();
    goProduction();
    fillCreateTarget('NEW_SECRET_KEY');
    checkAttestation(0);
    checkAttestation(1);
    checkAttestation(2);
    expect(submitButton().disabled).toBe(false);

    typeInto(inputByLabel('Folder'), '/workloads/other');
    typeInto(inputByLabel('Key'), 'RENAMED_KEY');

    for (const index of [0, 1, 2]) {
      const box = container.querySelector<HTMLInputElement>(`#secret-attestation-${index}`);
      expect(box?.checked).toBe(true);
    }
    expect(submitButton().disabled).toBe(false);
  });

  it('hides approve, reject and revoke on the viewer own requests and awaits another super-admin', () => {
    mockPermissions.isSuperadmin = true;
    mockViewerSub = 'admin-self';
    mockRequests = [
      pendingRequest({
        id: '61616161-6161-4616-8616-616161616161',
        key: 'OWN_KEY',
        requesterSub: 'admin-self',
      }),
      pendingRequest({
        id: '62626262-6262-4626-8626-626262626262',
        key: 'THEIRS_KEY',
        requesterSub: 'sub-requester',
      }),
      pendingRequest({
        id: '63636363-6363-4636-8636-636363636363',
        key: 'OWN_APPROVED_KEY',
        status: 'approved_awaiting_write',
        approvals: 1,
        requesterSub: 'admin-self',
      }),
    ];
    renderPage();
    goProduction();

    const section = sectionByHeading('Pending approvals');
    expect(section.textContent).toContain('Awaiting another super-admin');
    const buttons = Array.from(section.querySelectorAll('button'), button =>
      button.textContent?.trim()
    );
    // Only the other staff member request can be approved by this viewer.
    expect(buttons.filter(text => text === 'Approve (super-admin)')).toHaveLength(1);
    expect(buttons.filter(text => text === 'Reject')).toHaveLength(1);
    expect(buttons).not.toContain('Revoke approval');
  });

  it('prefills update and delete from production inventory rows and lists existing folders', () => {
    mockProdSecrets = [
      { folder: '/shared', key: 'SHARED_KEY', version: 2, updatedAt: '2026-01-01T00:00:00Z' },
    ];
    renderPage();
    goProduction();

    const datalist = container.querySelector('#secret-folders-prod');
    if (!datalist) throw new Error('Production folder datalist missing');
    expect(
      Array.from(datalist.querySelectorAll('option'), option => option.getAttribute('value'))
    ).toContain('/shared');

    act(() => buttonByText('Request update').click());
    expect(inputByLabel('Folder').value).toBe('/shared');
    expect(inputByLabel('Key').value).toBe('SHARED_KEY');
    expect(
      container.querySelector<HTMLSelectElement>('select[aria-label="Operation"]')?.value
    ).toBe('update');

    act(() => buttonByText('Request delete').click());
    expect(
      container.querySelector<HTMLSelectElement>('select[aria-label="Operation"]')?.value
    ).toBe('delete');
  });

  it('prefills the dev form from Edit and lists existing dev folders', () => {
    mockDevSecrets = [{ folder: '/workloads/api', key: 'DEV_KEY', version: 1, updatedAt: null }];
    renderPage();

    const datalist = container.querySelector('#secret-folders-dev');
    if (!datalist) throw new Error('Dev folder datalist missing');
    expect(
      Array.from(datalist.querySelectorAll('option'), option => option.getAttribute('value'))
    ).toContain('/workloads/api');

    act(() => buttonByText('Edit').click());
    expect(inputByLabel('Folder').value).toBe('/workloads/api');
    expect(inputByLabel('Key').value).toBe('DEV_KEY');
  });

  it('clears an unsaved dev value and whitespace opt-out when Edit switches to a different row', () => {
    mockDevSecrets = [
      { folder: '/workloads/api', key: 'FIRST_KEY', version: 1, updatedAt: null },
      { folder: '/workloads/web', key: 'SECOND_KEY', version: 1, updatedAt: null },
    ];
    renderPage();

    const editButtons = Array.from(container.querySelectorAll('button')).filter(
      candidate => candidate.textContent?.trim() === 'Edit'
    );
    act(() => editButtons[0]?.click());
    expect(inputByLabel('Folder').value).toBe('/workloads/api');
    expect(inputByLabel('Key').value).toBe('FIRST_KEY');

    typeIntoTextarea(textareaByLabel('Value'), '  first-row secret\n');
    toggleCheckbox(checkboxInLabel('Keep leading/trailing whitespace'));
    expect(checkboxInLabel('Keep leading/trailing whitespace').checked).toBe(true);

    const refreshedEditButtons = Array.from(container.querySelectorAll('button')).filter(
      candidate => candidate.textContent?.trim() === 'Edit'
    );
    act(() => refreshedEditButtons[1]?.click());

    expect(inputByLabel('Folder').value).toBe('/workloads/web');
    expect(inputByLabel('Key').value).toBe('SECOND_KEY');
    expect(textareaByLabel('Value').value).toBe('');
    expect(
      Array.from(container.querySelectorAll('label')).some(label =>
        label.textContent?.includes('Keep leading/trailing whitespace')
      )
    ).toBe(false);
    expect(buttonByText('Create / update').disabled).toBe(true);
  });

  it('shows the unified re-auth banner on a dev list step-up error with a local sign-out', () => {
    mockDevListError = 'uts_step_up_required';
    renderPage();

    expect(container.textContent).toContain('Sign in again to continue');
    expect(container.textContent).toContain('cannot reach the secrets service');
    const control = container.querySelector('[data-testid="step-up-reauth-button"]');
    expect(control?.getAttribute('data-callback-path')).toBe('/admin/secrets');
    expect(control?.getAttribute('data-revoke-all-browsers')).toBe('false');
  });

  it('shows the unified re-auth banner on a production requests step-up error', () => {
    mockRequestsError = 'uts_step_up_required';
    renderPage();
    goProduction();

    expect(container.textContent).toContain('Sign in again to continue');
    const control = container.querySelector('[data-testid="step-up-reauth-button"]');
    expect(control?.getAttribute('data-callback-path')).toBe('/admin/secrets?tab=production');
    expect(control?.getAttribute('data-revoke-all-browsers')).toBe('false');
  });

  it('shows the unified re-auth banner on a dev write step-up error', () => {
    mockMutationErrors.devWrite = 'uts_step_up_required';
    renderPage();
    typeInto(inputByLabel('Key'), 'DEV_STEPUP_KEY');
    typeIntoTextarea(textareaByLabel('Value'), 'secret-value');
    submitFormContaining('Create / update');

    expect(container.textContent).toContain('Sign in again to continue');
    expect(container.textContent).not.toContain('Re-authenticate with UTS Passkey');
    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('fresh Kilo sign-in is required')
    );
    expect(mockToastError).not.toHaveBeenCalledWith('uts_step_up_required');
  });

  it('opens on production when the URL names the production tab', () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { hash: '', search: '?tab=production', pathname: '/admin/secrets' },
    });
    renderPage();

    expect(container.textContent).toContain('Request a production change');
    expect(container.textContent).toContain('Production inventory (metadata only — no reveal)');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Create / update'
      )
    ).toBe(false);
  });

  it('does not redirect when the approval nonce cannot be stored in this browser tab', () => {
    mockPermissions.isSuperadmin = true;
    mockApprovalChallengeResult = {
      approvalNonce: 'nonce-value',
      confirmUrl: 'https://example.test/confirm?session=one',
    };
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { hash: '', search: '', pathname: '/admin/secrets', assign },
    });
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
        removeItem: () => undefined,
      },
    });
    mockRequests = [
      pendingRequest({
        id: '00000000-0000-4000-8000-000000000001',
        key: 'CHALLENGE_KEY',
        requesterSub: 'sub-other',
      }),
    ];
    renderPage();
    goProduction();
    act(() => buttonByText('Approve (super-admin)').click());

    expect(assign).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('Could not store the approval nonce')
    );
  });

  it('routes an approval challenge refusal through plain-English guidance', () => {
    mockPermissions.isSuperadmin = true;
    mockMutationErrors.approvalChallenge = 'self_approval';
    mockRequests = [
      pendingRequest({
        id: '64646464-6464-4646-8646-646464646464',
        key: 'CHALLENGE_KEY',
        requesterSub: 'sub-other',
      }),
    ];
    renderPage();
    goProduction();
    act(() => buttonByText('Approve (super-admin)').click());

    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('cannot approve their own production change')
    );
    expect(mockToastError).not.toHaveBeenCalledWith('self_approval');
  });

  it('routes a returned approval refusal through plain-English guidance', () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        hash: '#confirm_code=code123&request_id=req-1&decision=approve',
        search: '',
        pathname: '/admin/secrets',
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: { replaceState: jest.fn() },
    });
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (name: string) =>
          name === 'secret-crud-nonce:req-1'
            ? JSON.stringify({ nonce: 'nonce-value', decision: 'approve' })
            : null,
        removeItem: () => undefined,
      },
    });
    mockMutationErrors.approve = 'request_not_pending';
    renderPage();

    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining('no longer pending'));
    expect(mockToastError).not.toHaveBeenCalledWith('request_not_pending');
  });

  function returnFromConfirmation(decision: string, stored: { decision: string }) {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        hash: `#confirm_code=code123&request_id=req-1&decision=${decision}`,
        search: '',
        pathname: '/admin/secrets',
      },
    });
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: { replaceState: jest.fn() },
    });
    const removeItem = jest.fn();
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (name: string) =>
          name === 'secret-crud-nonce:req-1'
            ? JSON.stringify({ nonce: 'nonce-value', decision: stored.decision })
            : null,
        removeItem,
      },
    });
    return removeItem;
  }

  it('ignores a returned confirmation for a decision this tab did not start, keeping its nonce', () => {
    const removeItem = returnFromConfirmation('reject', { decision: 'approve' });
    renderPage();

    expect(
      mockMutateCalls.filter(call => call.kind === 'approve' || call.kind === 'reject')
    ).toEqual([]);
    expect(removeItem).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      expect.stringContaining('does not match the decision')
    );
  });

  it('redeems a matching return with the stored nonce and keeps it until redemption settles', () => {
    const removeItem = returnFromConfirmation('approve', { decision: 'approve' });
    renderPage();

    expect(mockMutateCalls).toContainEqual({
      kind: 'approve',
      variables: { requestId: 'req-1', approvalNonce: 'nonce-value', confirmationCode: 'code123' },
    });
    expect(removeItem).not.toHaveBeenCalled();
  });

  it('reads confirmation return parameters from the shared fragment key constant', () => {
    const params = SECRET_CRUD_CONFIRM_RETURN_PARAMS as unknown as Record<string, string>;
    const original = { ...params };
    params.confirmCode = 'sentinel_confirm_code';
    params.requestId = 'sentinel_request_id';
    params.decision = 'sentinel_decision';
    try {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: {
          hash: '#sentinel_confirm_code=code123&sentinel_request_id=req-1&sentinel_decision=approve',
          search: '',
          pathname: '/admin/secrets',
        },
      });
      Object.defineProperty(window, 'history', {
        configurable: true,
        value: { replaceState: jest.fn() },
      });
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        value: {
          getItem: (name: string) =>
            name === 'secret-crud-nonce:req-1'
              ? JSON.stringify({ nonce: 'nonce-value', decision: 'approve' })
              : null,
          removeItem: () => undefined,
        },
      });
      renderPage();

      expect(mockMutateCalls).toContainEqual({
        kind: 'approve',
        variables: {
          requestId: 'req-1',
          approvalNonce: 'nonce-value',
          confirmationCode: 'code123',
        },
      });
    } finally {
      Object.assign(params, original);
    }
  });

  it('offers direct UTS passkey verification on step-up error and hides it on reauth_required return', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { hash: '', search: '', pathname: '/admin/secrets', assign },
    });
    mockUtsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mockRequestsError = 'uts_step_up_required';
    renderPage();
    goProduction();

    const verifyBtn = buttonByText('Verify with passkey');
    act(() => verifyBtn.click());
    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fsecrets%3Ftab%3Dproduction&session_id=${sessionId}`
    );
  });

  it('hides direct UTS passkey verification on ?reauth_required=1 return', () => {
    mockUtsStepUp = {
      issuer: 'https://uts.kiloapps.io',
      sessionId: '11111111-1111-4111-8111-111111111111',
    };
    mockReauthFromSearch = true;
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: { replaceState: jest.fn() },
    });
    renderPage();

    expect(container.textContent).not.toContain('verify with your passkey');
    expect(
      Array.from(container.querySelectorAll('button')).some(
        button => button.textContent?.trim() === 'Verify with passkey'
      )
    ).toBe(false);
    expect(container.querySelector('[data-testid="step-up-reauth-button"]')).not.toBeNull();
  });

  it('downloads one merged root .env.local file with /workloads/web precedence on a single click', async () => {
    mockDevSecrets = [
      { folder: '/shared', key: 'SHARED_KEY', version: 1, updatedAt: null },
      { folder: '/workloads/web', key: 'GITHUB_APP_PRIVATE_KEY', version: 1, updatedAt: null },
      {
        folder: '/workloads/git-token-service',
        key: 'GITHUB_APP_PRIVATE_KEY',
        version: 1,
        updatedAt: null,
      },
    ];
    mockDevExportResult = {
      folders: [
        { folder: '/shared', entries: [{ key: 'SHARED_KEY', value: 'shared-val' }] },
        {
          folder: '/workloads/web',
          entries: [{ key: 'GITHUB_APP_PRIVATE_KEY', value: 'web-pkcs1-val' }],
        },
        {
          folder: '/workloads/git-token-service',
          entries: [{ key: 'GITHUB_APP_PRIVATE_KEY', value: 'worker-pkcs8-val' }],
        },
      ],
    };

    let capturedBlob: Blob | null = null;
    const createObjectURL = jest.fn((blob: Blob) => {
      capturedBlob = blob;
      return 'blob:dev-export';
    });
    const revokeObjectURL = jest.fn();
    Object.defineProperty(globalThis, 'URL', {
      configurable: true,
      value: { createObjectURL, revokeObjectURL },
    });
    const origCreateElement = document.createElement.bind(document);
    type AnchorCapture = { download?: string; clicked: boolean };
    let capturedAnchor: AnchorCapture | null = null;
    const createSpy = jest.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreateElement(tag);
      if (tag === 'a') {
        const record: AnchorCapture = { clicked: false };
        capturedAnchor = record;
        Object.defineProperty(el, 'download', {
          set(v: string) {
            record.download = v;
          },
          get() {
            return record.download ?? '';
          },
        });
        el.click = () => {
          record.clicked = true;
        };
      }
      return el;
    });

    renderPage();
    // No folder checkboxes or conflict dropdown should exist in the export section.
    expect(container.querySelector('select[aria-label="Wins on conflict"]')).toBeNull();
    expect(container.textContent).not.toContain('All folders');

    act(() => buttonByText('Download .env.local').click());
    const exportCall = mockMutateCalls.find(call => call.kind === 'devExport');
    expect(exportCall?.variables).toEqual({
      folders: ['/shared', '/workloads/git-token-service', '/workloads/web'],
    });
    expect(capturedAnchor).toEqual({ download: '.env.local', clicked: true });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:dev-export');
    expect(mockToastSuccess).toHaveBeenCalledWith('Downloaded .env.local');
    const downloadedText = capturedBlob ? await (capturedBlob as Blob).text() : '';
    expect(downloadedText).toContain('SHARED_KEY=shared-val');
    expect(downloadedText).toContain('GITHUB_APP_PRIVATE_KEY=web-pkcs1-val');
    expect(downloadedText).not.toContain('worker-pkcs8-val');
    expect(downloadedText.endsWith('\n')).toBe(true);
    createSpy.mockRestore();
  });

  it('shows empty notice without downloading and leaves retryable failures retryable without invalidating queries', () => {
    mockDevSecrets = [{ folder: '/shared', key: 'ONLY_KEY', version: 1, updatedAt: null }];
    mockDevExportResult = { folders: [{ folder: '/shared', entries: [] }] };
    const createObjectURL = jest.fn(() => 'blob:should-not-happen');
    Object.defineProperty(globalThis, 'URL', {
      configurable: true,
      value: { createObjectURL, revokeObjectURL: jest.fn() },
    });
    renderPage();

    act(() => buttonByText('Download .env.local').click());
    expect(container.textContent).toContain('No dev secrets to download.');
    expect(
      Array.from(container.querySelectorAll('[role="alert"]')).some(el =>
        el.textContent?.includes('No dev secrets to download.')
      )
    ).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    // Retryable failure
    mockDevExportResult = null;
    mockMutationErrors.devExport = 'unavailable';
    act(() => buttonByText('Download .env.local').click());
    expect(mockToastError).toHaveBeenCalledWith('unavailable');
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    const downloadButton = buttonByText('Download .env.local');
    expect(downloadButton.hasAttribute('disabled')).toBe(false);
  });

  it('disables Download .env.local with a clear notice when dev folders exceed MAX_DEV_EXPORT_FOLDERS', () => {
    mockDevSecrets = Array.from({ length: 201 }, (_, idx) => ({
      folder: `/workloads/svc-${idx}`,
      key: 'KEY',
      version: 1,
      updatedAt: null,
    }));
    renderPage();
    const downloadButton = buttonByText('Download .env.local');
    expect(downloadButton.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).toContain('Too many dev folders to export at once (201 / 200).');
  });

  it('surfaces conflict and skipped key warnings without leaking values, and skips download when zero keys export', () => {
    mockDevSecrets = [
      { folder: '/workloads/alpha', key: 'CONFLICT_KEY', version: 1, updatedAt: null },
      { folder: '/workloads/beta', key: 'CONFLICT_KEY', version: 1, updatedAt: null },
      { folder: '/workloads/alpha', key: 'DOLLAR_KEY', version: 1, updatedAt: null },
    ];
    const createObjectURL = jest.fn(() => 'blob:dev-export');
    const revokeObjectURL = jest.fn();
    Object.defineProperty(globalThis, 'URL', {
      configurable: true,
      value: { createObjectURL, revokeObjectURL },
    });

    // Zero exportable keys (every key conflicts or is unrepresentable): warn, do NOT download.
    mockDevExportResult = {
      folders: [
        {
          folder: '/workloads/alpha',
          entries: [
            { key: 'CONFLICT_KEY', value: 'secret-alpha-val' },
            { key: 'DOLLAR_KEY', value: 'has$dollar-val' },
          ],
        },
        {
          folder: '/workloads/beta',
          entries: [{ key: 'CONFLICT_KEY', value: 'secret-beta-val' }],
        },
      ],
    };
    renderPage();
    act(() => buttonByText('Download .env.local').click());
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    const alerts = Array.from(container.querySelectorAll('[role="alert"]'))
      .map(el => el.textContent ?? '')
      .join('\n');
    expect(alerts).toContain('No dev secrets exported.');
    expect(alerts).toContain('Conflicting values were omitted: CONFLICT_KEY.');
    expect(alerts).toContain('Unrepresentable secrets were skipped: DOLLAR_KEY.');
    expect(container.textContent).not.toContain('secret-alpha-val');
    expect(container.textContent).not.toContain('secret-beta-val');
    expect(container.textContent).not.toContain('has$dollar-val');

    // Partial export (1 valid key + 1 conflict + 1 skipped): downloads AND warns without leaking values.
    mockDevExportResult = {
      folders: [
        {
          folder: '/workloads/alpha',
          entries: [
            { key: 'GOOD_KEY', value: 'good-val' },
            { key: 'CONFLICT_KEY', value: 'secret-alpha-val' },
            { key: 'DOLLAR_KEY', value: 'has$dollar-val' },
          ],
        },
        {
          folder: '/workloads/beta',
          entries: [{ key: 'CONFLICT_KEY', value: 'secret-beta-val' }],
        },
      ],
    };
    act(() => buttonByText('Download .env.local').click());
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:dev-export');
    expect(mockToastSuccess).toHaveBeenCalledWith('Downloaded .env.local');
    const partialAlerts = Array.from(container.querySelectorAll('[role="alert"]'))
      .map(el => el.textContent ?? '')
      .join('\n');
    expect(partialAlerts).toContain('Conflicting values were omitted: CONFLICT_KEY.');
    expect(partialAlerts).toContain('Unrepresentable secrets were skipped: DOLLAR_KEY.');
    expect(container.textContent).not.toContain('secret-alpha-val');
    expect(container.textContent).not.toContain('good-val');
  });

  it('skips downloading and warns when the dev folder list changes while an export is in flight', () => {
    mockDevSecrets = [
      { folder: '/shared', key: 'SHARED_KEY', version: 1, updatedAt: null },
      { folder: '/workloads/web', key: 'WEB_KEY', version: 1, updatedAt: null },
    ];
    mockDeferDevExport = true;
    const createObjectURL = jest.fn(() => 'blob:stale-export');
    Object.defineProperty(globalThis, 'URL', {
      configurable: true,
      value: { createObjectURL, revokeObjectURL: jest.fn() },
    });
    renderPage();

    act(() => buttonByText('Download .env.local').click());
    expect(mockPendingDevExportOnSuccess).not.toBeNull();

    // Dev inventory refetches and drops `/workloads/web` before the export response arrives.
    mockDevSecrets = [{ folder: '/shared', key: 'SHARED_KEY', version: 1, updatedAt: null }];
    act(() => {
      root?.render(createElement(Page));
    });

    act(() => {
      mockPendingDevExportOnSuccess?.(
        {
          folders: [
            { folder: '/shared', entries: [{ key: 'SHARED_KEY', value: 's' }] },
            { folder: '/workloads/web', entries: [{ key: 'WEB_KEY', value: 'w' }] },
          ],
        },
        mockPendingDevExportVariables
      );
    });

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    const alerts = Array.from(container.querySelectorAll('[role="alert"]'))
      .map(el => el.textContent ?? '')
      .join('\n');
    expect(alerts).toContain(
      'Dev folders changed while exporting — click Download .env.local again.'
    );
  });

  it('gives dev export its own incomplete-visibility guidance', () => {
    mockDevSecrets = [{ folder: '/shared', key: 'ONLY_KEY', version: 1, updatedAt: null }];
    mockMutationErrors.devExport = 'incomplete_visibility';
    renderPage();
    act(() => buttonByText('Download .env.local').click());
    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining('refused this dev export'));
    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining('download again'));
    expect(mockToastError).not.toHaveBeenCalledWith(
      expect.stringContaining('submit a new production change request')
    );
  });

  it('shows dev inventory error with Retry, no empty state, and no inferred create', () => {
    mockDevListError = 'boom';
    renderPage();
    expect(container.textContent).toContain('Failed to load: boom');
    expect(container.textContent).not.toContain('No dev secrets yet.');
    act(() => buttonByText('Retry').click());
    expect(mockRefetch).toHaveBeenCalled();
    typeInto(inputByLabel('Key'), 'SOME_KEY');
    typeIntoTextarea(textareaByLabel('Value'), 'some-value');
    expect(buttonByText('Create / update').disabled).toBe(true);
  });

  it('shows dev inventory loading instead of the table or empty state', () => {
    mockDevListLoading = true;
    mockDevSecrets = [{ folder: '/shared', key: 'ONLY_KEY', version: 1, updatedAt: null }];
    renderPage();
    expect(container.textContent).toContain('Loading dev secrets…');
    expect(container.textContent).not.toContain('ONLY_KEY');
    expect(container.textContent).not.toContain('No dev secrets yet.');
  });

  it('shows production inventory error with Retry and no empty state', () => {
    mockProdListError = 'boom';
    renderPage();
    goProduction();
    const section = sectionByHeading('Production inventory (metadata only — no reveal)');
    expect(section.textContent).toContain('Failed to load: boom');
    expect(section.textContent).not.toContain('No production secrets yet.');
    act(() => buttonByText('Retry').click());
    expect(mockRefetch).toHaveBeenCalled();
  });

  it('clears the prod blind-write draft and the dev reveal when permission is lost', () => {
    mockPermissions.isSuperadmin = true;
    mockRequests = [approvedRequest('33333333-3333-4333-8333-333333333333', 'FIRST_KEY')];
    mockDevSecrets = [{ folder: '/workloads/web', key: 'REVEAL_KEY', version: 1, updatedAt: null }];
    mockDevReadResult = 'revealed-value';
    renderPage();
    act(() => buttonByText('Reveal').click());
    expect(container.textContent).toContain('revealed-value');

    mockPermissions.isSuperadmin = false;
    renderPage();
    expect(container.textContent).not.toContain('revealed-value');

    goProduction();
    enterSecretValueForKey('FIRST_KEY');
    typeIntoTextarea(textareaByLabel('Secret value'), 'typed-prod-secret');
    mockPermissions.resolved = false;
    renderPage();
    expect(() => textareaByLabel('Secret value')).toThrow();
  });

  it('labels a revealed dev secret and clears it after a matching write', () => {
    mockDevSecrets = [{ folder: '/workloads/web', key: 'REVEAL_KEY', version: 1, updatedAt: null }];
    mockDevReadResult = 'revealed-value';
    renderPage();
    act(() => buttonByText('Reveal').click());
    expect(container.textContent).toContain('/workloads/web/REVEAL_KEY');
    expect(container.textContent).toContain('revealed-value');

    act(() => buttonByText('Edit').click());
    typeIntoTextarea(textareaByLabel('Value'), 'replacement-value');
    submitFormContaining('Create / update');
    expect(container.textContent).not.toContain('revealed-value');
  });

  it.each(['peer sign-out', 'viewer change', 'session change'] as const)(
    'clears revealed plaintext and discards a pending export on %s',
    transition => {
      mockDevSecrets = [{ folder: '/shared', key: 'PRIVATE_KEY', version: 1, updatedAt: null }];
      mockDevReadResult = 'revealed-plaintext';
      mockDeferDevExport = true;
      const createObjectURL = jest.fn(() => 'blob:retired-export');
      // A replacement session arrives through bundled viewer answers, which leave
      // `viewerAttempt` null; starting from null ensures the session token alone
      // drives the retirement.
      if (transition === 'session change') mockBrowserViewerAttempt = null;
      const originalURL = Object.getOwnPropertyDescriptor(globalThis, 'URL');
      Object.defineProperty(globalThis, 'URL', {
        configurable: true,
        value: { createObjectURL, revokeObjectURL: jest.fn() },
      });
      try {
        renderPage();
        act(() => buttonByText('Reveal').click());
        expect(container.textContent).toContain('revealed-plaintext');
        act(() => buttonByText('Download .env.local').click());
        expect(mockPendingDevExportOnSuccess).not.toBeNull();
        mockResetDevRead.mockClear();
        mockResetDevExport.mockClear();

        if (transition === 'peer sign-out') {
          const reload = jest.fn();
          Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...window.location, reload },
          });
          const event = new Event('storage');
          Object.defineProperties(event, {
            key: { value: 'nextauth.message' },
            newValue: { value: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }) },
          });
          act(() => {
            window.dispatchEvent(event);
          });
          expect(reload).toHaveBeenCalledTimes(1);
        } else {
          if (transition === 'viewer change') {
            mockBrowserUserId = 'admin-two';
          } else {
            mockBrowserViewerSession = 'session-two';
          }
          renderPage();
        }

        expect(container.textContent).not.toContain('revealed-plaintext');
        expect(mockResetDevRead).toHaveBeenCalledTimes(1);
        expect(mockResetDevExport).toHaveBeenCalledTimes(1);
        act(() => {
          mockPendingDevExportOnSuccess?.(
            { folders: [{ folder: '/shared', entries: [{ key: 'PRIVATE_KEY', value: 'late' }] }] },
            mockPendingDevExportVariables
          );
        });
        expect(createObjectURL).not.toHaveBeenCalled();
      } finally {
        if (originalURL) Object.defineProperty(globalThis, 'URL', originalURL);
      }
    }
  );

  it('does not reveal a response that lands after the viewer changes', () => {
    mockDevSecrets = [{ folder: '/shared', key: 'PRIVATE_KEY', version: 1, updatedAt: null }];
    renderPage();
    mockDeferDevRead = true;
    act(() => buttonByText('Reveal').click());
    expect(mockPendingDevReadOnSuccess).not.toBeNull();

    mockBrowserUserId = 'admin-two';
    renderPage();
    act(() => {
      mockPendingDevReadOnSuccess?.(
        { value: 'late-plaintext', version: 1 },
        mockPendingDevReadVariables
      );
    });

    expect(container.textContent).not.toContain('late-plaintext');
  });

  it('disables overlapping Reveal actions while a reveal is pending', () => {
    mockDevSecrets = [{ folder: '/shared', key: 'ONLY_KEY', version: 1, updatedAt: null }];
    mockDeferDevRead = true;
    renderPage();
    expect(buttonByText('Reveal').disabled).toBe(true);
  });

  it('accepts only the current reveal selection when an older read lands late', () => {
    mockDevSecrets = [
      { folder: '/shared', key: 'FIRST_KEY', version: 1, updatedAt: null },
      { folder: '/workloads/web', key: 'SECOND_KEY', version: 1, updatedAt: null },
    ];
    renderPage();
    const revealButtons = () =>
      Array.from(container.querySelectorAll('button')).filter(
        candidate => candidate.textContent?.trim() === 'Reveal'
      );

    mockDeferDevRead = true;
    act(() => revealButtons()[0]?.click());
    const staleReveal = mockPendingDevReadOnSuccess;
    expect(staleReveal).not.toBeNull();

    mockDeferDevRead = false;
    mockDevReadResult = 'second-value';
    act(() => revealButtons()[1]?.click());
    expect(container.textContent).toContain('/workloads/web/SECOND_KEY');
    expect(container.textContent).toContain('second-value');

    act(() => staleReveal?.({ value: 'first-value', version: 1 }, mockPendingDevReadVariables));
    expect(container.textContent).not.toContain('first-value');
    expect(container.textContent).toContain('second-value');
  });

  it('does not mount DEV inventory for a production deep link', () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { hash: '', search: '?tab=production', pathname: '/admin/secrets' },
    });
    renderPage();
    expect(container.textContent).toContain('Request a production change');
    expect(mockDevListCalls).toBe(0);
  });

  it('loads more active requests without sending direction, disables while refreshing, and uses cancelRefetch:false', async () => {
    mockRequestsActiveHasMore = true;
    mockRequestsActiveCursor = 'cursor-1';
    mockRequestsFetching = false;
    mockRequests = [
      pendingRequest({
        id: '77777777-7777-4777-8777-777777777777',
        key: 'EXECUTED_KEY',
        status: 'executed',
        operation: 'update',
      }),
    ];
    renderPage();
    goProduction();
    expect(sectionByHeading('Pending approvals').textContent).not.toContain('EXECUTED_KEY');
    expect(sectionByHeading('Audit history').textContent).toContain('EXECUTED_KEY');

    // Verify wire compatibility: page 1 sends {} and page 2 sends { activeCursor } only with signal.
    const abortController = new AbortController();
    await mockLastInfiniteOptions?.queryFn?.({
      pageParam: undefined,
      signal: abortController.signal,
    });
    await mockLastInfiniteOptions?.queryFn?.({
      pageParam: 'cursor-1',
      signal: abortController.signal,
    });
    expect(mockRawListRequestsQuery.mock.calls).toEqual([
      [{}, { signal: abortController.signal }],
      [{ activeCursor: 'cursor-1' }, { signal: abortController.signal }],
    ]);

    act(() => buttonByText('Load more active requests').click());
    expect(mockFetchNextPage).toHaveBeenCalledWith({ cancelRefetch: false });

    // While a post-mutation refresh is in flight, Load more stays disabled.
    mockRequestsFetching = true;
    renderPage();
    goProduction();
    expect(buttonByText('Load more active requests').disabled).toBe(true);
    mockRequestsFetching = false;
  });

  it('invalidates an in-flight dev reveal when a matching write succeeds first', () => {
    mockDevSecrets = [{ folder: '/workloads/web', key: 'RACE_KEY', version: 1, updatedAt: null }];
    renderPage();
    mockDeferDevRead = true;
    act(() => buttonByText('Reveal').click());
    const staleReveal = mockPendingDevReadOnSuccess;
    expect(staleReveal).not.toBeNull();

    act(() => buttonByText('Edit').click());
    typeIntoTextarea(textareaByLabel('Value'), 'fresh-value');
    submitFormContaining('Create / update');

    act(() => staleReveal?.({ value: 'stale-old-value', version: 1 }, mockPendingDevReadVariables));
    expect(container.textContent).not.toContain('stale-old-value');
  });

  it('still resolves and renders a tab when history.replaceState throws on mount', () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { hash: '', search: '?tab=production', pathname: '/admin/secrets' },
    });
    const previousHistory = Object.getOwnPropertyDescriptor(window, 'history');
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: {
        replaceState: () => {
          throw new Error('SecurityError');
        },
      },
    });
    mockReauthFromSearch = true;
    try {
      renderPage();
      expect(container.textContent).toContain('Request a production change');
    } finally {
      mockReauthFromSearch = false;
      if (previousHistory !== undefined) {
        Object.defineProperty(window, 'history', previousHistory);
      } else {
        delete (window as unknown as Record<string, unknown>).history;
      }
    }
  });

  it('disables approval challenge buttons while a challenge is pending', () => {
    mockPermissions.isSuperadmin = true;
    mockApprovalChallengePending = true;
    mockRequests = [
      pendingRequest({
        id: '88888888-8888-4888-8888-888888888888',
        key: 'CHALLENGE_KEY',
        requesterSub: 'sub-other',
      }),
    ];
    renderPage();
    goProduction();
    expect(buttonByText('Approve (super-admin)').disabled).toBe(true);
    expect(buttonByText('Reject').disabled).toBe(true);
  });
});
