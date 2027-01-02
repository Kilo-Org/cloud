import { type NativeSessionConnection } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createdSession, mergeSessionPage, sendNativePrompt, transcriptText } from './projections';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

function connection() {
  return {
    clear: vi.fn(),
    sendMessage: vi
      .fn<NativeSessionConnection['sendMessage']>()
      .mockResolvedValue('message-command'),
    sendCommand: vi.fn<NativeSessionConnection['sendCommand']>().mockResolvedValue('slash-command'),
  };
}

describe('native prompt dispatch', () => {
  it('keeps /clear local and never submits a command or prompt', async () => {
    const remote = connection();
    expect(await sendNativePrompt(remote, ' /clear ', true)).toBe('');
    expect(remote.clear).toHaveBeenCalledOnce();
    expect(remote.sendMessage).not.toHaveBeenCalled();
    expect(remote.sendCommand).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'passes queueIfOffline=%s only to a normal prompt',
    async queueIfOffline => {
      const remote = connection();
      expect(await sendNativePrompt(remote, ' hello ', queueIfOffline)).toBe('message-command');
      expect(remote.sendMessage).toHaveBeenCalledExactlyOnceWith('hello', { queueIfOffline });
    }
  );

  it.each(['compact', 'new', 'skill', 'models', 'agents'])(
    'dispatches safe /%s through the SDK',
    async command => {
      const remote = connection();
      await sendNativePrompt(remote, `/${command} example argument`, true);
      expect(remote.sendCommand).toHaveBeenCalledExactlyOnceWith(command, 'example argument');
      expect(remote.sendMessage).not.toHaveBeenCalled();
    }
  );

  it('rejects unknown commands without turning them into a prompt', async () => {
    const remote = connection();
    await expect(sendNativePrompt(remote, '/shell rm', true)).rejects.toThrow(
      'nativeRemote.unsafeCommand'
    );
    expect(remote.sendMessage).not.toHaveBeenCalled();
    expect(remote.sendCommand).not.toHaveBeenCalled();
  });
});

describe('native inventory session pages', () => {
  it('replaces sessions on a first page load', () => {
    const existing = [{ sessionID: 's-1' }] as Parameters<typeof mergeSessionPage>[0];
    const items = [{ sessionID: 's-2' }] as Parameters<typeof mergeSessionPage>[0];
    expect(mergeSessionPage(existing, items, false)).toEqual(items);
  });

  it('appends paginated sessions while replacing matching IDs in place', () => {
    const existing = [{ sessionID: 's-1' }, { sessionID: 's-2' }] as Parameters<
      typeof mergeSessionPage
    >[0];
    const items = [{ sessionID: 's-2' }, { sessionID: 's-3' }] as Parameters<
      typeof mergeSessionPage
    >[0];
    expect(mergeSessionPage(existing, items, true).map(item => item.sessionID)).toEqual([
      's-1',
      's-2',
      's-3',
    ]);
  });
});

describe('native runner replies and transcript', () => {
  it('reads the successful create session outcome', () => {
    expect(createdSession({ status: 'succeeded', result: { sessionID: 'ses-created' } })).toBe(
      'ses-created'
    );
  });
  it.each([{ sessionID: '' }, {}])(
    'rejects a successful create session outcome without a session ID (%o)',
    result => {
      expect(() => createdSession({ status: 'succeeded', result })).toThrow(
        'nativeRemote.invalidReply'
      );
    }
  );
  it('distinguishes ambiguous creation from a failed or invalid reply', () => {
    expect(() => createdSession({ status: 'unknown' })).toThrow('nativeRemote.creationUnknown');
    expect(() => createdSession({ status: 'failed', error: { message: 'Host refused' } })).toThrow(
      'Host refused'
    );
    expect(() => createdSession({ status: 'succeeded', result: {} })).toThrow(
      'nativeRemote.invalidReply'
    );
    expect(() => createdSession(null)).toThrow('nativeRemote.invalidReply');
  });
  it('renders snapshot and streamed text parts while retaining other native parts', () => {
    expect(transcriptText([{ type: 'text', text: 'Hello' }, { text: 'world' }])).toBe(
      'Hello\nworld'
    );
    expect(transcriptText({ type: 'tool', state: 'running' })).toContain('running');
    expect(transcriptText('delta')).toBe('delta');
  });
});
