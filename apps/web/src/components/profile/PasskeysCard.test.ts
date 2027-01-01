import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PasskeysCard as PasskeysCardComponent } from './PasskeysCard';
import { button, installDom } from './profile-test-helpers';

let mockDefaultPasskeyName = 'Passkey';

jest.mock('@kilocode/uts-contracts', () => ({
  ...(jest.requireActual('@kilocode/uts-contracts') as Record<string, unknown>),
  get DEFAULT_PASSKEY_NAME() {
    return mockDefaultPasskeyName;
  },
}));

const mockDeletePasskey = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
  success: true,
}));
const mockRenamePasskey = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
  success: true,
}));
const mockRefetch = jest.fn<() => Promise<unknown>>(async () => ({}));
const mockBrowserSupportsWebAuthn = jest.fn<() => boolean>(() => true);
const mockStartRegistration = jest.fn<() => Promise<unknown>>(async () => ({}));
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueryResult: {
  data: { passkeys: unknown[] } | undefined;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
} = {
  data: undefined,
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: mockRefetch,
};

const mockGetPasskeysQueryOptions = jest.fn(
  (_input: unknown, options: Record<string, unknown> = {}) => ({
    queryKey: ['passkeys'],
    ...options,
  })
);

const mockTrpc = {
  user: {
    getPasskeys: { queryOptions: mockGetPasskeysQueryOptions },
    renamePasskey: {
      mutationOptions: (options: Record<string, unknown>) => ({
        ...options,
        mutationFn: mockRenamePasskey,
      }),
    },
    deletePasskey: {
      mutationOptions: (options: Record<string, unknown>) => ({
        ...options,
        mutationFn: mockDeletePasskey,
      }),
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => mockBrowserSupportsWebAuthn(),
  startRegistration: () => mockStartRegistration(),
}));

jest.mock('next/navigation', () => ({
  usePathname: () => '/connected-accounts',
}));

jest.mock('@tanstack/react-query', () => {
  function useMutation(options: any) {
    const [isPending, setIsPending] = React.useState(false);
    const mutate = (variables: unknown) => {
      setIsPending(true);
      Promise.resolve()
        .then(() => options.mutationFn(variables))
        .then(
          (data: unknown) => {
            setIsPending(false);
            options.onSuccess?.(data);
          },
          (error: unknown) => {
            setIsPending(false);
            options.onError?.(error);
          }
        );
    };
    return { isPending, mutate };
  }

  return { useMutation, useQuery: () => mockQueryResult };
});

