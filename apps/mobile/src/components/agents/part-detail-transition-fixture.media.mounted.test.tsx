import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { PartDetailTransitionFixture } from './part-detail-transition-fixture';
import { __resetToolCardImageCacheForTests } from './tool-card-image-cache';
import { ToolCardImageAttachments } from './tool-card-image-attachments';

type FsEntry = { kind: 'dir' } | { kind: 'file'; content: string; size: number };

const fsMock = vi.hoisted(() => {
  const entries = new Map<string, FsEntry>();

  const joinPath = (base: string | { path: string }, name?: string): string => {
    const basePath = typeof base === 'string' ? base : base.path;
    const normalized = basePath.replace(/\/+$/, '');
    return name === undefined ? normalized : `${normalized}/${name}`;
  };

  const directoryDelete = (path: string): void => {
    if (!entries.has(path)) {
      throw new Error(`missing directory ${path}`);
    }
    for (const key of entries.keys()) {
      if (key === path || key.startsWith(`${path}/`)) {
        entries.delete(key);
      }
    }
  };

  const Directory = vi.fn(function DirectoryMock(base: string | { path: string }, name?: string) {
    const path = joinPath(base, name);
    return {
      path,
      get exists() {
        return entries.get(path)?.kind === 'dir';
      },
      create: (options?: { idempotent?: boolean; intermediates?: boolean }) => {
        const existing = entries.get(path);
        if (existing) {
          if (existing.kind === 'dir' && options?.idempotent) {
            return;
          }
          throw new Error(`cannot create directory at occupied path ${path}`);
        }
        entries.set(path, { kind: 'dir' });
      },
      delete: () => {
        directoryDelete(path);
      },
      list: () => {
        const prefix = `${path}/`;
        return [...entries.keys()]
          .filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
          .map(key => ({ uri: `file://${key}` }));
      },
    };
  });

  const File = vi.fn(function FileMock(base: string | { path: string }, name?: string) {
    const path = joinPath(base, name);
    return {
      path,
      uri: `file://${path}`,
      get exists() {
        return entries.get(path)?.kind === 'file';
      },
      get size() {
        const entry = entries.get(path);
        return entry?.kind === 'file' ? entry.size : 0;
      },
      create: () => {
        if (entries.has(path)) {
          throw new Error(`cannot create file at occupied path ${path}`);
        }
        entries.set(path, { kind: 'file', content: '', size: 0 });
      },
      delete: () => {
        if (!entries.has(path)) {
          throw new Error(`missing file ${path}`);
        }
        entries.delete(path);
      },
      write: (content: string, options?: { encoding?: string }) => {
        const size =
          options?.encoding === 'base64' ? Buffer.from(content, 'base64').length : content.length;
        entries.set(path, { kind: 'file', content, size });
        return Promise.resolve();
      },
      move: (destination: { path: string }) => {
        const entry = entries.get(path);
        if (entry?.kind !== 'file') {
          return Promise.reject(new Error(`missing file ${path}`));
        }
        entries.delete(path);
        entries.set(destination.path, entry);
        return Promise.resolve();
      },
    };
  });

  return {
    Directory,
    File,
    Paths: { cache: '/cache' },
    reset: () => {
      entries.clear();
    },
  };
});

vi.mock('expo-file-system', () => ({
  Directory: fsMock.Directory,
  File: fsMock.File,
  Paths: fsMock.Paths,
}));
vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: {
      getSessionToolPartDetail: { query: vi.fn() },
      getSessionMessagesPage: { query: vi.fn() },
      getSession: { query: vi.fn() },
    },
    organizations: {
      cloudAgentNext: {
        getSessionToolPartDetail: { query: vi.fn() },
        getSessionMessagesPage: { query: vi.fn() },
      },
    },
  },
  useTRPC: () => ({}),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#000', mutedForeground: '#666666' }),
}));
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  View: 'View',
  Platform: { OS: 'ios' },
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: vi.fn() },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('./chat-composer', () => ({ ChatComposer: 'ChatComposer' }));
vi.mock('./message-bubble', () => ({ MessageBubble: 'MessageBubble' }));
vi.mock('./session-message-list', () => ({ SessionMessageList: 'SessionMessageList' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  ImageOff: 'ImageOff',
}));
vi.mock('@/components/ui/image-viewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('./part-detail-sheet', () => ({
  PartDetailSheet: ({ visible, part }: { visible: boolean; part: ToolPart | null }) =>
    visible && part !== null ? createElement(ToolCardImageAttachments, { part }) : null,
}));

function nodes(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function texts(root: TestRenderer.ReactTestInstance): string[] {
  return nodes(root, 'Text').map(node => {
    const children = node.props.children;
    return Array.isArray(children) ? children.join('') : String(children ?? '');
  });
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- drain each queued timer turn and its microtasks
    await act(async () => {
      await Promise.resolve();
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });
  }
}

async function mountMedia(media: 'failed' | 'loaded'): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(<PartDetailTransitionFixture media={media} />);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  await settle();
  return ref.current;
}

beforeEach(() => {
  vi.clearAllMocks();
  fsMock.reset();
  __resetToolCardImageCacheForTests();
});

describe('PartDetailTransitionFixture media states', () => {
  it('shows the unavailable row for the failed media fixture', async () => {
    const renderer = await mountMedia('failed');

    expect(fsMock.Directory).toHaveBeenCalled();
    expect(texts(renderer.root)).toContain(
      i18n.t('agentChat.filePart.imagePreviewUnavailableInSession')
    );
    expect(texts(renderer.root)).not.toContain(i18n.t('common.imageUnavailable'));
    expect(nodes(renderer.root, 'Image')).toHaveLength(0);
  });

  it('cleans up the blocker so a later loaded fixture can render its image', async () => {
    const failed = await mountMedia('failed');
    await act(async () => {
      await Promise.resolve();
      failed.unmount();
    });

    const loaded = await mountMedia('loaded');
    expect(texts(loaded.root)).not.toContain(
      i18n.t('agentChat.filePart.imagePreviewUnavailableInSession')
    );
    expect(nodes(loaded.root, 'Image')).toHaveLength(1);
  });
});
