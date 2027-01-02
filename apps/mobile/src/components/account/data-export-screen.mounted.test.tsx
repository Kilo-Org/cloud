import { createElement, Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  announcingToast,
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

type RowExport = Parameters<typeof ExportRow>[0]['dataExport'];

function rowExport(overrides: Partial<RowExport>): RowExport {
  const row: RowExport = {
    id: 'export-6',
    subjectType: 'user',
    organizationId: null,
    organizationName: null,
    status: 'ready',
    requestedAt: '2026-11-12T09:00:00Z',
    startedAt: null,
    completedAt: null,
    expiresAt: null,
    sizeBytes: null,
    rowCount: null,
    failureMessage: null,
    ...overrides,
  };
  return row;
}

function mountRow(dataExport: RowExport) {
  return renderWithProviders(
    createElement(ExportRow, {
      dataExport,
      requestingCode: false,
      onRequestCode: () => undefined,
    })
  );
}

function downloadButtons(root: ReactTestRenderer['root']) {
  return root.findAll(
    node =>
      Object.is(node.type, BUTTON) &&
      node.findAll(child => child.props.children === 'Get code').length > 0
  );
}

/** The ready row every download test starts from. */
function readyExport(): Export[] {
  return [
    {
      id: 'export-2',
      status: 'ready',
      requestedAt: '2026-11-11T10:00:00Z',
      expiresAt: null,
      failureMessage: null,
    },
  ];
}

beforeEach(() => {
  resetDataExportHarness();
  vi.mocked(announcingToast.error).mockClear();
});

afterEach(() => {
  unmount();
});

describe('DataExportScreen', () => {
  it('announces a rejected export request', async () => {
    await mount();

    act(() => {
      (state.mutations.request as { onError: (error: Error) => void }).onError(
        new Error('Export unavailable.')
      );
    });

    expect(announcingToast.error).toHaveBeenCalledWith('Export unavailable.');
    expect(state.toastError).not.toHaveBeenCalled();
  });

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
        expiresAt: null,
        failureMessage: null,
      },
      ...readyExport(),
    ];
    const root = await mount();

    expect(button(root, 'Get code')).toBeDefined();
    expect(texts(root)).toEqual(expect.arrayContaining(['Preparing', 'Ready to download']));
  });

  it('shows an expired ready export as expired without a download-code button', async () => {
    state.exports = [
      {
        id: 'export-4',
        status: 'ready',
        requestedAt: '2026-11-12T10:00:00Z',
        expiresAt: '2020-01-01T00:00:00Z',
        failureMessage: null,
      },
    ];
    const root = await mount();

    expect(texts(root)).toContain('Download expired');
    expect(
      root.findAll(
        node =>
          Object.is(node.type, BUTTON) &&
          node.findAll(child => child.props.children === 'Get code').length > 0
      )
    ).toHaveLength(0);
  });

  it('expires a ready export when its deadline passes while the list stays open', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-12T10:00:00Z'));
      state.exports = [
        {
          id: 'export-5',
          status: 'ready',
          requestedAt: '2026-11-12T09:00:00Z',
          expiresAt: '2026-11-12T10:05:00Z',
          failureMessage: null,
        },
      ];
      const root = await mount();

      expect(texts(root)).toContain('Ready to download');
      expect(button(root, 'Get code')).toBeDefined();

      act(() => {
        vi.advanceTimersByTime(5 * 60_000);
      });

      expect(texts(root)).toContain('Download expired');
      expect(
        root.findAll(
          node =>
            Object.is(node.type, BUTTON) &&
            node.findAll(child => child.props.children === 'Get code').length > 0
        )
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a row expired when it turns ready after its deadline has passed', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-12T10:00:00Z'));
      const view = await mountRow(rowExport({ status: 'processing', expiresAt: null }));
      try {
        expect(texts(view.renderer.root)).toContain('Preparing');

        vi.setSystemTime(new Date('2026-11-12T10:05:00Z'));
        const ready = rowExport({ status: 'ready', expiresAt: '2026-11-12T10:02:00Z' });
        act(() => {
          view.renderer.update(
            createElement(ExportRow, {
              dataExport: ready,
              requestingCode: false,
              onRequestCode: () => undefined,
            })
          );
        });

        expect(texts(view.renderer.root)).toContain('Download expired');
        expect(downloadButtons(view.renderer.root)).toHaveLength(0);
      } finally {
        view.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops updating once a ready row is expired even as the clock keeps moving', async () => {
    vi.useFakeTimers();
    const restoreClock = vi.spyOn(Date, 'now');
    try {
      const start = Date.parse('2026-11-12T10:00:00Z');
      vi.setSystemTime(start);
      let now = start;
      let clockReads = 0;
      restoreClock.mockImplementation(() => {
        const value = now;
        // Keep time moving between renders and effects without letting a broken
        // effect loop forever; the cap only bounds a failing implementation.
        if (clockReads < 100) {
          now += 1;
          clockReads += 1;
        }
        return value;
      });

      let commits = 0;
      const view = await renderWithProviders(
        createElement(
          Profiler,
          {
            id: 'expired-export-row',
            onRender: () => {
              commits += 1;
            },
          },
          createElement(ExportRow, {
            dataExport: rowExport({
              status: 'ready',
              expiresAt: '2026-11-12T09:59:00Z',
            }),
            requestingCode: false,
            onRequestCode: () => undefined,
          })
        )
      );
      try {
        expect(texts(view.renderer.root)).toContain('Download expired');
        expect(downloadButtons(view.renderer.root)).toHaveLength(0);
        expect(commits).toBe(1);
        expect(vi.getTimerCount()).toBe(0);

        now += 60_000;
        act(() => {
          vi.advanceTimersByTime(60_000);
        });

        expect(commits).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        view.unmount();
      }
    } finally {
      restoreClock.mockRestore();
      vi.useRealTimers();
    }
  });

  it('schedules a transitioning ready row from the current time', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-12T10:00:00Z'));
      const view = await mountRow(rowExport({ status: 'processing', expiresAt: null }));
      try {
        vi.setSystemTime(new Date('2026-11-12T10:04:00Z'));
        const ready = rowExport({ status: 'ready', expiresAt: '2026-11-12T10:05:00Z' });
        act(() => {
          view.renderer.update(
            createElement(ExportRow, {
              dataExport: ready,
              requestingCode: false,
              onRequestCode: () => undefined,
            })
          );
        });
        expect(downloadButtons(view.renderer.root)).toHaveLength(1);

        act(() => {
          vi.advanceTimersByTime(60_000);
        });

        expect(texts(view.renderer.root)).toContain('Download expired');
        expect(downloadButtons(view.renderer.root)).toHaveLength(0);
      } finally {
        view.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['an unparseable date', 'not-a-date'],
  ])('keeps a ready row downloadable when expiresAt is %s', async (_label, expiresAt) => {
    const view = await mountRow(rowExport({ status: 'ready', expiresAt }));
    try {
      expect(texts(view.renderer.root)).toContain('Ready to download');
      expect(downloadButtons(view.renderer.root)).toHaveLength(1);
    } finally {
      view.unmount();
    }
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
    expect(
      root.findAll(node => Object.is(node.type, 'AccessibleStatus')).map(node => node.props.message)
    ).toContain('Too many codes requested.');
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
        expiresAt: null,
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
