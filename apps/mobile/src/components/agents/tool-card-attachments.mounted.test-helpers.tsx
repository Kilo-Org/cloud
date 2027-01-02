import { type FilePart, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { type ComponentType, createElement } from 'react';
import { vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { ToolAttachmentSessionContext } from './tool-attachment-session-context';

type FileInstance = {
  exists: boolean;
  uri: string;
  write: (content: string) => Promise<void>;
  move: (destination: unknown, options?: { overwrite?: boolean }) => Promise<void>;
  delete?: () => void;
  filename: string;
  directory?: { name?: string };
};

export const fileInstances: FileInstance[] = [];

const expoFileSystemMock = vi.hoisted(() => {
  const directoryCreate = vi.fn();
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      create: directoryCreate,
    };
  });
  const File = vi.fn(function FileMock(
    directory: { name?: string },
    filename: string
  ): FileInstance {
    const instance: FileInstance = {
      exists: false,
      uri: `file:///cache/tool-card-images/${filename}`,
      write: vi.fn(() => Promise.resolve()),
      move: vi.fn(() => Promise.resolve()),
      delete: vi.fn(() => undefined),
      filename,
      directory,
    };
    fileInstances.push(instance);
    return instance;
  });
  return {
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
    directoryCreate,
    /** Queue the final-name + `<final>.tmp-<n>` pair a write attempt builds;
     *  the awaited write runs on the temp instance. */
    mockPendingWrite(write: () => Promise<void>): void {
      const factory = File.getMockImplementation();
      File.mockImplementationOnce(function FilePending(
        directory: { name?: string },
        filename: string
      ) {
        const existing = factory?.(directory, filename) as FileInstance;
        File.mockImplementationOnce(function FileTemp(dir: { name?: string }, name: string) {
          const instance: FileInstance = {
            ...(factory?.(dir, name) as FileInstance),
            write: vi.fn(() => write()),
          };
          fileInstances.push(instance);
          return instance;
        });
        return existing;
      });
    },
  };
});
export { expoFileSystemMock };

vi.mock('expo-file-system', () => ({
  Directory: expoFileSystemMock.Directory,
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

vi.mock('@/lib/share-remote-file', () => ({
  SHARE_DOWNLOAD_MAX_BYTES: 25 * 1024 * 1024,
  shareLocalFile: vi.fn(async () => {
    await Promise.resolve();
  }),
  getShareFailureKind: vi.fn(() => 'general'),
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => {
    const sanitized = filename.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
    const [kind, sessionId, partId] = JSON.parse(id) as [string, string, string];
    const legacyPart = kind === 'file' ? `file-${partId}` : partId;
    const scoped = sessionId === 'session-1' ? legacyPart : `${sessionId}-${legacyPart}`;
    return `${scoped}-${sanitized}`;
  },
}));

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));

export function makeAttachment(id: string, mime: string, url: string): FilePart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'file',
    mime,
    url,
  };
}

const DEFAULT_TOOL_INPUT = { filePath: '/repo' };
const DEFAULT_TOOL_OUTPUT = 'ok';

export function makeToolPart(
  attachments: FilePart[],
  overrides: { tool?: string; input?: Record<string, unknown>; output?: string } = {}
): ToolPart {
  const tool = overrides.tool ?? 'read';
  return {
    id: 'part-1',
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state: {
      status: 'completed',
      input: overrides.input ?? DEFAULT_TOOL_INPUT,
      output: overrides.output ?? DEFAULT_TOOL_OUTPUT,
      title: tool,
      metadata: {},
      time: { start: 0, end: 1 },
      attachments,
    },
  };
}

export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

export async function flushCacheWrites(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, 0);
  });
  await flushMicrotasks();
}

export const TEST_SESSION = 'session-1';

export async function mount(
  component: ComponentType<{ part: ToolPart }>,
  part: ToolPart
): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    rendererRef.current = TestRenderer.create(
      createElement(
        ToolAttachmentSessionContext.Provider,
        { value: TEST_SESSION },
        createElement(component, { part })
      )
    );
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

export async function unmount(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.unmount();
  });
}

export function texts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
    .map(node => {
      const children = node.props.children;
      if (Array.isArray(children)) {
        return children.join('');
      }
      return String(children ?? '');
    });
}
