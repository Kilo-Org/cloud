/* eslint-disable max-lines -- one mounted suite covers delivery, retry, dismiss and deferred route-param clearing against one controllable navigation-ref harness. */
import { type ReactNode, type RefObject } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AgentAttachmentCandidate } from '@/lib/agent-attachments/use-agent-attachment-upload';
import {
  __resetSharePayloadStoreForTests,
  peekSharePayload,
  putSharePayload,
} from '@/lib/share-payload';
import { act, TestRenderer } from '@/test/renderer';

import { type SharePrefillControl, useSharePrefill } from './share-prefill';

vi.mock('expo-crypto', () => ({
  randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2)}`),
}));

vi.mock('expo-file-system', () => ({
  // No cache copy exists in these cases, so the store never deletes one.
  File: class {
    exists = false;
  },
  Paths: { cache: { uri: 'file:///cache/' } },
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

// The hook only reads the router to clear the param; the payload store, the
// retry state and the text it applies are what these cases assert.
const routerMock = vi.hoisted(() => {
  let ready = true;
  const listeners = new Set<() => void>();
  const ref = {
    isReady: () => ready,
    addListener: (_event: string, listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    ref,
    reset: () => {
      ready = true;
      listeners.clear();
    },
    setReady: (value: boolean) => {
      ready = value;
      for (const listener of listeners) {
        listener();
      }
    },
    setParams: vi.fn(),
  };
});
vi.mock('expo-router', () => ({
  useRouter: () => routerMock,
  useNavigationContainerRef: () => routerMock.ref,
}));

type PrefillInput = { setNativeProps: (props: { text: string }) => void };

type HarnessProps = {
  shareId: string;
  autoSend?: boolean;
  input: RefObject<PrefillInput | null>;
  addCandidates: (candidates: AgentAttachmentCandidate[]) => Promise<void>;
  onChangeText: (text: string) => void;
  onDelivered?: () => void;
  onControl: (control: SharePrefillControl) => void;
};

function Harness({
  shareId,
  autoSend,
  input,
  addCandidates,
  onChangeText,
  onDelivered,
  onControl,
}: HarnessProps): ReactNode {
  onControl(
    useSharePrefill({
      shareId,
      inputRef: input,
      maxLength: 4000,
      onChangeText,
      addCandidates,
      autoSend,
      onDelivered,
    })
  );
  return null;
}

function makeInput(): { ref: RefObject<PrefillInput | null>; calls: { text: string }[] } {
  const calls: { text: string }[] = [];
  return {
    calls,
    ref: {
      current: {
        setNativeProps: (props: { text: string }) => {
          calls.push(props);
        },
      },
    },
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

let control: SharePrefillControl | undefined = undefined;

function currentControl(): SharePrefillControl {
  if (!control) {
    throw new Error('hook never rendered');
  }
  return control;
}

async function mount(
  props: Omit<HarnessProps, 'onControl'>
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(
      <Harness
        {...props}
        onControl={next => {
          control = next;
        }}
      />
    );
  });
  await settle();
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

beforeEach(() => {
  __resetSharePayloadStoreForTests();
  routerMock.reset();
  routerMock.setParams.mockReset();
  // Mirror Expo Router: setParams asserts that the root container is ready.
  routerMock.setParams.mockImplementation(() => {
    if (!routerMock.ref.isReady()) {
      throw new Error('Attempted to navigate before mounting the Root Layout');
    }
  });
  control = undefined;
});

describe('useSharePrefill control', () => {
  it('reports a failed delivery, keeps the payload, and re-delivers it on retry', async () => {
    const id = putSharePayload({
      text: 'shared body',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    const attempted: AgentAttachmentCandidate[][] = [];
    const addCandidates = async (candidates: AgentAttachmentCandidate[]): Promise<void> => {
      attempted.push(candidates);
      await Promise.resolve();
      if (attempted.length === 1) {
        throw new Error('attach failed');
      }
    };
    const input = makeInput();
    const changed: string[] = [];

    await mount({
      shareId: id,
      input: input.ref,
      addCandidates,
      onChangeText: text => {
        changed.push(text);
      },
    });

    expect(currentControl().failed).toBe(true);
    expect(peekSharePayload(id)).not.toBeNull();
    expect(changed).toEqual(['shared body']);
    expect(routerMock.setParams).not.toHaveBeenCalled();

    act(() => {
      currentControl().retry();
    });
    await settle();

    expect(currentControl().failed).toBe(false);
    expect(attempted).toHaveLength(2);
    expect(attempted[1]).toEqual([{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }]);
    // The text landed once, on the first attempt.
    expect(changed).toEqual(['shared body']);
    expect(peekSharePayload(id)).toBeNull();
    expect(routerMock.setParams).toHaveBeenCalledExactlyOnceWith({
      shareId: undefined,
      autoSend: undefined,
    });
  });

  it('still applies the text of a later share after an earlier one failed', async () => {
    const firstId = putSharePayload({
      text: 'first body',
      files: [{ name: 'first.jpg', uri: 'file:///cache/first.jpg' }],
      failedFiles: [],
    });
    const secondId = putSharePayload({
      text: 'second body',
      files: [],
      failedFiles: [],
    });
    const input = makeInput();
    const changed: string[] = [];
    const reject = async (): Promise<void> => {
      await Promise.resolve();
      throw new Error('attach failed');
    };

    const renderer = await mount({
      shareId: firstId,
      input: input.ref,
      addCandidates: reject,
      onChangeText: text => {
        changed.push(text);
      },
    });
    expect(currentControl().failed).toBe(true);

    // A second share arrives on the same mounted composer.
    await act(async () => {
      await Promise.resolve();
      renderer.update(
        <Harness
          shareId={secondId}
          input={input.ref}
          addCandidates={async () => {
            await Promise.resolve();
            // nothing to attach in the second share
          }}
          onChangeText={text => {
            changed.push(text);
          }}
          onControl={next => {
            control = next;
          }}
        />
      );
    });
    await settle();

    expect(changed).toEqual(['first body', 'second body']);
    expect(currentControl().failed).toBe(false);
    expect(peekSharePayload(firstId)).not.toBeNull();
    expect(peekSharePayload(secondId)).toBeNull();
  });

  it('dismiss abandons the staged payload and clears the param', async () => {
    const id = putSharePayload({
      text: '',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    const reject = async (): Promise<void> => {
      await Promise.resolve();
      throw new Error('attach failed');
    };

    await mount({
      shareId: id,
      input: makeInput().ref,
      addCandidates: reject,
      onChangeText: vi.fn<() => void>(),
    });
    expect(currentControl().failed).toBe(true);
    expect(peekSharePayload(id)).not.toBeNull();

    act(() => {
      currentControl().dismiss();
    });
    await settle();

    expect(currentControl().failed).toBe(false);
    expect(peekSharePayload(id)).toBeNull();
    expect(routerMock.setParams).toHaveBeenCalledWith({ shareId: undefined, autoSend: undefined });
  });

  it('delivers text without calling setParams while the root container is not ready', async () => {
    routerMock.setReady(false);
    const id = putSharePayload({
      text: 'shared body',
      files: [],
      failedFiles: [],
    });
    const input = makeInput();
    const changed: string[] = [];

    await mount({
      shareId: id,
      input: input.ref,
      addCandidates: async () => {
        await Promise.resolve();
      },
      onChangeText: text => {
        changed.push(text);
      },
    });

    expect(changed).toEqual(['shared body']);
    expect(currentControl().failed).toBe(false);
    expect(peekSharePayload(id)).toBeNull();
    expect(routerMock.setParams).not.toHaveBeenCalled();

    act(() => {
      routerMock.setReady(true);
    });
    await settle();
    expect(routerMock.setParams).toHaveBeenCalledExactlyOnceWith({
      shareId: undefined,
      autoSend: undefined,
    });
  });

  it('skips setParams when the container detaches during async addCandidates', async () => {
    const id = putSharePayload({
      text: 'shared body',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    let resolveAttach: () => void = () => undefined;
    const attached = new Promise<void>(resolve => {
      resolveAttach = resolve;
    });
    const input = makeInput();
    const changed: string[] = [];

    await mount({
      shareId: id,
      input: input.ref,
      addCandidates: async () => {
        await attached;
      },
      onChangeText: text => {
        changed.push(text);
      },
    });
    act(() => {
      routerMock.setReady(false);
    });
    resolveAttach();
    await settle();

    expect(changed).toEqual(['shared body']);
    expect(currentControl().failed).toBe(false);
    expect(peekSharePayload(id)).toBeNull();
    expect(routerMock.setParams).not.toHaveBeenCalled();

    act(() => {
      routerMock.setReady(true);
    });
    await settle();
    expect(routerMock.setParams).toHaveBeenCalledExactlyOnceWith({
      shareId: undefined,
      autoSend: undefined,
    });
  });

  it('dismisses without calling setParams while the root container is not ready', async () => {
    const id = putSharePayload({
      text: '',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    const reject = async (): Promise<void> => {
      await Promise.resolve();
      throw new Error('attach failed');
    };

    await mount({
      shareId: id,
      input: makeInput().ref,
      addCandidates: reject,
      onChangeText: vi.fn<() => void>(),
    });
    expect(currentControl().failed).toBe(true);
    expect(peekSharePayload(id)).not.toBeNull();

    act(() => {
      routerMock.setReady(false);
    });
    act(() => {
      currentControl().dismiss();
    });
    await settle();

    expect(currentControl().failed).toBe(false);
    expect(peekSharePayload(id)).toBeNull();
    expect(routerMock.setParams).not.toHaveBeenCalled();

    act(() => {
      routerMock.setReady(true);
    });
    await settle();
    expect(routerMock.setParams).toHaveBeenCalledExactlyOnceWith({
      shareId: undefined,
      autoSend: undefined,
    });
  });

  it('clears stale autoSend before delivering when a newer share takes over the route', async () => {
    routerMock.setReady(false);
    const firstId = putSharePayload({
      text: 'first body',
      files: [],
      failedFiles: [],
    });
    const secondId = putSharePayload({
      text: 'second body',
      files: [{ name: 'photo.jpg', uri: 'file:///cache/photo.jpg' }],
      failedFiles: [],
    });
    let resolveAttach: () => void = () => undefined;
    const attached = new Promise<void>(resolve => {
      resolveAttach = resolve;
    });
    const input = makeInput();
    const changed: string[] = [];
    const delivered: number[] = [];

    const renderer = await mount({
      shareId: firstId,
      input: input.ref,
      addCandidates: async () => {
        await Promise.resolve();
      },
      onChangeText: text => {
        changed.push(text);
      },
    });
    expect(routerMock.setParams).not.toHaveBeenCalled();

    await act(async () => {
      await Promise.resolve();
      renderer.update(
        <Harness
          shareId={secondId}
          input={input.ref}
          addCandidates={async () => {
            await attached;
          }}
          onChangeText={text => {
            changed.push(text);
          }}
          onDelivered={() => {
            delivered.push(1);
            // The stale autoSend from the first share is already cleared so the
            // composer cannot arm auto-send for this newer share.
            expect(routerMock.setParams).toHaveBeenCalledExactlyOnceWith({
              autoSend: undefined,
            });
          }}
          onControl={next => {
            control = next;
          }}
        />
      );
    });
    act(() => {
      routerMock.setReady(true);
    });
    await settle();

    // Only the stale autoSend is cleared; the newer share keeps its shareId.
    expect(routerMock.setParams).toHaveBeenCalledExactlyOnceWith({
      autoSend: undefined,
    });
    expect(delivered).toEqual([]);
    resolveAttach();
    await settle();
    expect(changed).toEqual(['first body', 'second body']);
    expect(delivered).toEqual([1]);
    expect(routerMock.setParams).toHaveBeenCalledTimes(2);
    expect(routerMock.setParams).toHaveBeenLastCalledWith({
      shareId: undefined,
      autoSend: undefined,
    });
  });

  it('holds a text-only newer share until stale autoSend leaves the rendered params', async () => {
    routerMock.setReady(false);
    const firstId = putSharePayload({
      text: 'first body',
      files: [],
      failedFiles: [],
    });
    const secondId = putSharePayload({
      text: 'second body',
      files: [],
      failedFiles: [],
    });
    const input = makeInput();
    const changed: string[] = [];
    const delivered: string[] = [];

    const renderer = await mount({
      shareId: firstId,
      autoSend: true,
      input: input.ref,
      addCandidates: async () => {
        await Promise.resolve();
      },
      onChangeText: text => {
        changed.push(text);
      },
      onDelivered: () => {
        delivered.push('first');
      },
    });
    expect(changed).toEqual(['first body']);
    expect(delivered).toEqual(['first']);

    // The newer text-only share takes over while the older share's clear is
    // still pending and the rendered route still carries its autoSend.
    await act(async () => {
      await Promise.resolve();
      renderer.update(
        <Harness
          shareId={secondId}
          autoSend
          input={input.ref}
          addCandidates={async () => {
            await Promise.resolve();
          }}
          onChangeText={text => {
            changed.push(text);
          }}
          onDelivered={() => {
            delivered.push('second');
          }}
          onControl={next => {
            control = next;
          }}
        />
      );
    });
    await settle();

    expect(changed).toEqual(['first body']);
    expect(delivered).toEqual(['first']);
    expect(routerMock.setParams).not.toHaveBeenCalled();

    // Readiness returns after the newer share's delivery point. The stale
    // autoSend clear is dispatched, but delivery waits for the rendered prop.
    act(() => {
      routerMock.setReady(true);
    });
    await settle();
    expect(routerMock.setParams).toHaveBeenCalledExactlyOnceWith({
      autoSend: undefined,
    });
    expect(changed).toEqual(['first body']);
    expect(delivered).toEqual(['first']);

    // Route params reach the composer with autoSend gone; delivery can run.
    await act(async () => {
      await Promise.resolve();
      renderer.update(
        <Harness
          shareId={secondId}
          autoSend={false}
          input={input.ref}
          addCandidates={async () => {
            await Promise.resolve();
          }}
          onChangeText={text => {
            changed.push(text);
          }}
          onDelivered={() => {
            delivered.push('second');
          }}
          onControl={next => {
            control = next;
          }}
        />
      );
    });
    await settle();
    expect(changed).toEqual(['first body', 'second body']);
    expect(delivered).toEqual(['first', 'second']);
    expect(routerMock.setParams).toHaveBeenCalledTimes(2);
    expect(routerMock.setParams).toHaveBeenLastCalledWith({
      shareId: undefined,
      autoSend: undefined,
    });
  });
});
