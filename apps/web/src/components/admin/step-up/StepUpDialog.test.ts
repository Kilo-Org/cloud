import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    stepUp: { getStatus: { queryOptions: () => ({ queryKey: ['step-up-status'] }) } },
  }),
}));
const mockStatus: {
  enrolled: boolean;
  utsStepUp: { issuer: string; sessionId: string } | null;
} = { enrolled: true, utsStepUp: null };
const mockRefetchStatus = jest.fn(async () => ({}));
const mockSetQueryData = jest.fn();
const mockCancelQueries = jest.fn(async (_filters?: unknown) => undefined);
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: {
      enrolled: mockStatus.enrolled,
      passkeyCount: mockStatus.enrolled ? 1 : 0,
      sessionBound: true,
      status: { status: 'required' },
      utsStepUp: mockStatus.utsStepUp,
    },
    queryKey: ['step-up-status'],
    isSuccess: true,
    isLoading: false,
    refetch: mockRefetchStatus,
  }),
  useQueryClient: () => ({ setQueryData: mockSetQueryData, cancelQueries: mockCancelQueries }),
}));
jest.mock('@simplewebauthn/browser', () => ({
  startAuthentication: jest.fn(),
  startRegistration: jest.fn(),
}));
jest.mock('./StepUpSignInAgainButton', () => ({
  StepUpSignInAgainButton: (props: { revokeAllBrowsers?: boolean; size?: string }) =>
    React.createElement(
      'button',
      {
        'data-revoke-all-browsers': String(props?.revokeAllBrowsers ?? 'default'),
        'data-size': props?.size ?? '',
      },
      'Sign out and sign in again'
    ),
  resolveStepUpCallbackPath: () => '/admin',
}));
let mockDialogCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;
jest.mock('@/components/ui/dialog', () => {
  const Context = React.createContext<{ open: boolean } | null>(null);
  function Dialog({ open, children }: any) {
    return React.createElement(Context.Provider, { value: { open } }, children);
  }
  function DialogContent({ children, onCloseAutoFocus }: any) {
    mockDialogCloseAutoFocus = onCloseAutoFocus;
    const context = React.useContext(Context);
    if (!context?.open) return null;
    return React.createElement('div', { role: 'dialog' }, children);
  }
  const block = (tag: string) =>
    function Block({ children, ...props }: any) {
      return React.createElement(tag, props, children);
    };
  return {
    Dialog,
    DialogContent,
    DialogDescription: block('p'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
  };
});

import type { StepUpDialog as StepUpDialogComponent } from './StepUpDialog';

const simpleWebAuthn = jest.requireMock('@simplewebauthn/browser') as {
  startAuthentication: jest.Mock<(...args: unknown[]) => Promise<unknown>>;
  startRegistration: jest.Mock<(...args: unknown[]) => Promise<unknown>>;
};
const mockStartAuthentication = simpleWebAuthn.startAuthentication;
const mockStartRegistration = simpleWebAuthn.startRegistration;
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();
let mockPathname = '/admin/users';
jest.mock('next/navigation', () => ({ usePathname: () => mockPathname }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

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
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'Node',
    'Element',
    'Text',
    'Event',
  ]) {
    previous.set(name, globals[name]);
    globals[name] = name === 'window' ? window : name === 'document' ? document : window[name];
  }
  const container = (document as any).getElementById('root') as HTMLElement;
  return {
    container,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

let StepUpDialog!: typeof StepUpDialogComponent;
let mounted: { container: HTMLElement; root: Root; cleanup: () => void } | undefined;
const onVerified = jest.fn();
const onCancel = jest.fn();

function mount(
  requirement: Parameters<typeof StepUpDialogComponent>[0]['requirement'] = {
    code: 'MFA_REQUIRED',
  }
) {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(
      createElement(StepUpDialog, {
        open: true,
        requirement,
        onVerified,
        onCancel,
      })
    );
  });
  mounted = { ...dom, root };
}

