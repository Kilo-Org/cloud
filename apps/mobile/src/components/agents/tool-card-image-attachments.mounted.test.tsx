/* eslint-disable max-lines -- cohesive mounted suite: preview buttons, pending placeholder frame, lazy viewer, and decode-failure recovery share one harness */
import '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  expoFileSystemMock,
  fileInstances,
  flushCacheWrites,
  flushMicrotasks,
  makeAttachment,
  makeToolPart,
  mount,
  TEST_SESSION,
  texts,
  unmount,
} from './tool-card-attachments.mounted.test-helpers';
import { ToolCardImageAttachments } from './tool-card-image-attachments';
import { __resetToolCardImageCacheForTests, cacheToolAttachment } from './tool-card-image-cache';

vi.mock('@/components/ui/icons', () => ({ AlertCircle: 'AlertCircle', ImageOff: 'ImageOff' }));
vi.mock('@/components/ui/image-viewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));

const IMAGE_TOOL_OVERRIDES = {
  input: { filePath: '/repo/shot.png' },
  output: 'Image read successfully',
};

async function seedImageCache(sessionId = TEST_SESSION): Promise<void> {
  cacheToolAttachment(sessionId, 'part-1', {
    mime: 'image/png',
    dataUrl: 'data:image/png;base64,QUJD',
  });
  await flushCacheWrites();
}

beforeEach(() => {
  vi.clearAllMocks();
  fileInstances.length = 0;
  __resetToolCardImageCacheForTests();
});

function previewButtons(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Pressable' &&
      node.props.accessibilityLabel === 'Open shot.png full screen'
  );
}

function viewers(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'ImageViewer'
  );
}

describe('ToolCardImageAttachments mounted', () => {
  it('renders one preview for a two-attachment part and mounts the viewer lazily', async () => {
    await act(async () => {
      await seedImageCache();
    });
    const part = makeToolPart(
      [makeAttachment('att-1', 'image/png', ''), makeAttachment('att-2', 'image/jpeg', '')],
      IMAGE_TOOL_OVERRIDES
    );
    const renderer = await mount(ToolCardImageAttachments, part);
    const root = renderer.root;

    expect(previewButtons(root)).toHaveLength(1);
    expect(viewers(root)).toHaveLength(0);

    const preview = previewButtons(root)[0];
    if (!preview) {
      throw new Error('preview button not found');
    }
    await act(async () => {
      await Promise.resolve();
      (preview.props.onPress as () => void)();
    });
    expect(viewers(root)).toHaveLength(1);
    expect(viewers(root)[0]?.props).toMatchObject({
      visible: true,
      uri: 'file:///cache/tool-card-images/part-1.png',
    });

    await unmount(renderer);
  });

  it('shows a busy placeholder instead of the unavailable row while the cache write is pending', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.mockPendingWrite(() => write.promise);
    await act(async () => {
      await seedImageCache();
    });
    const renderer = await mount(
      ToolCardImageAttachments,
      makeToolPart([makeAttachment('att-1', 'image/png', '')], IMAGE_TOOL_OVERRIDES)
    );
    const root = renderer.root;

    expect(previewButtons(root)).toHaveLength(0);
    expect(texts(root)).not.toContain('Image preview unavailable in this session.');
    expect(texts(root)).not.toContain('Image unavailable');
    const busy = root.find(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        (node.props.accessibilityState as { busy?: boolean } | undefined)?.busy === true
    );
    expect(busy.props.accessibilityLabel).toBe('Loading image');
    expect(root.findAll(node => (node.type as string) === 'Skeleton').length).toBeGreaterThan(0);

    write.resolve(undefined);
    await act(async () => {
      await flushMicrotasks();
    });

    expect(previewButtons(root)).toHaveLength(1);
    expect(texts(root)).not.toContain('Image preview unavailable in this session.');

    await unmount(renderer);
  });

  it('shows one unavailable row and no preview when the cache is empty', async () => {
    const part = makeToolPart(
      [makeAttachment('att-1', 'image/png', ''), makeAttachment('att-2', 'image/jpeg', '')],
      IMAGE_TOOL_OVERRIDES
    );
    const renderer = await mount(ToolCardImageAttachments, part);
    const root = renderer.root;

    expect(previewButtons(root)).toHaveLength(0);
    expect(viewers(root)).toHaveLength(0);
    expect(
      texts(root).filter(text => text === 'Image preview unavailable in this session.')
    ).toHaveLength(1);

    await unmount(renderer);
  });

  it('does not expose another session cached image', async () => {
    await act(async () => {
      await seedImageCache('session-other');
    });
    const renderer = await mount(
      ToolCardImageAttachments,
      makeToolPart([makeAttachment('att-1', 'image/png', '')], IMAGE_TOOL_OVERRIDES)
    );
    const root = renderer.root;

    expect(previewButtons(root)).toHaveLength(0);
    expect(texts(root)).toContain('Image preview unavailable in this session.');

    await unmount(renderer);
  });

  it('renders nothing when the part has no image attachments', async () => {
    const renderer = await mount(ToolCardImageAttachments, makeToolPart([], IMAGE_TOOL_OVERRIDES));

    expect(renderer.toJSON()).toBeNull();

    await unmount(renderer);
  });

  it('shows the decode-failure row after the image reports an error', async () => {
    await act(async () => {
      await seedImageCache();
    });
    const renderer = await mount(
      ToolCardImageAttachments,
      makeToolPart([makeAttachment('att-1', 'image/png', '')], IMAGE_TOOL_OVERRIDES)
    );
    const root = renderer.root;

    expect(previewButtons(root)).toHaveLength(1);

    const image = root.find(
      node => typeof node.type === 'string' && (node.type as string) === 'Image'
    );
    await act(async () => {
      await Promise.resolve();
      (image.props.onError as () => void)();
    });

    expect(previewButtons(root)).toHaveLength(0);
    expect(texts(root)).toContain('Image unavailable');

    await unmount(renderer);
  });

  it('clears a standalone decode failure when the cached URI changes', async () => {
    await act(async () => {
      await seedImageCache();
    });
    const renderer = await mount(
      ToolCardImageAttachments,
      makeToolPart([makeAttachment('att-1', 'image/png', '')], IMAGE_TOOL_OVERRIDES)
    );
    const image = renderer.root.find(node => (node.type as string) === 'Image');
    act(() => {
      (image.props.onError as () => void)();
    });
    expect(texts(renderer.root)).toContain('Image unavailable');
    await act(async () => {
      __resetToolCardImageCacheForTests();
      cacheToolAttachment(TEST_SESSION, 'part-1', {
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,QUJD',
        filename: 'replacement.png',
      });
      await flushCacheWrites();
    });
    expect(previewButtons(renderer.root)).toHaveLength(1);
    expect(texts(renderer.root)).not.toContain('Image unavailable');
    await unmount(renderer);
  });

  it('flips the unavailable row to a preview when the cache write lands after mount', async () => {
    const renderer = await mount(
      ToolCardImageAttachments,
      makeToolPart([makeAttachment('att-1', 'image/png', '')], IMAGE_TOOL_OVERRIDES)
    );
    const root = renderer.root;

    expect(previewButtons(root)).toHaveLength(0);
    expect(texts(root)).toContain('Image preview unavailable in this session.');

    await act(async () => {
      await seedImageCache();
    });

    expect(previewButtons(root)).toHaveLength(1);
    expect(previewButtons(root)[0]?.props.accessibilityLabel).toBe('Open shot.png full screen');
    expect(texts(root)).not.toContain('Image preview unavailable in this session.');

    await unmount(renderer);
  });
});
