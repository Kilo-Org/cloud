import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import {
  MAX_REQUEST_LOGGING_OPT_IN_REASON_LENGTH,
  MAX_REQUEST_LOGGING_OPT_IN_TARGET_ID_LENGTH,
  REQUEST_LOGGING_OPT_IN_MESSAGES,
} from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins.shared';
import type RequestLoggingOptInsContentComponent from './RequestLoggingOptInsContent';

const startTime = new Date('2026-11-02T12:00:00Z').getTime();
const mockOptIns = Array.from({ length: 10 }, (_, index) => ({
  id: `opt-in-${index}`,
  target_type: 'account',
  target_id: `account-${index}`,
  reason: 'Investigate request failures',
  errors_only: false,
  added_by_email: 'admin@example.com',
  added_at: new Date(startTime).toISOString(),
  starts_at: null as string | null,
  expires_at: index === 0 ? new Date(startTime + 5_000).toISOString() : null,
}));

let mockCanExportApiRequestLogs = true;
let mockIsPermissionResolved = true;
const mockQueryOptions: Array<{ enabled?: boolean }> = [];

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({
    canExportApiRequestLogs: mockCanExportApiRequestLogs,
    isPermissionResolved: mockIsPermissionResolved,
    isError: false,
    refetch: jest.fn(),
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { enabled?: boolean }) => {
    mockQueryOptions.push(options);
    return { data: mockOptIns, isLoading: false };
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: () => ({ isPending: false, mutate: jest.fn() }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      requestLoggingOptIns: {
        list: { queryOptions: () => ({ queryKey: ['opt-ins'] }) },
        create: { mutationOptions: jest.fn() },
        delete: { mutationOptions: jest.fn() },
      },
    },
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/app/(app)/claw/kilo-chat/components/BotStatus', () => {
  throw new Error('Admin request logging UI must not import the chat UI module');
});
jest.mock('@/components/ui/select', () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('RequestLoggingOptInsContent expiry', () => {
  let root: Root;
  let container: HTMLElement;
  let cleanup: () => void;
  let Content: typeof RequestLoggingOptInsContentComponent;
  let createComponentRoot: typeof createReactRoot;

  beforeEach(async () => {
    mockCanExportApiRequestLogs = true;
    mockIsPermissionResolved = true;
    mockQueryOptions.length = 0;
    jest.useFakeTimers({ now: startTime });
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    document.oninput = null;
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLTextAreaElement: window.HTMLTextAreaElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    createComponentRoot = createRoot;
    const {
      default: RequestLoggingOptInsContent,
    }: {
      default: typeof RequestLoggingOptInsContentComponent;
    } = await import('./RequestLoggingOptInsContent');
    Content = RequestLoggingOptInsContent;
    root = createRoot(container);
    act(() => root.render(createElement(RequestLoggingOptInsContent)));
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
    jest.useRealTimers();
  });

  it('clears its ticker interval when unmounted', () => {
    const extraContainer = document.createElement('div');
    document.body.appendChild(extraContainer);
    const extraRoot = createComponentRoot(extraContainer);

    act(() => extraRoot.render(createElement(Content)));
    const clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');

    act(() => extraRoot.unmount());
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    clearIntervalSpy.mockRestore();
    extraContainer.remove();
  });

  it('uses the shared form limits and start-date message', () => {
    const targetId = container.querySelector<HTMLInputElement>('#target-id');
    const reason = container.querySelector<HTMLTextAreaElement>('#reason');
    expect(MAX_REQUEST_LOGGING_OPT_IN_TARGET_ID_LENGTH).toBe(255);
    expect(MAX_REQUEST_LOGGING_OPT_IN_REASON_LENGTH).toBe(1000);
    expect(targetId?.getAttribute('maxlength') ?? targetId?.getAttribute('maxLength')).toBe(
      String(MAX_REQUEST_LOGGING_OPT_IN_TARGET_ID_LENGTH)
    );
    expect(reason?.getAttribute('maxlength') ?? reason?.getAttribute('maxLength')).toBe(
      String(MAX_REQUEST_LOGGING_OPT_IN_REASON_LENGTH)
    );
    expect(REQUEST_LOGGING_OPT_IN_MESSAGES.startNotBeforeExpiry).toBe(
      'Start date must be before the end date.'
    );
  });

  it('releases capacity after expiration without user interaction or a query update', () => {
    const targetId = container.querySelector<HTMLInputElement>('#target-id');
    const reason = container.querySelector<HTMLTextAreaElement>('#reason');
    const expiresAt = container.querySelector<HTMLInputElement>('#expires-at');
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (!targetId || !reason || !expiresAt || !submit) throw new Error('Opt-in form missing');
    targetId.type = 'text';
    expiresAt.type = 'text';

    act(() => {
      for (const [input, value] of [
        [targetId, 'new-account'],
        [reason, 'Investigate request failures'],
        [expiresAt, '2026-11-03T12:00'],
      ] as const) {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
        if (!setter) throw new Error('Input value setter missing');
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });

    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      '10 of 10 active or scheduled opt-ins.'
    );
    expect(submit.disabled).toBe(true);

    act(() => {
      jest.advanceTimersByTime(10_000);
    });

    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      '9 of 10 active or scheduled opt-ins.'
    );
    expect(submit.disabled).toBe(false);
  });

  it('blocks submission while the start date is not before the end date', () => {
    act(() => {
      jest.advanceTimersByTime(10_000);
    });
    const targetId = container.querySelector<HTMLInputElement>('#target-id');
    const reason = container.querySelector<HTMLTextAreaElement>('#reason');
    const startsAt = container.querySelector<HTMLInputElement>('#starts-at');
    const expiresAt = container.querySelector<HTMLInputElement>('#expires-at');
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (!targetId || !reason || !startsAt || !expiresAt || !submit) {
      throw new Error('Opt-in form missing');
    }
    const setValue = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    for (const input of [targetId, startsAt, expiresAt]) input.type = 'text';

    act(() => {
      setValue(targetId, 'new-account');
      setValue(reason, 'Investigate request failures');
      setValue(startsAt, '2026-11-03T12:00');
      setValue(expiresAt, '2026-11-03T12:00');
    });

    expect(submit.disabled).toBe(true);
    expect(container.querySelector('#starts-at-help')?.textContent).toBe(
      REQUEST_LOGGING_OPT_IN_MESSAGES.startNotBeforeExpiry
    );

    act(() => setValue(expiresAt, '2026-11-03T13:00'));

    expect(submit.disabled).toBe(false);
    expect(container.querySelector('#starts-at-help')?.textContent).toBe(
      'Leave blank to start immediately.'
    );
  });

  it('requires a future end date within 30 days', () => {
    act(() => {
      jest.advanceTimersByTime(10_000);
    });
    const targetId = container.querySelector<HTMLInputElement>('#target-id');
    const reason = container.querySelector<HTMLTextAreaElement>('#reason');
    const expiresAt = container.querySelector<HTMLInputElement>('#expires-at');
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (!targetId || !reason || !expiresAt || !submit) throw new Error('Opt-in form missing');
    const setValue = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    for (const input of [targetId, expiresAt]) input.type = 'text';

    act(() => {
      setValue(targetId, 'new-account');
      setValue(reason, 'Investigate request failures');
    });

    expect(submit.disabled).toBe(true);
    expect(container.querySelector('#expires-at')?.getAttribute('aria-invalid')).not.toBe('true');
    expect(container.querySelector('#expires-at-help')?.textContent).toBe(
      'Logs stop automatically. Maximum 30 days.'
    );

    act(() => {
      expiresAt.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
    expect(container.querySelector('#expires-at')?.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('#expires-at-help')?.textContent).toBe('Choose an end date.');

    act(() => setValue(expiresAt, '2026-11-01T12:00'));
    expect(submit.disabled).toBe(true);
    expect(container.querySelector('#expires-at-help')?.textContent).toBe(
      'End date must be in the future.'
    );

    act(() => setValue(expiresAt, '2026-12-05T12:00'));
    expect(submit.disabled).toBe(true);
    expect(container.querySelector('#expires-at-help')?.textContent).toBe(
      'End date must be within 30 days.'
    );

    act(() => setValue(expiresAt, '2026-11-03T12:00'));
    expect(submit.disabled).toBe(false);
    expect(container.querySelector('#expires-at-help')?.textContent).toBe(
      'Logs stop automatically. Maximum 30 days.'
    );
  });

  it('requires API request log exporter permission', () => {
    expect(mockQueryOptions[0]?.enabled).toBe(true);
    mockCanExportApiRequestLogs = false;
    try {
      act(() => root.render(createElement(Content)));

      expect(container.textContent).toContain('API request log export access required');
      expect(container.querySelector('#target-id')).toBeNull();
      expect(mockQueryOptions.at(-1)?.enabled).toBe(false);
    } finally {
      mockCanExportApiRequestLogs = true;
    }
  });

  it('does not request opt-ins while API request log export permission is unresolved', () => {
    mockIsPermissionResolved = false;
    try {
      act(() => root.render(createElement(Content)));

      expect(container.textContent).toContain('Checking API request log export access...');
      expect(mockQueryOptions.at(-1)?.enabled).toBe(false);
    } finally {
      mockIsPermissionResolved = true;
    }
  });

  it('shows when each opt-in starts', () => {
    mockOptIns[1] = { ...mockOptIns[1], starts_at: '2026-11-03T12:00:00.000Z' };
    try {
      act(() => root.render(createElement(Content)));

      const rows = container.querySelectorAll('tbody tr');
      expect(rows[0]?.textContent).toContain('Immediately');
      expect(rows[1]?.textContent).toContain(new Date('2026-11-03T12:00:00.000Z').toLocaleString());
    } finally {
      mockOptIns[1] = { ...mockOptIns[1], starts_at: null };
    }
  });

  it('disables logging and warns while more than ten opt-ins are stored', () => {
    mockOptIns.push({
      ...mockOptIns[0],
      id: 'opt-in-extra',
      target_id: 'account-extra',
      expires_at: null,
    });
    try {
      act(() => root.render(createElement(Content)));

      expect(container.textContent).toContain(
        'Request logging is disabled while 11 opt-ins are stored.'
      );
    } finally {
      mockOptIns.pop();
    }
  });

  it('cleans up the refresh timer when unmounted', () => {
    expect(jest.getTimerCount()).toBe(1);
    act(() => root.render(null));
    expect(jest.getTimerCount()).toBe(0);
  });
});
