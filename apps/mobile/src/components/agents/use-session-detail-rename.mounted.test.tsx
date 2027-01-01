import { createElement } from 'react';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { kiloId } from '@kilocode/cloud-agent-sdk/test-helpers';

import { useSessionDetailRename } from './use-session-detail-rename';

const SESSION_ID = kiloId('ses_rename_live_title');
const OTHER_SESSION_ID = kiloId('ses_rename_live_title_other');

type SessionUpdatedPayload = {
  source: 'v2';
  session: { sessionId: string; title: string | null };
};

const mocks = vi.hoisted(() => {
  const listeners = new Set<(payload: SessionUpdatedPayload) => void>();
  return {
    listeners,
    renameSessionAsync: vi.fn<(sessionId: string, title: string) => Promise<void>>(async () => {
      await Promise.resolve();
    }),
    connection: {
      onSessionEvent: (
        event: string,
        listener: (payload: SessionUpdatedPayload) => void
      ): (() => void) => {
        if (event !== 'session.updated') {
          return () => undefined;
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
});

vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: () => mocks.connection,
}));
vi.mock('@/lib/hooks/use-session-mutations', () => ({
  useSessionMutations: () => ({ renameSessionAsync: mocks.renameSessionAsync }),
}));

type RenameApi = ReturnType<typeof useSessionDetailRename>;
type Renderer = TestRenderer.ReactTestRenderer;

type ProbeProps = {
  sessionId: KiloSessionId;
  serverTitle: string | undefined;
  api: { current: RenameApi | undefined };
};

function Probe({ sessionId, serverTitle, api }: ProbeProps) {
  const rename = useSessionDetailRename({
    sessionId,
    isLoaded: true,
    serverTitle,
    fallbackTitle: 'Fallback title',
  });
  api.current = rename;
  return createElement('RenameProbe', {
    title: rename.title,
    isModalOpen: rename.isModalOpen,
    modalInitialValue: rename.modalInitialValue,
  });
}

function probeNode(renderer: Renderer): ReactTestInstance {
  const node = renderer.root.findAll(item => Object.is(item.type, 'RenameProbe'))[0];
  if (!node) {
    throw new Error('RenameProbe was not rendered');
  }
  return node;
}

function probeValue(renderer: Renderer) {
  const props = probeNode(renderer).props;
  return {
    title: props.title as string,
    isModalOpen: props.isModalOpen as boolean,
    modalInitialValue: props.modalInitialValue as string,
  };
}

function mount(
  serverTitle: string | undefined,
  sessionId: KiloSessionId = SESSION_ID
): { renderer: Renderer; api: { current: RenameApi | undefined }; props: ProbeProps } {
  const api: { current: RenameApi | undefined } = { current: undefined };
  const props: ProbeProps = { sessionId, serverTitle, api };
  const mounted: { current: Renderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(Probe, props));
  });
  const renderer = mounted.current;
  if (renderer === undefined) {
    throw new Error('renderer was not created');
  }
  return { renderer, api, props };
}

function rerender(renderer: Renderer, props: ProbeProps, serverTitle: string | undefined) {
  const next = { ...props, serverTitle };
  act(() => {
    renderer.update(createElement(Probe, next));
  });
  props.serverTitle = serverTitle;
}

function emitSessionTitle(sessionId: KiloSessionId, title: string | null) {
  act(() => {
    for (const listener of mocks.listeners) {
      listener({
        source: 'v2',
        session: { sessionId, title },
      });
    }
  });
}

describe('useSessionDetailRename live title overrides', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.listeners.clear();
    mocks.renameSessionAsync.mockClear();
  });

  it('shows a live session.updated title while the authoritative title is unchanged', () => {
    const { renderer } = mount('Server title');

    emitSessionTitle(SESSION_ID, 'Live title');

    expect(probeValue(renderer).title).toBe('Live title');
    expect(mocks.listeners.size).toBe(1);
  });

  it('replaces and discards a live override when the authoritative title changes', () => {
    const { renderer, props } = mount('Server title');
    emitSessionTitle(SESSION_ID, 'Live title');
    expect(probeValue(renderer).title).toBe('Live title');

    rerender(renderer, props, 'Updated server title');

    expect(probeValue(renderer).title).toBe('Updated server title');

    emitSessionTitle(SESSION_ID, 'New live title');
    expect(probeValue(renderer).title).toBe('New live title');
  });

  it('clears rename modal state when an authoritative title matches the live one', () => {
    const { renderer, props, api } = mount('Server title');
    emitSessionTitle(SESSION_ID, 'Shared title');
    act(() => {
      api.current?.openModal();
    });
    expect(probeValue(renderer).isModalOpen).toBe(true);

    rerender(renderer, props, 'Shared title');

    expect(probeValue(renderer)).toEqual({
      title: 'Shared title',
      isModalOpen: false,
      modalInitialValue: 'Shared title',
    });
  });

  it('replaces a successful optimistic rename with a newer live title', async () => {
    const { renderer, api } = mount('Server title');
    act(() => {
      api.current?.openModal();
    });
    await act(async () => {
      await api.current?.submit('Optimistic title');
    });
    expect(probeValue(renderer).title).toBe('Optimistic title');

    emitSessionTitle(SESSION_ID, 'Live title');

    expect(probeValue(renderer).title).toBe('Live title');
  });

  it('clears the live override when switching sessions', () => {
    const { renderer, props } = mount('Server title');
    emitSessionTitle(SESSION_ID, 'Live title');
    expect(probeValue(renderer).title).toBe('Live title');

    act(() => {
      renderer.update(createElement(Probe, { ...props, sessionId: OTHER_SESSION_ID }));
    });

    expect(probeValue(renderer).title).toBe('Server title');
  });
});
