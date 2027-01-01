import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  getLatestSandboxStatus,
  publishSandboxStatusDisconnected,
  publishSandboxStatusPush,
  subscribeSandboxStatus,
  useSandboxStatus,
} from './sandbox-status-push';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';

const SESSION = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKTREE = 'worktree_11111111-1111-4111-8111-111111111111';

const active: SandboxStatusSnapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: 1,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: 300_001,
};

const sleeping: SandboxStatusSnapshot = {
  ...active,
  status: 'sleeping',
  detailCode: 'sandbox_stopped',
  estimatedSleepAt: null,
};

describe('sandbox status push fan-out', () => {
  it('delivers a frame to the worktree and to the publishing chat', () => {
    const worktree = jest.fn();
    const chat = jest.fn();
    const offWorktree = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: worktree,
      onDisconnected: jest.fn(),
    });
    const offChat = subscribeSandboxStatus({
      scopeId: SESSION,
      onSnapshot: chat,
      onDisconnected: jest.fn(),
    });

    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: active });

    expect(worktree).toHaveBeenCalledWith(active, expect.objectContaining({ replayed: false }));
    expect(chat).toHaveBeenCalledWith(active, expect.objectContaining({ replayed: false }));
    offWorktree();
    offChat();
  });

  it('keeps a sibling chat on the same worktree fed by the worktree key', () => {
    // The page shows another chat of the worktree; it subscribes by worktree.
    const sibling = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: sibling,
      onDisconnected: jest.fn(),
    });

    publishSandboxStatusPush({
      scopeId: WORKTREE,
      sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
      snapshot: sleeping,
    });

    expect(sibling).toHaveBeenCalledWith(sleeping, expect.objectContaining({ replayed: false }));
    off();
  });

  it('gives a late subscriber the latest value for its key', () => {
    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: sleeping });
    const late = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: late,
      onDisconnected: jest.fn(),
    });

    expect(late).toHaveBeenCalledWith(sleeping, expect.objectContaining({ replayed: true }));
    off();
  });

  it('ignores a delayed observation older than the current one', () => {
    const newer = { ...active, observedAt: 2_000 };
    const delayed = {
      ...active,
      observedAt: 1_000,
      status: 'sleeping' as const,
      detailCode: 'sandbox_stopped' as const,
      estimatedSleepAt: null,
    };
    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: newer });
    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: delayed });

    const late = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: late,
      onDisconnected: jest.fn(),
    });

    expect(late).toHaveBeenCalledWith(newer, expect.objectContaining({ replayed: true }));
    off();
  });

  it('reports a dropped user socket to every subscriber', () => {
    const disconnected = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot: jest.fn(),
      onDisconnected: disconnected,
    });

    publishSandboxStatusDisconnected();
    off();

    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('stops delivering after unsubscribe', () => {
    const onSnapshot = jest.fn();
    const off = subscribeSandboxStatus({
      scopeId: WORKTREE,
      onSnapshot,
      onDisconnected: jest.fn(),
    });
    onSnapshot.mockClear();
    off();

    publishSandboxStatusPush({ scopeId: WORKTREE, sessionId: SESSION, snapshot: active });

    expect(onSnapshot).not.toHaveBeenCalled();
  });

  it('exposes the latest snapshot per key as a read-only lookup', () => {
    const scope = `worktree_lookup_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const session = `workspace_lookup_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    expect(getLatestSandboxStatus(scope)).toBeNull();

    publishSandboxStatusPush({ scopeId: scope, sessionId: session, snapshot: active });

    expect(getLatestSandboxStatus(scope)).toBe(active);
    expect(getLatestSandboxStatus(session)).toBe(active);
    expect(getLatestSandboxStatus(`${scope}_missing`)).toBeNull();
  });
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & { Event: typeof Event };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'self']) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements = {
    React,
    window,
    document,
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

describe('useSandboxStatus', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let observed: { scopeId: string | null; value: SandboxStatusSnapshot | null };

  function Probe({ scopeId }: { scopeId: string | null }) {
    const value = useSandboxStatus(scopeId);
    observed = { scopeId, value };
    return null;
  }

  function render(scopeId: string | null) {
    act(() => root.render(createElement(Probe, { scopeId })));
  }

  beforeEach(() => {
    dom = installDom();
    root = createRoot(dom.container);
    observed = { scopeId: null, value: null };
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
  });

  it('clears the snapshot and rerenders when the user socket drops', () => {
    const scope = `worktree_disconnect_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    render(scope);
    act(() => publishSandboxStatusPush({ scopeId: scope, sessionId: scope, snapshot: active }));
    expect(observed.value).toBe(active);

    act(() => publishSandboxStatusDisconnected());

    expect(getLatestSandboxStatus(scope)).toBeNull();
    expect(observed.value).toBeNull();
  });

  it('follows live publishes and switches scopes without leaking stale state', () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const scopeA = `worktree_hook_a_${suffix}`;
    const scopeB = `worktree_hook_b_${suffix}`;
    const scopeC = `worktree_hook_c_${suffix}`;

    render(scopeA);
    expect(observed.value).toBeNull();

    act(() => publishSandboxStatusPush({ scopeId: scopeA, sessionId: scopeA, snapshot: active }));
    expect(observed.value).toBe(active);

    // B already has a snapshot: switching to it must show it synchronously.
    publishSandboxStatusPush({ scopeId: scopeB, sessionId: scopeB, snapshot: sleeping });
    render(scopeB);
    expect(observed.value).toBe(sleeping);

    // C has no snapshot: switching to it must clear the previous scope.
    render(scopeC);
    expect(observed.value).toBeNull();

    // Live publishes for an unrelated scope do not re-render this one.
    act(() => publishSandboxStatusPush({ scopeId: scopeA, sessionId: scopeA, snapshot: sleeping }));
    expect(observed.value).toBeNull();
  });

  it('keeps an active subscriber snapshot while evicting idle keys past the limit', () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const activeScope = `worktree_evict_active_${suffix}`;
    const idleScope = `worktree_evict_idle_${suffix}`;
    const idleSession = `workspace_evict_idle_${suffix}`;

    render(activeScope);
    act(() =>
      publishSandboxStatusPush({ scopeId: activeScope, sessionId: activeScope, snapshot: active })
    );
    expect(observed.value).toBe(active);

    publishSandboxStatusPush({ scopeId: idleScope, sessionId: idleSession, snapshot: active });
    for (let index = 0; index < 40; index++) {
      const scope = `worktree_evict_${suffix}_${index}`;
      const session = `workspace_evict_${suffix}_${index}`;
      publishSandboxStatusPush({ scopeId: scope, sessionId: session, snapshot: sleeping });
    }

    expect(getLatestSandboxStatus(activeScope)).toBe(active);
    expect(observed.value).toBe(active);
    expect(getLatestSandboxStatus(idleScope)).toBeNull();
    expect(getLatestSandboxStatus(idleSession)).toBeNull();
  });
});
