import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { resetNowTickersForTests } from '@/lib/hooks/now-ticker-store';
import { act } from '@/test/renderer';

import {
  button,
  BUTTON,
  type Export,
  mount,
  resetDataExportHarness,
  state,
  texts,
  unmount,
} from './data-export-screen.mounted.test-helpers';
import { ExportRow } from './data-export-row';

/** The ready row every download test starts from. */
function readyExport(): Export[] {
  return [
    { id: 'export-2', status: 'ready', requestedAt: '2026-11-11T10:00:00Z', failureMessage: null },
  ];
}

beforeEach(() => {
  resetDataExportHarness();
});

afterEach(() => {
  unmount();
});

describe('DataExportScreen', () => {
  it('requests an export from the empty list', async () => {
    const root = await mount();

    expect(
      root.findAll(node => Object.is(node.type, 'EmptyState')).map(node => node.props.title)
    ).toEqual(['No exports yet']);

    act(() => {
      (button(root, 'Request export').props.onPress as () => void)();
    });

    expect(state.calls).toEqual([{ name: 'request', input: undefined }]);
  });

  it('offers the download code only for a ready export', async () => {
    state.exports = [
      {
        id: 'export-1',
        status: 'processing',
        requestedAt: '2026-11-12T10:00:00Z',
        failureMessage: null,
      },
      ...readyExport(),
    ];
    const root = await mount();

    expect(button(root, 'Get code')).toBeDefined();
    expect(texts(root)).toEqual(expect.arrayContaining(['Preparing', 'Ready to download']));
  });

  it('shows an expired ready export as expired without offering the download code', async () => {
    state.exports = [
      {
        id: 'export-2',
        status: 'ready',
        requestedAt: '2026-11-11T10:00:00Z',
        failureMessage: null,
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ];
    const root = await mount();

    expect(texts(root)).toContain('Download expired');
    expect(texts(root)).not.toContain('Ready to download');
    expect(() => button(root, 'Get code')).toThrow();
  });

  it('offers the download code for a ready export that has not expired', async () => {
    state.exports = [
      {
        id: 'export-2',
        status: 'ready',
        requestedAt: '2026-11-11T10:00:00Z',
        failureMessage: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ];
    const root = await mount();

    expect(texts(root)).toContain('Ready to download');
    expect(button(root, 'Get code')).toBeDefined();
  });

  it('turns a ready export expired when its deadline passes while mounted', async () => {
    const baseTime = Date.parse('2026-11-11T10:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    try {
      state.exports = [
        {
          id: 'export-2',
          status: 'ready',
          requestedAt: '2026-11-11T09:59:00Z',
          failureMessage: null,
          expiresAt: new Date(baseTime + 15_000).toISOString(),
        },
      ];
      const root = await mount();

      expect(texts(root)).toContain('Ready to download');
      expect(button(root, 'Get code')).toBeDefined();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });

      expect(texts(root)).toContain('Download expired');
      expect(texts(root)).not.toContain('Ready to download');
      expect(() => button(root, 'Get code')).toThrow();
    } finally {
      unmount();
      resetNowTickersForTests();
      vi.useRealTimers();
    }
  });

  it('shows a finalizing export as finishing without offering the download code', async () => {
    state.exports = [
      {
        id: 'export-2',
        status: 'finalizing',
        requestedAt: '2026-11-11T10:00:00Z',
        failureMessage: null,
      },
    ];
    const root = await mount();

    expect(texts(root)).toContain('Finishing');
    expect(() => button(root, 'Get code')).toThrow();
  });

  it('shows a rejected code request under the list while no challenge is open', async () => {
    state.exports = readyExport();
    const root = await mount();

    act(() => {
      (root.findByType(ExportRow).props.onRequestCode as () => void)();
    });
    expect(state.calls).toEqual([{ name: 'requestCode', input: { exportId: 'export-2' } }]);

    act(() => {
      (state.mutations.requestCode as { onError: (error: unknown) => void }).onError(
        new Error('Too many codes requested.')
      );
    });

    // The message renders where the request was raised, with no code field on
    // screen: the old copy could only paint inside the open challenge.
    expect(texts(root)).toContain('Too many codes requested.');
    expect(root.findAll(node => Object.is(node.type, 'FormField'))).toHaveLength(0);
  });

  it('uses the generic retry line when the code request fails without a readable reason', async () => {
    state.exports = readyExport();
    const root = await mount();

    act(() => {
      (root.findByType(ExportRow).props.onRequestCode as () => void)();
    });
    act(() => {
      (state.mutations.requestCode as { onError: (error: unknown) => void }).onError({
        data: { code: 'BAD_REQUEST' },
      });
    });

    // The entry-field copy would name a field that is not on screen yet.
    expect(texts(root)).toContain(i18n.t('queryError.neutralDescription'));
    expect(texts(root)).not.toContain(i18n.t('profile.dataExport.codeRequired'));
  });

  it('surfaces the server reason for a failed export', async () => {
    state.exports = [
      {
        id: 'export-3',
        status: 'failed',
        requestedAt: '2026-11-12T10:00:00Z',
        failureMessage: 'The artifact could not be produced',
      },
    ];
    const root = await mount();

    expect(texts(root)).toContain('The artifact could not be produced');
  });

  it("reserves the release check's centered band before the answer", async () => {
    state.accessPending = true;
    const root = await mount();

    const centered = root.findAll(node => Object.is(node.type, 'CenteredState'));
    expect(centered).toHaveLength(1);
    expect(
      centered[0]?.findAll(node => node.props.testID === 'data-export-release-check')
    ).toHaveLength(1);
    expect(root.findAll(node => Object.is(node.type, 'EmptyState'))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, BUTTON))).toHaveLength(0);
    expect(root.findAll(node => Object.is(node.type, 'Skeleton')).length).toBeGreaterThanOrEqual(3);
  });

  it('starts fetching the export list while the release check is still pending', async () => {
    state.accessPending = true;
    const root = await mount();

    expect(state.listEnabled).toBe(true);
    expect(root.findAll(node => Object.is(node.type, 'CenteredState'))).toHaveLength(1);
    expect(root.findAll(node => Object.is(node.type, BUTTON))).toHaveLength(0);
  });

  it('disables the export list when the feature is not released', async () => {
    state.access = { enabled: false };
    await mount();

    expect(state.listEnabled).toBe(false);
  });

  it('enables the export list when the feature is released', async () => {
    state.access = { enabled: true };
    await mount();

    expect(state.listEnabled).toBe(true);
  });

  it('explains when the feature is not released to this account', async () => {
    state.access = { enabled: false };
    const root = await mount();

    const notice = root.findAll(node => Object.is(node.type, 'EmptyState'));
    expect(notice.map(node => node.props.title)).toEqual([
      i18n.t('profile.dataExport.unavailableTitle'),
    ]);
    expect(notice[0]?.props.placement).toBe('center');
    expect(root.findAll(node => Object.is(node.type, BUTTON))).toHaveLength(0);
  });

  it('keeps a retry when the release check fails', async () => {
    state.accessError = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });

  it('keeps a retry when the export list fails', async () => {
    state.listError = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, 'QueryError'))).toHaveLength(1);
  });
});
