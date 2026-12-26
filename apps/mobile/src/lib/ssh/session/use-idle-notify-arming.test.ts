import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { clearIdleNotify, setIdleNotify, useIdleNotify } from './idle-notify';
import { useIdleNotifyArming } from './use-idle-notify-arming';

const sshMock = vi.hoisted(() => ({
  armed: new Set<string>(),
  listeners: new Set<(notice: { shellId: string }) => void>(),
  isIdleNotifyArmed: vi.fn<(shellId: string) => boolean>(),
  notifyWhenIdle: vi.fn<(shellId: string, quietMs: number, texts: unknown) => boolean>(),
  cancelIdleNotify: vi.fn<(shellId: string) => boolean>(),
  addSshListener:
    vi.fn<(event: string, listener: (notice: { shellId: string }) => void) => { remove(): void }>(),
  emitCommandFinished(shellId: string) {
    for (const listener of sshMock.listeners) {
      listener({ shellId });
    }
  },
}));

const sshPackageMock = vi.hoisted(() => ({
  fn: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('@/lib/ssh/native', () => ({ sshPackage: () => sshPackageMock.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

type ProbeProps = {
  sessionId: string;
  shellId: string | null;
  phase: 'connected' | 'connecting' | null;
};

function Probe({ sessionId, shellId, phase }: ProbeProps) {
  useIdleNotifyArming(sessionId, shellId, phase);
  const notify = useIdleNotify(sessionId);
  return createElement('probe', { notify });
}

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

async function mountProbe(props: ProbeProps): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(() => {
    ref.current = TestRenderer.create(createElement(Probe, props));
  });
  await settle();
  if (ref.current === undefined) {
    throw new Error('idle-notify probe did not mount');
  }
  mounted = ref.current;
  return ref.current;
}

async function updateProbe(
  renderer: TestRenderer.ReactTestRenderer,
  props: ProbeProps
): Promise<void> {
  await act(() => {
    renderer.update(createElement(Probe, props));
  });
  await settle();
}

function toggleFor(renderer: TestRenderer.ReactTestRenderer): boolean {
  const node = renderer.root.findByType('probe' as never);
  return node.props.notify as boolean;
}

beforeEach(() => {
  clearIdleNotify();
  sshMock.armed.clear();
  sshMock.listeners.clear();

  sshMock.isIdleNotifyArmed.mockReset();
  sshMock.isIdleNotifyArmed.mockImplementation(shellId => sshMock.armed.has(shellId));
  sshMock.notifyWhenIdle.mockReset();
  sshMock.notifyWhenIdle.mockImplementation(shellId => {
    sshMock.armed.add(shellId);
    return true;
  });
  sshMock.cancelIdleNotify.mockReset();
  sshMock.cancelIdleNotify.mockImplementation(shellId => sshMock.armed.delete(shellId));
  sshMock.addSshListener.mockReset();
  sshMock.addSshListener.mockImplementation((event, listener) => {
    if (event !== 'onCommandFinished') {
      throw new Error(`unexpected event: ${event}`);
    }
    sshMock.listeners.add(listener);
    return {
      remove: () => {
        sshMock.listeners.delete(listener);
      },
    };
  });

  sshPackageMock.fn.mockReset();
  sshPackageMock.fn.mockResolvedValue(sshMock);
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
  clearIdleNotify();
});

describe('useIdleNotifyArming', () => {
  it('arms a connected enabled shell once and re-arms after its one-shot completes', async () => {
    setIdleNotify('session-1', true);
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });

    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(1);
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledWith('shell-1', 5000, {
      title: 'ssh.session.commandFinished',
    });
    expect(sshMock.armed.has('shell-1')).toBe(true);
    expect(sshMock.listeners.size).toBe(1);
    expect(toggleFor(renderer)).toBe(true);

    await act(() => {
      sshMock.armed.delete('shell-1');
      sshMock.emitCommandFinished('shell-2');
    });
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(1);

    await act(() => {
      sshMock.armed.delete('shell-1');
      sshMock.emitCommandFinished('shell-1');
    });
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(2);
    expect(sshMock.notifyWhenIdle).toHaveBeenLastCalledWith('shell-1', 5000, {
      title: 'ssh.session.commandFinished',
    });
    expect(sshMock.armed.has('shell-1')).toBe(true);
  });

  it('restores an already armed native watch into the toggle after a reload', async () => {
    sshMock.armed.add('shell-1');
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });

    expect(toggleFor(renderer)).toBe(true);
    expect(sshMock.notifyWhenIdle).not.toHaveBeenCalled();
  });

  it('does not duplicate arming and re-arms after completion', async () => {
    setIdleNotify('session-1', true);
    sshMock.armed.add('shell-1');
    await mountProbe({ sessionId: 'session-1', shellId: 'shell-1', phase: 'connected' });

    expect(sshMock.notifyWhenIdle).not.toHaveBeenCalled();

    await act(() => {
      sshMock.armed.delete('shell-1');
      sshMock.emitCommandFinished('shell-1');
    });
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(1);
    expect(sshMock.armed.has('shell-1')).toBe(true);
  });

  it('cancels when the toggle turns off and re-arms when turned on', async () => {
    setIdleNotify('session-1', true);
    await mountProbe({ sessionId: 'session-1', shellId: 'shell-1', phase: 'connected' });
    expect(sshMock.armed.has('shell-1')).toBe(true);

    await act(() => {
      setIdleNotify('session-1', false);
    });
    await settle();

    expect(sshMock.cancelIdleNotify).toHaveBeenCalledWith('shell-1');
    expect(sshMock.armed.has('shell-1')).toBe(false);
    expect(sshMock.listeners.size).toBe(0);

    await act(() => {
      setIdleNotify('session-1', true);
    });
    await settle();

    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(2);
    expect(sshMock.armed.has('shell-1')).toBe(true);
  });

  it('cancels the native watch when session-scoped toggle state is cleared', async () => {
    setIdleNotify('session-1', true);
    await mountProbe({ sessionId: 'session-1', shellId: 'shell-1', phase: 'connected' });
    expect(sshMock.armed.has('shell-1')).toBe(true);

    await act(() => {
      clearIdleNotify();
    });
    await settle();

    expect(sshMock.cancelIdleNotify).toHaveBeenCalledWith('shell-1');
    expect(sshMock.armed.has('shell-1')).toBe(false);
  });

  it('leaves a live native watch alone when the screen unmounts', async () => {
    setIdleNotify('session-1', true);
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(sshMock.armed.has('shell-1')).toBe(true);

    await act(() => {
      renderer.unmount();
    });
    mounted = undefined;
    await settle();

    expect(sshMock.cancelIdleNotify).not.toHaveBeenCalled();
    expect(sshMock.armed.has('shell-1')).toBe(true);
  });

  it('cancels the previous shell when its toggle clears after the shell goes away', async () => {
    setIdleNotify('session-1', true);
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(sshMock.armed.has('shell-1')).toBe(true);

    await updateProbe(renderer, {
      sessionId: 'session-1',
      shellId: null,
      phase: 'connected',
    });
    expect(sshMock.cancelIdleNotify).not.toHaveBeenCalled();

    await act(() => {
      clearIdleNotify();
    });
    await settle();

    expect(sshMock.cancelIdleNotify).toHaveBeenCalledWith('shell-1');
    expect(sshMock.armed.has('shell-1')).toBe(false);
  });

  it('cancels the previous shell when the shell and toggle clear together', async () => {
    setIdleNotify('session-1', true);
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(sshMock.armed.has('shell-1')).toBe(true);

    await act(() => {
      clearIdleNotify();
      renderer.update(
        createElement(Probe, {
          sessionId: 'session-1',
          shellId: null,
          phase: 'connected',
        })
      );
    });
    await settle();

    expect(sshMock.cancelIdleNotify).toHaveBeenCalledWith('shell-1');
    expect(sshMock.armed.has('shell-1')).toBe(false);
  });

  it('keeps an armed watch when moving to a session without a shell', async () => {
    sshMock.armed.add('shell-1');
    setIdleNotify('session-1', true);
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });

    await updateProbe(renderer, {
      sessionId: 'session-2',
      shellId: null,
      phase: 'connected',
    });

    expect(sshMock.cancelIdleNotify).not.toHaveBeenCalled();
    expect(sshMock.armed.has('shell-1')).toBe(true);
  });

  it('ignores stale async arming attempts after the shell changes', async () => {
    const gate = Promise.withResolvers<typeof sshMock>();
    sshPackageMock.fn.mockReset();
    sshPackageMock.fn.mockReturnValue(gate.promise);
    setIdleNotify('session-1', true);

    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    await updateProbe(renderer, {
      sessionId: 'session-1',
      shellId: 'shell-2',
      phase: 'connected',
    });

    gate.resolve(sshMock);
    await settle();

    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(1);
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledWith('shell-2', 5000, {
      title: 'ssh.session.commandFinished',
    });
  });

  it('does not arm while disabled or disconnected, and arms once connected', async () => {
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(sshMock.notifyWhenIdle).not.toHaveBeenCalled();
    expect(sshMock.cancelIdleNotify).not.toHaveBeenCalled();

    await updateProbe(renderer, {
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connecting',
    });
    await act(() => {
      setIdleNotify('session-1', true);
    });
    await settle();
    expect(sshMock.notifyWhenIdle).not.toHaveBeenCalled();

    await updateProbe(renderer, {
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(1);
    expect(sshMock.armed.has('shell-1')).toBe(true);
  });

  it('keeps another session watch when switching to a disabled session', async () => {
    sshMock.armed.add('shell-2');
    setIdleNotify('session-1', true);
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(sshMock.armed.has('shell-1')).toBe(true);

    await updateProbe(renderer, {
      sessionId: 'session-2',
      shellId: 'shell-2',
      phase: 'connected',
    });

    expect(sshMock.cancelIdleNotify).not.toHaveBeenCalled();
    expect(sshMock.armed.has('shell-2')).toBe(true);
    expect(toggleFor(renderer)).toBe(true);
    expect(sshMock.listeners.size).toBe(1);
  });

  it('ignores a pending reload reconcile after the toggle is turned back off', async () => {
    sshMock.armed.add('shell-1');
    const gate = Promise.withResolvers<typeof sshMock>();
    sshPackageMock.fn.mockReset();
    sshPackageMock.fn.mockReturnValue(gate.promise);
    const renderer = await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(toggleFor(renderer)).toBe(false);

    await act(() => {
      setIdleNotify('session-1', true);
    });
    await act(() => {
      setIdleNotify('session-1', false);
    });

    gate.resolve(sshMock);
    await settle();

    expect(toggleFor(renderer)).toBe(false);
    expect(sshMock.cancelIdleNotify).toHaveBeenCalledWith('shell-1');
    expect(sshMock.armed.has('shell-1')).toBe(false);
    expect(sshMock.notifyWhenIdle).not.toHaveBeenCalled();
  });

  it('contains arming failures raised from the completion callback', async () => {
    setIdleNotify('session-1', true);
    await mountProbe({
      sessionId: 'session-1',
      shellId: 'shell-1',
      phase: 'connected',
    });
    expect(sshMock.armed.has('shell-1')).toBe(true);

    sshMock.isIdleNotifyArmed.mockImplementationOnce(() => {
      throw new Error('context lost');
    });
    await act(() => {
      sshMock.armed.delete('shell-1');
      sshMock.emitCommandFinished('shell-1');
    });
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(1);

    sshMock.notifyWhenIdle.mockImplementationOnce(() => {
      throw new Error('module torn down');
    });
    await act(() => {
      sshMock.armed.delete('shell-1');
      sshMock.emitCommandFinished('shell-1');
    });
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(2);

    await act(() => {
      sshMock.armed.delete('shell-1');
      sshMock.emitCommandFinished('shell-1');
    });
    expect(sshMock.notifyWhenIdle).toHaveBeenCalledTimes(3);
    expect(sshMock.armed.has('shell-1')).toBe(true);
  });
});