// The real Radix dialog cannot run in the node test harness; this keeps the
// open/close contract the card relies on.
jest.mock('@/components/ui/dialog', () => {
  const Context = React.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  } | null>(null);

  function Dialog({ open, onOpenChange, children }: any) {
    React.useEffect(() => {
      if (!open) return;
      const onKeyDown = (event: Event) => {
        if ((event as KeyboardEvent).key === 'Escape') onOpenChange(false);
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }, [open, onOpenChange]);
    return React.createElement(Context.Provider, { value: { open, onOpenChange } }, children);
  }

  function DialogContent({ children, onCloseAutoFocus }: any) {
    const context = React.useContext(Context);
    const contentRef = React.useRef<HTMLDivElement>(null);
    const callbackRef = React.useRef(onCloseAutoFocus);
    callbackRef.current = onCloseAutoFocus;
    const wasOpenRef = React.useRef(false);
    React.useEffect(() => {
      const isOpen = context?.open ?? false;
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = isOpen;
      if (!wasOpen && isOpen) {
        contentRef.current?.focus?.();
      } else if (wasOpen && !isOpen) {
        const event = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        };
        callbackRef.current?.(event);
      }
    });
    if (!context?.open) return null;
    return React.createElement('div', { role: 'dialog', tabIndex: -1, ref: contentRef }, children);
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

let PasskeysCard!: typeof PasskeysCardComponent;

function mountCard(
  props: {
    showAdminStepUpNote?: boolean;
    sessionRef?: string | null;
    pathname?: string;
  } = {}
): {
  container: HTMLElement;
  root: Root;
  cleanup: () => void;
} {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(createElement(PasskeysCard, props));
  });
  return {
    container: dom.container,
    root,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

function hasButton(container: ParentNode, text: string): boolean {
  return Array.from(container.querySelectorAll('button')).some(
    candidate => candidate.textContent?.trim() === text
  );
}

function spyFocus(element: HTMLElement) {
  const focus = jest.fn();
  Object.defineProperty(element, 'focus', { configurable: true, value: focus });
  return focus;
}

/** The inline failure notices currently rendered, by their text. */
function alerts(container: ParentNode): string[] {
  return Array.from(container.querySelectorAll('[role="alert"]')).map(
    node => node.textContent?.trim() ?? ''
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Lets every pending fetch and state update of the add flow settle. */
async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function dialog(): HTMLElement | null {
  return mounted!.container.querySelector('[role="dialog"]');
}

function accessibleName(element: Element): string {
  const ariaLabel = element.getAttribute('aria-label')?.trim();
  if (ariaLabel) return ariaLabel;

  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) {
    const name = labelledBy
      .split(/\s+/)
      .map(id => document.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' ');
    if (name) return name;
  }

  const id = element.getAttribute('id');
  if (id) {
    const labels = Array.from(document.querySelectorAll('label')).filter(
      label => label.getAttribute('for') === id
    );
    const name = labels
      .map(label => label.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' ');
    if (name) return name;
  }

  return '';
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
  const input = dialog()!.querySelector('input')!;
  act(() => {
    reactProps(input).onChange({ target: { value: code } });
  });
}

function submitCode() {
  const form = dialog()!.querySelector('form')!;
  act(() => {
    reactProps(form).onSubmit({ preventDefault: () => {} });
  });
}

function requestBody(call: number): unknown {
  const init = mockFetch.mock.calls[call]?.[1] as { body: string };
  return JSON.parse(init.body);
}

const SENT = {
  ok: true,
  json: async () => ({
    emailCodeId: 'email-code-1',
    expiresInSeconds: 600,
    email: 'person@example.com',
  }),
};
const OPTIONS = { ok: true, json: async () => ({ challengeId: 'c', options: {} }) };

function refused(status: number, body: Record<string, unknown>) {
  return { ok: false, status, json: async () => body };
}

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Work laptop',
  created_at: '2026-04-29T01:16:12.945Z',
  last_used_at: null,
  device_type: 'singleDevice',
  backed_up: false,
};

let mounted: { container: HTMLElement; root: Root; cleanup: () => void } | undefined;

beforeAll(async () => {
  ({ PasskeysCard } = await import('./PasskeysCard'));
});

beforeEach(() => {
  mockQueryResult.data = undefined;
  mockQueryResult.isPending = false;
  mockQueryResult.isError = false;
  mockQueryResult.isFetching = false;
  mockBrowserSupportsWebAuthn.mockReturnValue(true);
  mockStartRegistration.mockResolvedValue({ id: 'new-credential' });
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({ ok: true, json: async () => ({ challengeId: 'c', options: {} }) });
  (globalThis as { fetch: unknown }).fetch = mockFetch;
  mockDeletePasskey.mockResolvedValue({ success: true });
  mockRenamePasskey.mockResolvedValue({ success: true });
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  jest.clearAllMocks();
});

describe('PasskeysCard', () => {
  it('reads passkeys unbatched with the bounded transient retry policy', () => {
    mockQueryResult.data = { passkeys: [] };
    mounted = mountCard();

    expect(mockGetPasskeysQueryOptions).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        trpc: { context: { skipBatch: true } },
        retry: expect.any(Function),
        retryDelay: expect.any(Function),
      })
    );
  });

  it('reserves the list height with a skeleton while a pending query has not fetched yet', () => {
    mockQueryResult.isPending = true;
    mounted = mountCard();

    expect(mounted.container.querySelector('[role="status"]')).not.toBeNull();
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(0);
    expect(hasButton(mounted.container, 'Add a passkey')).toBe(false);
  });

  it('offers the add control when there are no passkeys yet', () => {
    mockQueryResult.data = { passkeys: [] };
    mounted = mountCard();

    expect(mounted.container.textContent).toContain('No passkeys yet');
    expect(hasButton(mounted.container, 'Add a passkey')).toBe(true);
  });

  it('lists a passkey with its name and the date it was added', () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();

    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(mounted.container.textContent).toContain('Work laptop');
    expect(mounted.container.textContent).toContain('Added Apr 29, 2026');
    expect(hasButton(mounted.container, 'Rename')).toBe(true);
    expect(hasButton(mounted.container, 'Remove')).toBe(true);
  });

  it('falls back to a neutral name when the passkey was never renamed', () => {
    mockQueryResult.data = { passkeys: [{ ...ROW, name: null }] };
    mounted = mountCard();

    expect(mounted.container.textContent).toContain('Passkey');
  });

  it('uses the shared default passkey name contract when the passkey has no name', () => {
    mockDefaultPasskeyName = 'x-drift-check-passkey';
    try {
      mockQueryResult.data = { passkeys: [{ ...ROW, name: null }] };
      mounted = mountCard();
      const row = mounted.container.querySelector('[role="listitem"]');
      expect(row?.textContent).toContain('x-drift-check-passkey');
      expect(row?.textContent).not.toContain('Passkey');
    } finally {
      mockDefaultPasskeyName = 'Passkey';
    }
  });

  it('shows the authenticator and where the passkey lives without replacing a chosen name', () => {
    mockQueryResult.data = {
      passkeys: [
        { ...ROW, authenticator_name: 'YubiKey 5 Series', storage_kind: 'device_bound' },
        {
          ...ROW,
          id: '22222222-2222-4222-8222-222222222222',
          name: null,
          authenticator_name: 'Apple Passwords',
          storage_kind: 'synced',
        },
      ],
    };
    mounted = mountCard();

    const rows = Array.from(
      mounted.container.querySelectorAll('[role="listitem"]'),
      row => row.textContent
    );
    expect(rows[0]).toContain('Work laptop');
    expect(rows[0]).toContain('YubiKey 5 Series · Device-bound · Added Apr 29, 2026');
    // An unnamed passkey takes its authenticator's name once, as its label.
    expect(rows[1]).toContain('Apple Passwords');
    expect(rows[1]).toContain('Synced · Added Apr 29, 2026');
    expect(rows[1]).not.toContain('Apple Passwords · ');
  });

  it('does not report a capable browser as unsupported before the client reads the credential API', () => {
    // The first render (here: a static render, where effects never run) has a
    // cached list already, so the old `false` default flashed the unsupported
    // notice for a browser that does support WebAuthn.
    mockQueryResult.data = { passkeys: [ROW] };

    const markup = renderToStaticMarkup(createElement(PasskeysCard));

    expect(markup).not.toContain('This browser cannot create passkeys.');
    expect(markup).toContain('Work laptop');
  });

  it('keeps the list and withholds the add control when the browser cannot create passkeys', () => {
    mockBrowserSupportsWebAuthn.mockReturnValue(false);
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();

    expect(hasButton(mounted.container, 'Add a passkey')).toBe(false);
    expect(mounted.container.textContent).toContain('This browser cannot create passkeys.');
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(hasButton(mounted.container, 'Remove')).toBe(true);
  });

  it('keeps the row in place and offers the retry when removal fails', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockDeletePasskey.mockRejectedValue(new Error('boom'));
    mounted = mountCard();

    act(() => button(mounted!.container, 'Remove').click());
    const dialog = mounted.container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    act(() => button(dialog ?? mounted!.container, 'Yes, remove passkey').click());
    await flush();

    expect(mockDeletePasskey).toHaveBeenCalledWith({ id: ROW.id });
    expect(mounted.container.textContent).toContain('Could not remove that passkey. Try again.');
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(hasButton(mounted.container, 'Remove')).toBe(true);
  });

  it('closes the remove dialog and restores focus to the Remove button after a failed removal', async () => {
    const removal = Promise.withResolvers<unknown>();
    mockDeletePasskey.mockReturnValueOnce(removal.promise);
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const removeOpener = button(mounted.container, 'Remove');
    const removeFocus = spyFocus(removeOpener);
    const addFocus = spyFocus(button(mounted.container, 'Add a passkey'));
    const cardFocus = spyFocus(mounted.container.firstElementChild as HTMLElement);

    act(() => removeOpener.click());
    expect(dialog()).not.toBeNull();
    act(() => button(dialog()!, 'Yes, remove passkey').click());
    await flush();

    act(() => {
      const escape = new Event('keydown', { bubbles: true });
      Object.defineProperty(escape, 'key', { value: 'Escape' });
      document.dispatchEvent(escape);
    });
    expect(dialog()).not.toBeNull();

    await act(async () => {
      removal.reject(new Error('boom'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    expect(dialog()).toBeNull();
    expect(alerts(mounted.container)).toContain('Could not remove that passkey. Try again.');
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(button(mounted.container, 'Remove').disabled).toBe(false);
    expect(removeFocus).toHaveBeenCalledTimes(1);
    expect(addFocus).not.toHaveBeenCalled();
    expect(cardFocus).not.toHaveBeenCalled();
  });

  it('removes the passkey once the server accepts it', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();

    act(() => button(mounted!.container, 'Remove').click());
    const dialog = mounted.container.querySelector('[role="dialog"]');
    act(() => button(dialog ?? mounted!.container, 'Yes, remove passkey').click());
    await flush();

    expect(mockDeletePasskey).toHaveBeenCalledWith({ id: ROW.id });
    expect(mockRefetch).toHaveBeenCalled();
  });

  it('renames the passkey through the dialog', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();

    act(() => button(mounted!.container, 'Rename').click());
    const dialog = mounted.container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const input = dialog?.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('Work laptop');
    expect(accessibleName(input)).toBe('Passkey name');
    act(() => button(dialog ?? mounted!.container, 'Save').click());
    await flush();

    expect(mockRenamePasskey).toHaveBeenCalledWith({ id: ROW.id, name: 'Work laptop' });
    expect(mockRefetch).toHaveBeenCalled();
  });

  it('adds a passkey with the code emailed to the account', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch
      .mockResolvedValueOnce(SENT)
      .mockResolvedValueOnce(OPTIONS)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ credentialId: 'credential' }) });
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();

    expect(requestBody(0)).toEqual({ action: 'send_code' });
    expect(dialog()?.textContent).toContain(
      'We sent a 6-digit code to person@example.com. It expires in 10 minutes.'
    );
    const input = dialog()!.querySelector('input')!;
    expect(reactProps(input)).toMatchObject({
      inputMode: 'numeric',
      autoComplete: 'one-time-code',
    });

    typeCode('123456');
    submitCode();
    await settle();

    expect(requestBody(1)).toEqual({
      action: 'options',
      emailCode: { emailCodeId: 'email-code-1', code: '123456' },
    });
    expect(requestBody(2)).toMatchObject({
      action: 'verify',
      challengeId: 'c',
      emailCode: { emailCodeId: 'email-code-1', code: '123456' },
    });
    expect(mockRefetch).toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('keeps the dialog and the typed code after a wrong code', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch
      .mockResolvedValueOnce(SENT)
      .mockResolvedValueOnce(refused(401, { error: 'EMAIL_CODE_INVALID', attemptsLeft: 3 }));
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();
    typeCode('123456');
    submitCode();
    await settle();

    expect(alerts(mounted.container)).toContain('That code is not correct. 3 tries left.');
    expect((dialog()!.querySelector('input') as HTMLInputElement).value).toBe('123456');
    expect(mockStartRegistration).not.toHaveBeenCalled();
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('sends a new code after the code expired', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch
      .mockResolvedValueOnce(SENT)
      .mockResolvedValueOnce(refused(401, { error: 'EMAIL_CODE_EXPIRED' }))
      .mockResolvedValueOnce(SENT);
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();
    typeCode('123456');
    submitCode();
    await settle();

    expect(alerts(mounted.container)).toContain(
      'That code expired or was already used. Send a new code.'
    );

    act(() => button(dialog()!, 'Send a new code').click());
    await settle();

    expect(requestBody(2)).toEqual({ action: 'send_code' });
    expect(alerts(mounted.container)).toEqual([]);
    expect((dialog()!.querySelector('input') as HTMLInputElement).value).toBe('');
  });

  it('shows the wait and holds the code step while the account is locked', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch
      .mockResolvedValueOnce(SENT)
      .mockResolvedValueOnce(refused(429, { error: 'EMAIL_CODE_LOCKED', retryAfterSeconds: 900 }));
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();
    typeCode('123456');
    submitCode();
    await settle();

    expect(alerts(mounted.container)).toContain(
      'Too many incorrect codes. You can send a new code in 15 minutes.'
    );
    expect(button(dialog()!, 'Send a new code').disabled).toBe(true);
    expect(button(dialog()!, 'Add passkey').disabled).toBe(true);
  });

  it('stops offering the old code when sending a new one fails', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch
      .mockResolvedValueOnce(SENT)
      .mockResolvedValueOnce(refused(502, { error: 'EMAIL_DELIVERY_FAILED' }));
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();
    act(() => button(dialog()!, 'Send a new code').click());
    await settle();

    expect(alerts(mounted.container)).toContain('We could not send the code email. Try again.');
    expect(dialog()!.querySelector('input')).toBeNull();
    expect(hasButton(dialog()!, 'Try again')).toBe(true);

    act(() => button(dialog()!, 'Cancel').click());
    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();

    expect(requestBody(2)).toEqual({ action: 'send_code' });
  });

  it('keeps the code entry with the previous code when the resend request fails on the network', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch.mockResolvedValueOnce(SENT).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();
    act(() => button(dialog()!, 'Send a new code').click());
    await settle();

    expect(alerts(mounted.container)).toContain('Could not add a passkey. Try again.');
    expect(dialog()?.textContent).toContain('We sent a 6-digit code to person@example.com.');
    expect(dialog()!.querySelector('input')).not.toBeNull();

    mockFetch.mockResolvedValueOnce(OPTIONS);
    typeCode('123456');
    submitCode();
    await settle();

    expect(requestBody(2)).toEqual({
      action: 'options',
      emailCode: { emailCodeId: 'email-code-1', code: '123456' },
    });
  });

  it('explains the hourly code limit on its own', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch.mockResolvedValueOnce(
      refused(429, { error: 'EMAIL_CODE_HOURLY_LIMIT', retryAfterSeconds: 1500 })
    );
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();

    expect(alerts(mounted.container)).toContain(
      'Too many codes were sent for this account in the last hour. Try again in 25 minutes.'
    );
    expect(dialog()!.querySelector('input')).toBeNull();
  });

  it('keeps the code entry with the previous code when a resend hits the hourly limit', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch
      .mockResolvedValueOnce(SENT)
      .mockResolvedValueOnce(
        refused(429, { error: 'EMAIL_CODE_HOURLY_LIMIT', retryAfterSeconds: 1500 })
      );
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();
    act(() => button(dialog()!, 'Send a new code').click());
    await settle();

    expect(alerts(mounted.container)).toContain(
      'Too many codes were sent for this account in the last hour. Try again in 25 minutes.'
    );
    expect(dialog()?.textContent).toContain('We sent a 6-digit code to person@example.com.');
    expect(dialog()!.querySelector('input')).not.toBeNull();

    mockFetch.mockResolvedValueOnce(OPTIONS);
    typeCode('123456');
    submitCode();
    await settle();

    expect(requestBody(2)).toEqual({
      action: 'options',
      emailCode: { emailCodeId: 'email-code-1', code: '123456' },
    });
  });

  it('shows the code entry for a code sent while the dialog was closed', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    const delivery = Promise.withResolvers<typeof SENT>();
    mockFetch.mockReturnValueOnce(delivery.promise);
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    act(() => button(dialog()!, 'Cancel').click());
    expect(dialog()).toBeNull();

    delivery.resolve(SENT);
    await settle();
    expect(dialog()).toBeNull();

    act(() => button(mounted!.container, 'Add a passkey').click());

    expect(dialog()?.textContent).toContain('We sent a 6-digit code to person@example.com.');
    expect(dialog()!.querySelector('input')).not.toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('offers a retry when the code email could not be sent', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch
      .mockResolvedValueOnce(refused(502, { error: 'EMAIL_DELIVERY_FAILED' }))
      .mockResolvedValueOnce(SENT);
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();

    expect(alerts(mounted.container)).toContain('We could not send the code email. Try again.');

    act(() => button(dialog()!, 'Try again').click());
    await settle();

    expect(dialog()?.textContent).toContain('person@example.com');
  });

  it('reports a retryable failure when the add request fails', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch.mockResolvedValue(refused(503, { error: 'RATE_LIMIT_UNAVAILABLE' }));
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();

    expect(alerts(mounted.container)).toContain('Could not add a passkey. Try again.');
    expect(hasButton(dialog()!, 'Try again')).toBe(true);
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
  });

  it('keeps the emailed code and offers Try again when the creation sheet is cancelled', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch.mockResolvedValueOnce(SENT).mockResolvedValueOnce(OPTIONS);
    mockStartRegistration.mockRejectedValue(
      Object.assign(new Error('cancelled'), { name: 'NotAllowedError' })
    );
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();
    typeCode('123456');
    submitCode();
    await settle();

    // The dialog stays open on the code entry with the typed code intact, so
    // Try again re-runs the ceremony with the same still-live code.
    expect(dialog()).not.toBeNull();
    expect(alerts(mounted.container)).toContain(
      'The passkey prompt was cancelled. Your code is still valid. Try again to create the passkey.'
    );
    expect(hasButton(mounted!.container, 'Try again')).toBe(true);
    const codeInput = mounted!.container.querySelector<HTMLInputElement>(
      '#passkey-enrollment-code'
    );
    expect(codeInput?.value).toBe('123456');
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('asks to sign in again when enrollment needs reauthentication', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch.mockResolvedValue(refused(401, { error: 'REAUTH_REQUIRED' }));
    mounted = mountCard();

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();

    expect(mounted.container.textContent).toContain('Sign in again before adding a passkey');
    expect(hasButton(mounted.container, 'Sign out and sign in again')).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('links a UTS session to its reauth start instead of signing out every browser', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch.mockResolvedValue(refused(401, { error: 'REAUTH_REQUIRED' }));
    mounted = mountCard({ sessionRef: 'session-ref', pathname: '/connected-accounts' });

    act(() => button(mounted!.container, 'Add a passkey').click());
    await settle();

    expect(mounted.container.textContent).toContain('Sign in again before adding a passkey');
    expect(hasButton(mounted.container, 'Sign out and sign in again')).toBe(false);
    const link = Array.from(mounted.container.querySelectorAll('a')).find(
      candidate => candidate.textContent?.trim() === 'Sign in again'
    );
    expect(link?.getAttribute('href')).toBe(
      '/api/auth/uts/start?callbackPath=%2Fconnected-accounts&reauth=session-ref'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the rendered list, its controls and the add control when a background refresh fails', () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockQueryResult.isError = true;
    mounted = mountCard();

    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(mounted.container.textContent).toContain('Work laptop');
    expect(hasButton(mounted.container, 'Rename')).toBe(true);
    expect(hasButton(mounted.container, 'Remove')).toBe(true);
    expect(hasButton(mounted.container, 'Add a passkey')).toBe(true);
    expect(alerts(mounted.container)).toContain('Could not load your passkeys. Try again.');
    expect(hasButton(mounted.container, 'Try again')).toBe(true);
  });

  it('keeps the empty state and the add control when a background refresh fails', () => {
    mockQueryResult.data = { passkeys: [] };
    mockQueryResult.isError = true;
    mounted = mountCard();

    expect(mounted.container.textContent).toContain('No passkeys yet');
    expect(hasButton(mounted.container, 'Add a passkey')).toBe(true);
    expect(alerts(mounted.container)).toContain('Could not load your passkeys. Try again.');
    expect(hasButton(mounted.container, 'Try again')).toBe(true);
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(0);
  });

  it('retries the list request once without unmounting the rendered rows', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockQueryResult.isError = true;
    mounted = mountCard();

    act(() => button(mounted!.container, 'Try again').click());
    await flush();

    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
  });

  it('locks the retry control and shows one inline spinner while the retry runs', () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockQueryResult.isError = true;
    mockQueryResult.isFetching = true;
    mounted = mountCard();

    expect(button(mounted.container, 'Try again').disabled).toBe(true);
    expect(mounted.container.querySelectorAll('.animate-spin')).toHaveLength(1);
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
  });

  it('keeps the rows, the add control and the notice when the retry fails again', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockQueryResult.isError = true;
    mounted = mountCard();

    act(() => button(mounted!.container, 'Try again').click());
    await flush();

    // The retry finished and failed again: the query is still in error and the
    // list it already had is still on screen.
    mockQueryResult.isFetching = false;
    act(() => mounted!.root.render(createElement(PasskeysCard)));
    await flush();

    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(hasButton(mounted.container, 'Add a passkey')).toBe(true);
    expect(alerts(mounted.container)).toContain('Could not load your passkeys. Try again.');
  });

  it('shows only the error and its retry when the first load fails with no data', () => {
    mockQueryResult.isError = true;
    mounted = mountCard();

    expect(mounted.container.querySelectorAll('[role="listitem"]')).toHaveLength(0);
    expect(hasButton(mounted.container, 'Add a passkey')).toBe(false);
    expect(alerts(mounted.container)).toContain('Could not load your passkeys. Try again.');
    expect(hasButton(mounted.container, 'Try again')).toBe(true);
  });

  it('restores focus to the Rename button when the rename dialog closes', () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const opener = button(mounted.container, 'Rename');
    const focus = spyFocus(opener);

    act(() => opener.click());
    expect(dialog()).not.toBeNull();
    act(() => button(dialog()!, 'Cancel').click());

    expect(dialog()).toBeNull();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('restores focus to the Remove button when removal is cancelled', () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const opener = button(mounted.container, 'Remove');
    const focus = spyFocus(opener);

    act(() => opener.click());
    expect(dialog()).not.toBeNull();
    act(() => button(dialog()!, 'Cancel').click());

    expect(dialog()).toBeNull();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('focuses the card when the remove dialog closes after its opener is detached', () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const removeOpener = button(mounted.container, 'Remove');
    const removeFocus = spyFocus(removeOpener);
    const cardFocus = spyFocus(mounted.container.firstElementChild as HTMLElement);

    act(() => removeOpener.click());
    expect(dialog()).not.toBeNull();

    mockQueryResult.data = { passkeys: [] };
    act(() => mounted!.root.render(createElement(PasskeysCard)));
    expect(removeOpener.isConnected).toBe(false);
    expect(dialog()).not.toBeNull();

    act(() => button(dialog()!, 'Cancel').click());

    expect(dialog()).toBeNull();
    expect(removeFocus).not.toHaveBeenCalled();
    expect(cardFocus).toHaveBeenCalledTimes(1);
  });

  it('closes the remove dialog and restores focus when Escape is pressed while idle', () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const opener = button(mounted.container, 'Remove');
    const focus = spyFocus(opener);

    act(() => opener.click());
    expect(dialog()).not.toBeNull();
    act(() => {
      const escape = new Event('keydown', { bubbles: true });
      Object.defineProperty(escape, 'key', { value: 'Escape' });
      document.dispatchEvent(escape);
    });

    expect(dialog()).toBeNull();
    expect(mockDeletePasskey).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('moves focus to Add a passkey after a successful removal', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const removeOpener = button(mounted.container, 'Remove');
    const removeFocus = spyFocus(removeOpener);
    const addFocus = spyFocus(button(mounted.container, 'Add a passkey'));

    act(() => removeOpener.click());
    act(() => button(dialog()!, 'Yes, remove passkey').click());
    await flush();

    expect(dialog()).toBeNull();
    expect(addFocus).toHaveBeenCalledTimes(1);
    expect(removeFocus).not.toHaveBeenCalled();
  });

  it('keeps the remove dialog open while removal is pending', async () => {
    let resolveRemove: ((value: unknown) => void) | undefined;
    mockDeletePasskey.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRemove = resolve;
        })
    );
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const removeOpener = button(mounted.container, 'Remove');
    const addFocus = spyFocus(button(mounted.container, 'Add a passkey'));

    act(() => removeOpener.click());
    act(() => button(dialog()!, 'Yes, remove passkey').click());
    await flush();
    expect(dialog()).not.toBeNull();

    act(() => {
      const escape = new Event('keydown', { bubbles: true });
      Object.defineProperty(escape, 'key', { value: 'Escape' });
      document.dispatchEvent(escape);
    });
    expect(dialog()).not.toBeNull();

    await act(async () => {
      resolveRemove?.({ success: true });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog()).toBeNull();
    expect(addFocus).toHaveBeenCalledTimes(1);
  });

  it('focuses the card when a removal succeeds without an add control', async () => {
    mockBrowserSupportsWebAuthn.mockReturnValue(false);
    mockQueryResult.data = { passkeys: [ROW] };
    mounted = mountCard();
    const card = mounted.container.firstElementChild as HTMLElement;
    const cardFocus = spyFocus(card);
    const removeOpener = button(mounted.container, 'Remove');

    act(() => removeOpener.click());
    act(() => button(dialog()!, 'Yes, remove passkey').click());
    await flush();

    expect(dialog()).toBeNull();
    expect(cardFocus).toHaveBeenCalledTimes(1);
  });

  it('restores focus to Add a passkey when the enrollment dialog closes', async () => {
    mockQueryResult.data = { passkeys: [ROW] };
    mockFetch.mockResolvedValueOnce(SENT);
    mounted = mountCard();
    const opener = button(mounted.container, 'Add a passkey');
    const focus = spyFocus(opener);

    act(() => opener.click());
    await settle();
    expect(dialog()).not.toBeNull();
    act(() => button(dialog()!, 'Cancel').click());

    expect(dialog()).toBeNull();
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
