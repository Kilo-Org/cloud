import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';

import {
  announcingToast,
  button,
  type Export,
  mount,
  resetDataExportHarness,
  shareDataExport,
  state,
  texts,
  unmount,
} from './data-export-screen.mounted.test-helpers';

/** The callbacks a screen hands to `mutationOptions`, invoked by a test. */
type Handlers = {
  onSuccess?: (result: unknown, input: unknown) => void;
  onError?: (error: Error) => void;
};

function handlersFor(kind: string): Handlers {
  const handlers = state.mutations[kind];
  if (!handlers) {
    throw new Error(`no ${kind} mutation was created`);
  }
  return handlers as Handlers;
}

function codeField(root: ReactTestRenderer['root']) {
  const [field] = root.findAll(node => Object.is(node.type, 'FormField'));
  if (!field) {
    throw new Error('missing download code field');
  }
  return field;
}

/** The ready row every code-entry test starts from. */
const READY_EXPORT: Export = {
  id: 'export-2',
  status: 'ready',
  requestedAt: '2026-11-11T10:00:00Z',
  expiresAt: null,
  failureMessage: null,
};

const CODE_SENT = { challengeId: 'challenge-1', expiresInMinutes: 15 };

/**
 * Requests the download code for the ready export and settles the answer, which
 * is the state every code-entry test starts from.
 */
function openCodeStep(root: ReactTestRenderer['root']): void {
  act(() => {
    (button(root, 'Get code').props.onPress as () => void)();
  });
  act(() => {
    handlersFor('requestCode').onSuccess?.(CODE_SENT, { exportId: 'export-2' });
  });
}

beforeEach(() => {
  resetDataExportHarness();
  vi.mocked(announcingToast.error).mockClear();
  vi.mocked(shareDataExport).mockReset();
});

afterEach(() => {
  unmount();
});

describe('DataExportScreen code entry', () => {
  it('asks for a code and shows the field once it is sent', async () => {
    state.exports = [READY_EXPORT];
    const root = await mount();

    act(() => {
      (button(root, 'Get code').props.onPress as () => void)();
    });
    expect(state.calls).toEqual([{ name: 'requestCode', input: { exportId: 'export-2' } }]);
    expect(root.findAll(node => Object.is(node.type, 'FormField'))).toHaveLength(0);

    act(() => {
      handlersFor('requestCode').onSuccess?.(CODE_SENT, { exportId: 'export-2' });
    });

    expect(root.findAll(node => Object.is(node.type, 'FormField'))).toHaveLength(1);
  });

  it('sends the entered code to exchange for the download', async () => {
    state.exports = [READY_EXPORT];
    const root = await mount();

    openCodeStep(root);
    act(() => {
      (codeField(root).props.onChangeText as (value: string) => void)('12345678');
    });
    act(() => {
      (button(root, 'Download file').props.onPress as () => void)();
    });

    expect(state.calls.at(-1)).toEqual({
      name: 'download',
      input: { exportId: 'export-2', code: '12345678', challengeId: 'challenge-1' },
    });
  });

  it('refuses a code that is not eight digits', async () => {
    state.exports = [READY_EXPORT];
    const root = await mount();

    openCodeStep(root);
    act(() => {
      (codeField(root).props.onChangeText as (value: string) => void)('1234');
    });
    act(() => {
      (button(root, 'Download file').props.onPress as () => void)();
    });

    expect(state.calls.at(-1)?.name).toBe('requestCode');
    expect(announcingToast.error).toHaveBeenCalledWith('Enter the code from the email.');
    expect(state.toastError).not.toHaveBeenCalled();
    expect(
      root
        .findAll(node => Object.is(node.type, 'AccessibleStatus'))
        .filter(node => node.props.message != null)
    ).toHaveLength(0);
  });

  it('closes the code form once the code has been spent', async () => {
    state.exports = [READY_EXPORT];
    const root = await mount();
    openCodeStep(root);

    act(() => {
      handlersFor('download').onSuccess?.(
        { downloadUrl: 'https://stub.test/artifact' },
        { exportId: 'export-2', code: '12345678', challengeId: 'challenge-1' }
      );
    });

    expect(root.findAll(node => Object.is(node.type, 'FormField'))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, 'Button'))).toHaveLength(2);
  });

  it('never renders the request schema payload when the server rejects a code', async () => {
    state.exports = [READY_EXPORT];
    const root = await mount();

    openCodeStep(root);
    act(() => {
      handlersFor('download').onError?.(new Error('[{"code":"invalid_format","path":["code"]}]'));
    });

    expect(texts(root)).toContain('Enter the code from the email.');
    expect(texts(root)).not.toContainEqual(expect.stringContaining('invalid_format'));
  });

  it('shows a rejected code beside the field', async () => {
    state.exports = [READY_EXPORT];
    const root = await mount();

    openCodeStep(root);
    act(() => {
      handlersFor('download').onError?.(new Error('That code has expired'));
    });

    expect(texts(root)).toContain('That code has expired');
    expect(
      root.findAll(node => Object.is(node.type, 'AccessibleStatus')).map(node => node.props.message)
    ).toContain('That code has expired');
  });

  it('announces a download failure after the code is spent', async () => {
    vi.mocked(shareDataExport).mockRejectedValueOnce(new Error('share unavailable'));
    state.exports = [READY_EXPORT];
    const root = await mount();
    openCodeStep(root);

    const onSuccess = handlersFor('download').onSuccess as (
      result: unknown,
      input: unknown
    ) => Promise<void>;
    await act(async () => {
      await onSuccess(
        { downloadUrl: 'https://stub.test/artifact' },
        { exportId: 'export-2', code: '12345678', challengeId: 'challenge-1' }
      );
    });

    expect(announcingToast.error).toHaveBeenCalledWith('Download failed');
    expect(state.toastError).not.toHaveBeenCalled();
  });
});
