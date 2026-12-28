import { QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';
import { type DeviceBudget } from '@/lib/chat/device-fit';
import { ggufDownloadActions, useGgufFileState } from '@/lib/chat/gguf-models';
import { PROGRESS_THROTTLE_MS } from '@/lib/chat/gguf-transfer-progress';
import { useChatModelOptions } from '@/lib/chat/use-chat-model-options';
import { useDeviceBudget } from '@/lib/chat/use-hf-catalog';

import { GgufDownloadControls } from './gguf-model-section';

const native = vi.hoisted(() => {
  let settle: ((value: null) => void) | undefined = undefined;
  return {
    files: new Map<string, number>([['models.json', 0]]),
    indexText: '[]',
    availableDiskSpace: 8_000_000_000,
    onProgress: undefined as
      | ((progress: { bytesWritten: number; totalBytes: number }) => void)
      | undefined,
    task: {
      downloadAsync: () =>
        new Promise<null>(resolve => {
          settle = resolve;
        }),
      resumeAsync: () =>
        new Promise<null>(resolve => {
          settle = resolve;
        }),
      pause: vi.fn(),
      cancel: vi.fn(() => {
        settle?.(null);
        settle = undefined;
      }),
    },
  };
});

vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: { OS: 'ios' },
  View: 'View',
}));
vi.mock('expo', () => ({
  requireNativeModule: () => ({ sha256File: () => Promise.resolve('a'.repeat(64)) }),
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA256' },
  digestStringAsync: () => Promise.resolve('digest'),
}));
vi.mock('llama.rn', () => ({ initLlama: vi.fn() }));
vi.mock('expo-file-system', () => {
  function MockDirectory() {
    return {
      exists: true,
      create: () => undefined,
      list: () => [...native.files.keys()].map(name => ({ name })),
    };
  }
  const MockFile = Object.assign(
    function MockFile(_directory: unknown, name: string) {
      return {
        name,
        get exists() {
          return native.files.has(name);
        },
        get size() {
          return native.files.get(name) ?? 0;
        },
        get uri() {
          return `/documents/gguf-models/${name}`;
        },
        delete: () => {
          native.files.delete(name);
        },
        moveSync: () => undefined,
        textSync: () => native.indexText,
        writeSync: (text: string) => {
          native.indexText = text;
        },
      };
    },
    {
      createDownloadTask: (
        _url: string,
        file: { name: string },
        options: {
          onProgress: (progress: { bytesWritten: number; totalBytes: number }) => void;
        }
      ) => {
        const { name } = file;
        native.onProgress = progress => {
          native.files.set(name, progress.bytesWritten);
          options.onProgress(progress);
        };
        return native.task;
      },
    }
  );
  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: {
      document: '/documents',
      get availableDiskSpace() {
        return native.availableDiskSpace;
      },
    },
  };
});

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/icons', () => ({ PackageSearch: 'PackageSearch' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/components/chat/backend-provider-choices', () => ({
  BackendProviderChoice: 'BackendProviderChoice',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#666666' }),
}));

function ChatOptionsProbe({ onRender }: Readonly<{ onRender: () => void }>) {
  useChatModelOptions([], [], []);
  onRender();
  return null;
}

function BudgetProbe({
  onRender,
  onBudget,
}: Readonly<{ onRender: () => void; onBudget?: (budget: DeviceBudget) => void }>) {
  const budget = useDeviceBudget();
  onBudget?.(budget);
  onRender();
  return null;
}

function ControlsProbe({ fileId, onRender }: Readonly<{ fileId: string; onRender: () => void }>) {
  useGgufFileState(fileId);
  onRender();
  return createElement(GgufDownloadControls, {
    fileId,
    name: fileId,
    onDownload: () => undefined,
    downloadDetail: fileId,
  });
}

function FileStateProbe({
  fileId,
  onFileId,
}: Readonly<{ fileId: string; onFileId: (fileId: string | undefined) => void }>) {
  onFileId(useGgufFileState(fileId).download?.fileId);
  return null;
}