function button(text: string): HTMLButtonElement | undefined {
  return Array.from(mounted!.container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

/**
 * The React props of a rendered element. React's change and submit events do
 * not fire through linkedom, so the tests call the handlers React attached.
 */
function reactProps(element: Element): Record<string, any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

function typeCode(code: string) {
  const input = mounted!.container.querySelector('input')!;
  act(() => {
    reactProps(input).onChange({ target: { value: code } });
  });
}

function submitCodeForm() {
  const form = mounted!.container.querySelector('form')!;
  act(() => {
    reactProps(form).onSubmit({ preventDefault: () => {} });
  });
}

function requestBody(call: number): unknown {
  const init = mockFetch.mock.calls[call]?.[1] as { body: string };
  return JSON.parse(init.body);
}

beforeAll(async () => {
  ({ StepUpDialog } = await import('./StepUpDialog'));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDialogCloseAutoFocus = undefined;
  mockStatus.enrolled = true;
  mockStatus.utsStepUp = null;
  mockFetch.mockReset();
  mockPathname = '/admin/users';
  (globalThis as { fetch: unknown }).fetch = mockFetch;
});

afterEach(async () => {
  if (mounted) {
    await act(async () => {
      mounted!.root.unmount();
    });
    mounted.cleanup();
    mounted = undefined;
  }
});

describe('StepUpDialog', () => {
  it('restores focus to the invoking control when the dialog closes', () => {
    const dom = installDom();
    const opener = dom.container.ownerDocument.createElement('button');
    opener.textContent = 'Open step-up';
    dom.container.ownerDocument.body.appendChild(opener);
    Object.defineProperty(dom.container.ownerDocument, 'activeElement', {
      configurable: true,
      get: () => opener,
    });
    let root!: Root;
    act(() => {
      root = createRoot(dom.container);
      root.render(
        createElement(StepUpDialog, {
          open: true,
          requirement: { code: 'MFA_REQUIRED' },
          onVerified,
          onCancel,
        })
      );
    });
    mounted = { ...dom, root };
    const focusSpy = jest.spyOn(opener, 'focus');
    const preventDefault = jest.fn();

    expect(mockDialogCloseAutoFocus).toBeDefined();
    act(() => {
      mockDialogCloseAutoFocus?.({ preventDefault });
    });

    expect(preventDefault).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled();
  });

  it('focuses a role=alert message when the passkey sheet is cancelled', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ challengeId: 'c', options: { challenge: 'c' } }),
    });
    mockStartAuthentication.mockRejectedValue(
      Object.assign(new Error('dismissed'), { name: 'NotAllowedError' })
    );
    mount();
    const focusSpy = jest.spyOn(
      (mounted!.container.ownerDocument.defaultView as any).HTMLElement.prototype,
      'focus'
    );

    act(() => button('Verify with passkey')?.click());
    await flush();

    const alert = mounted!.container.querySelector('[role="alert"]') as HTMLElement | null;
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('cancelled');
    expect(alert?.getAttribute('tabindex')).toBe('-1');
    expect(focusSpy).toHaveBeenCalled();
    expect(focusSpy.mock.instances).toContain(alert);
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('offers sign-in again when in-dialog enrollment needs reauthentication', async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'NOT_ENROLLED' }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'REAUTH_REQUIRED' }),
      });
    mount();

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(requestBody(1)).toEqual({ action: 'send_code' });
    expect(button('Sign out and sign in again')).toBeDefined();
    expect(button('Sign out and sign in again')?.getAttribute('data-revoke-all-browsers')).toBe(
      'default'
    );
    expect(mounted!.container.textContent).toContain('Sign in again before adding a passkey');
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('passes revokeAllBrowsers=true for SESSION_UNBOUND security recovery and false for routine REAUTH_REQUIRED', async () => {
    mount({ code: 'SESSION_UNBOUND' });
    await flush();
    expect(button('Sign out and sign in again')?.getAttribute('data-revoke-all-browsers')).toBe(
      'true'
    );

    act(() => mounted?.root.unmount());
    mounted?.cleanup();
    mounted = undefined;

    mount({ code: 'REAUTH_REQUIRED' });
    await flush();
    expect(button('Sign out and sign in again')?.getAttribute('data-revoke-all-browsers')).toBe(
      'false'
    );
  });

  it('turns a session-unbound verification refusal into the sign-in-again recovery', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ challengeId: 'c', options: { challenge: 'c' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'SESSION_UNBOUND' }),
      });
    mockStartAuthentication.mockResolvedValue({ id: 'assertion' });
    mount();

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(mounted!.container.querySelector('[role="alert"]')?.textContent).toContain(
      'This session can no longer be verified.'
    );
    expect(button('Sign out and sign in again')?.getAttribute('data-revoke-all-browsers')).toBe(
      'true'
    );
    expect(button('Verify with passkey')).toBeUndefined();
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('tells an off-network admin to connect to WARP', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'ADMIN_NETWORK_DENIED' }),
    });
    mount();

    act(() => button('Verify with passkey')?.click());
    await flush();

    const alert = mounted!.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Connect to Cloudflare WARP');
    expect(mockStartAuthentication).not.toHaveBeenCalled();
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('adds a passkey with the emailed code, then verifies with it', async () => {
    mockStatus.enrolled = false;
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          emailCodeId: 'email-code-1',
          expiresInSeconds: 600,
          email: 'admin@example.com',
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ challengeId: 'r', options: {} }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ credentialId: 'credential' }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ challengeId: 's', options: { challenge: 's' } }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ verified: true }) });
    mockStartRegistration.mockResolvedValue({ id: 'new-credential' });
    mockStartAuthentication.mockResolvedValue({ id: 'assertion' });
    mount();

    act(() => button('Add a passkey')?.click());
    await flush();
    expect(mounted!.container.textContent).toContain('admin@example.com');
    expect(onVerified).not.toHaveBeenCalled();

    typeCode('123456');
    submitCodeForm();
    await flush();
    await flush();

    expect(requestBody(1)).toEqual({
      action: 'options',
      emailCode: { emailCodeId: 'email-code-1', code: '123456' },
    });
    expect(requestBody(2)).toMatchObject({
      action: 'verify',
      emailCode: { emailCodeId: 'email-code-1', code: '123456' },
    });
    expect(mockStartRegistration).toHaveBeenCalledTimes(1);
    expect(mockStartAuthentication).toHaveBeenCalledTimes(1);
    expect(onVerified).toHaveBeenCalledTimes(1);
  });

  it('publishes the enrolled state to the status cache instead of refetching after the passkey is added', async () => {
    mockStatus.enrolled = false;
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          emailCodeId: 'email-code-1',
          expiresInSeconds: 600,
          email: 'admin@example.com',
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ challengeId: 'r', options: {} }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ credentialId: 'credential' }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ challengeId: 's', options: { challenge: 's' } }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ verified: true }) });
    mockStartRegistration.mockResolvedValue({ id: 'new-credential' });
    mockStartAuthentication.mockResolvedValue({ id: 'assertion' });
    mount();

    act(() => button('Add a passkey')?.click());
    await flush();
    typeCode('123456');
    submitCodeForm();
    await flush();
    await flush();

    expect(mockRefetchStatus).not.toHaveBeenCalled();
    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['step-up-status'] });
    expect(mockSetQueryData).toHaveBeenCalledWith(['step-up-status'], expect.any(Function));
    const updater = mockSetQueryData.mock.calls[0]?.[1];
    expect(typeof updater).toBe('function');
    if (typeof updater === 'function') {
      expect(updater({ enrolled: false, passkeyCount: 0 })).toMatchObject({
        enrolled: true,
        passkeyCount: 1,
      });
    }
    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(onVerified).toHaveBeenCalledTimes(1);
  });

  it('keeps the enrolled state published at registration when verification is cancelled and a delayed pre-enrollment status arrives', async () => {
    mockStatus.enrolled = false;
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          emailCodeId: 'email-code-1',
          expiresInSeconds: 600,
          email: 'admin@example.com',
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ challengeId: 'r', options: {} }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ credentialId: 'credential' }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ challengeId: 's', options: { challenge: 's' } }),
      });
    mockStartRegistration.mockResolvedValue({ id: 'new-credential' });
    mockStartAuthentication.mockRejectedValue(
      Object.assign(new Error('dismissed'), { name: 'NotAllowedError' })
    );
    mount();

    act(() => button('Add a passkey')?.click());
    await flush();
    typeCode('123456');
    submitCodeForm();
    await flush();
    await flush();

    // Registration completed and published the enrolled fact; the verification that followed
    // was cancelled, so nothing is verified yet.
    expect(onVerified).not.toHaveBeenCalled();
    expect(mounted!.container.querySelector('[role="alert"]')?.textContent).toContain('cancelled');
    // The in-flight status fetch was cancelled before the publish, so its delayed
    // pre-enrollment response cannot land afterwards and overwrite enrolled/passkeyCount.
    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['step-up-status'] });
    const cancelOrder = mockCancelQueries.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER;
    const publishOrder = mockSetQueryData.mock.invocationCallOrder[0] ?? 0;
    expect(cancelOrder).toBeLessThan(publishOrder);
    // The publish is a functional updater over the cache's current value rather than a
    // snapshot: applied to the enrolled cache it preserves the fact, and applied to a
    // pre-enrollment value it still records enrollment instead of the stale snapshot.
    const updater = mockSetQueryData.mock.calls[0]?.[1];
    expect(typeof updater).toBe('function');
    if (typeof updater === 'function') {
      expect(updater({ enrolled: true, passkeyCount: 1 })).toMatchObject({
        enrolled: true,
        passkeyCount: 1,
      });
      expect(updater({ enrolled: false, passkeyCount: 0 })).toMatchObject({
        enrolled: true,
        passkeyCount: 1,
      });
      expect(updater(undefined)).toBeUndefined();
    }
  });

  it('verifies once and reports success', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ challengeId: 'c', options: { challenge: 'c' } }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ verified: true }) });
    mockStartAuthentication.mockResolvedValue({ id: 'assertion' });
    mount();

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('redirects session-class step-up on UTS-backed admin pages directly to UTS passkey step-up', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/read-proxy', search: '', assign },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fread-proxy&session_id=${sessionId}`
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('redirects session-class step-up on /admin/signing-keys directly to UTS passkey step-up', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/signing-keys', search: '', assign },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fsigning-keys&session_id=${sessionId}`
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('redirects session-class step-up on /admin/secrets with query directly to UTS passkey step-up', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/secrets', search: '?tab=production', assign },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fsecrets%3Ftab%3Dproduction&session_id=${sessionId}`
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('still redirects to UTS on UTS-backed pages when the query fails return-path sanitization', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        pathname: '/admin/read-proxy',
        search: '?source=https://example.test&email=alice@example.com',
        assign,
      },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fread-proxy&session_id=${sessionId}`
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps local WebAuthn verification for session-class step-up on ordinary admin pages even on a UTS browser session', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ challengeId: 'c', options: { challenge: 'c' } }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ verified: true }) });
    mockStartAuthentication.mockResolvedValue({ id: 'assertion' });
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/users', search: '?q=test', assign },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(assign).not.toHaveBeenCalled();
    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('offers a UTS passkey fallback on ordinary admin pages after local WebAuthn fails', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ challengeId: 'c', options: { challenge: 'c' } }),
    });
    const cancelled = new Error('cancelled');
    cancelled.name = 'NotAllowedError';
    mockStartAuthentication.mockRejectedValueOnce(cancelled);
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/users', search: '', assign },
    });

    expect(button('Verify with UTS passkey')).toBeUndefined();

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(assign).not.toHaveBeenCalled();
    expect(button('Verify with UTS passkey')).toBeDefined();

    act(() => button('Verify with UTS passkey')?.click());
    await flush();

    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fusers&session_id=${sessionId}`
    );
  });

  it('hides the UTS fallback when the route becomes a UTS step-up path without remounting', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ challengeId: 'c', options: { challenge: 'c' } }),
    });
    const cancelled = new Error('cancelled');
    cancelled.name = 'NotAllowedError';
    mockStartAuthentication.mockRejectedValueOnce(cancelled);
    const requirement = { code: 'MFA_REQUIRED' as const, actionClass: 'platform_read' as const };
    mount(requirement);
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/users', search: '', assign },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();
    expect(button('Verify with UTS passkey')).toBeDefined();

    mockPathname = '/admin/secrets';
    act(() => {
      mounted!.root.render(
        createElement(StepUpDialog, {
          open: true,
          requirement,
          onVerified,
          onCancel,
        })
      );
    });

    expect(button('Verify with UTS passkey')).toBeUndefined();
  });

  it('offers the UTS fallback instead of auto-starting enrollment when local step-up returns NOT_ENROLLED on a UTS session', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'NOT_ENROLLED' }),
    });
    mockSetQueryData.mockImplementationOnce((_key, updater) => {
      if (typeof updater === 'function') {
        const next = updater({ enrolled: mockStatus.enrolled, passkeyCount: 1 }) as
          | { enrolled?: boolean }
          | undefined;
        mockStatus.enrolled = Boolean(next?.enrolled);
      }
    });
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/users', search: '', assign },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();
    await flush();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['step-up-status'] });
    const cancelOrder = mockCancelQueries.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER;
    const publishOrder = mockSetQueryData.mock.invocationCallOrder[0] ?? 0;
    expect(cancelOrder).toBeLessThan(publishOrder);
    expect(mounted!.container.querySelector('[role="alert"]')?.textContent).toContain(
      'No passkey is enrolled'
    );
    expect(button('Add a passkey')).toBeDefined();
    expect(button('Verify with existing passkey')).toBeDefined();

    act(() => button('Verify with existing passkey')?.click());
    await flush();

    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fusers&session_id=${sessionId}`
    );
  });

  it('still redirects to UTS when an unenrolled admin clicks Verify with existing passkey on an ordinary admin page', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockStatus.enrolled = false;
    mockStatus.utsStepUp = { issuer: 'https://uts.kiloapps.io', sessionId };
    mount({ code: 'MFA_REQUIRED', actionClass: 'platform_read' });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/users', search: '', assign },
    });

    act(() => button('Verify with existing passkey')?.click());
    await flush();

    expect(assign).toHaveBeenCalledWith(
      `https://uts.kiloapps.io/signin/passkey/step-up?return_to=%2Fadmin%2Fusers&session_id=${sessionId}`
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps local WebAuthn verification for operation-class step-up even on a UTS-backed admin page', async () => {
    mockStatus.utsStepUp = {
      issuer: 'https://uts.kiloapps.io',
      sessionId: '11111111-1111-4111-8111-111111111111',
    };
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ challengeId: 'c', options: { challenge: 'c' } }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ verified: true }) });
    mockStartAuthentication.mockResolvedValue({ id: 'assertion' });
    mount({
      code: 'MFA_REQUIRED',
      actionClass: 'support_write',
      binding: {
        actionClass: 'support_write',
        surface: 'trpc',
        route: 'admin.addCredit',
        method: 'mutation',
        targetKind: 'organization',
        targetId: 'org-1',
      },
    });
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { pathname: '/admin/read-proxy', search: '', assign },
    });

    act(() => button('Verify with passkey')?.click());
    await flush();

    expect(assign).not.toHaveBeenCalled();
    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