let view: RenderWithProvidersResult | undefined = undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  view?.unmount();
  view = undefined;
  ggufDownloadActions.cancel('active');
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  native.onProgress = undefined;
  native.files.clear();
  native.files.set('models.json', 0);
  native.indexText = '[]';
  native.availableDiskSpace = 8_000_000_000;
  vi.useRealTimers();
});

describe('GGUF progress subscriptions', () => {
  it('updates only the downloading row and leaves unrelated subscribers untouched', async () => {
    const renders = { chat: 0, budget: 0, active: 0, other: 0 };
    view = await renderWithProviders(
      createElement(
        'View',
        null,
        createElement(ChatOptionsProbe, {
          onRender: () => {
            renders.chat += 1;
          },
        }),
        createElement(BudgetProbe, {
          onRender: () => {
            renders.budget += 1;
          },
        }),
        createElement(ControlsProbe, {
          fileId: 'active',
          onRender: () => {
            renders.active += 1;
          },
        }),
        createElement(ControlsProbe, {
          fileId: 'other',
          onRender: () => {
            renders.other += 1;
          },
        })
      )
    );
    await act(async () => {
      ggufDownloadActions.start({
        kind: 'url',
        fileId: 'active',
        name: 'Active model',
        url: 'https://example.com/active.gguf',
      });
      await Promise.resolve();
    });
    renders.chat = 0;
    renders.budget = 0;
    renders.active = 0;
    renders.other = 0;

    await act(async () => {
      native.onProgress?.({ bytesWritten: 100, totalBytes: 1000 });
      await Promise.resolve();
    });
    expect(renders.active).toBeGreaterThan(0);
    expect(renders.chat).toBe(0);
    expect(renders.budget).toBe(0);
    expect(renders.other).toBe(0);

    renders.active = 0;
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
      await Promise.resolve();
    });
    await act(async () => {
      native.onProgress?.({ bytesWritten: 200, totalBytes: 1000 });
      native.onProgress?.({ bytesWritten: 300, totalBytes: 1000 });
      await Promise.resolve();
    });
    expect(renders.active).toBeGreaterThan(0);
    expect(renders.chat).toBe(0);
    expect(renders.budget).toBe(0);
    expect(renders.other).toBe(0);
  });

  it('recomputes file state when fileId changes without a store publish', async () => {
    let latestFileId: string | undefined = undefined;
    view = await renderWithProviders(
      createElement(FileStateProbe, {
        fileId: 'active',
        onFileId: fileId => {
          latestFileId = fileId;
        },
      })
    );
    let started = false;
    await act(async () => {
      started = ggufDownloadActions.start({
        kind: 'url',
        fileId: 'active',
        name: 'Active model',
        url: 'https://example.com/active.gguf',
      });
      await Promise.resolve();
    });
    expect(started).toBe(true);
    expect(latestFileId).toBe('active');

    const { queryClient, renderer } = view;
    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(FileStateProbe, {
            fileId: 'other',
            onFileId: fileId => {
              latestFileId = fileId;
            },
          })
        )
      );
      await Promise.resolve();
    });
    expect(latestFileId).toBeUndefined();
  });

  it('reads live available disk space on re-render without a store transition', async () => {
    const budgets: DeviceBudget[] = [];
    const budgetProbe = () =>
      createElement(BudgetProbe, {
        onRender: () => undefined,
        onBudget: budget => {
          budgets.push(budget);
        },
      });
    view = await renderWithProviders(budgetProbe());
    expect(budgets.at(-1)?.freeBytes).toBe(8_000_000_000);

    const { queryClient, renderer } = view;
    native.availableDiskSpace = 5_000_000_000;
    await act(async () => {
      renderer.update(createElement(QueryClientProvider, { client: queryClient }, budgetProbe()));
      await Promise.resolve();
    });
    expect(budgets.at(-1)?.freeBytes).toBe(5_000_000_000);
  });
});
