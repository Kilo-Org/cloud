import { afterEach, describe, expect, it, vi } from 'vitest';
import { MASK_FAILED_ERROR, maskScreenshotDataUrl } from './browser-screenshot-masking';

const DATA_URL = 'data:image/png;base64,AAAA';
const MASKED_BYTES = new Uint8Array([0x6d, 0x61, 0x73, 0x6b, 0x65, 0x64]);
const MASKED_DATA_URL = 'data:image/png;base64,bWFza2Vk';
const MASKED_BLOB = { arrayBuffer: () => Promise.resolve(MASKED_BYTES.slice().buffer) } as Blob;
const IMAGE_RESPONSE = { blob: () => Promise.resolve({ type: 'image/png' } as Blob) };

interface FakeContext {
  drawImage: ReturnType<typeof vi.fn>;
  fillRect: ReturnType<typeof vi.fn>;
  fillStyle: string;
}

interface CanvasHarnessOptions {
  context?: FakeContext | null;
  convertToBlob?: () => Promise<Blob>;
  createImageBitmap?: () => Promise<unknown>;
  drawImage?: (context: FakeContext) => void;
  fetch?: (input: string) => Promise<unknown>;
}

const createHarness = (options: CanvasHarnessOptions = {}) => {
  const bitmap = { close: vi.fn(), height: 4, width: 4 };
  const fillRect = vi.fn();
  const drawImage = vi.fn();
  const context: FakeContext = { drawImage, fillRect, fillStyle: '' };

  if (options.drawImage !== undefined) {
    drawImage.mockImplementation(() => options.drawImage?.(context));
  }

  const canvases: Array<{ height: number; width: number }> = [];
  const contextOverride = options.context;
  const getContext = vi.fn(() => (contextOverride === undefined ? context : contextOverride));
  const convertToBlob = vi.fn(options.convertToBlob ?? (() => Promise.resolve(MASKED_BLOB)));

  class FakeOffscreenCanvas {
    readonly height: number;
    readonly width: number;

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      canvases.push(this);
    }

    getContext = getContext;
    convertToBlob = convertToBlob;
  }

  const fetch = vi.fn(options.fetch ?? (() => Promise.resolve(IMAGE_RESPONSE)));
  const createImageBitmap = vi.fn(options.createImageBitmap ?? (() => Promise.resolve(bitmap)));

  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
  vi.stubGlobal('createImageBitmap', createImageBitmap);
  vi.stubGlobal('fetch', fetch);

  return {
    bitmap,
    canvases,
    context,
    convertToBlob,
    createImageBitmap,
    fetch,
    fillRect,
    getContext,
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('masked screenshot data URLs', () => {
  it('returns the input data URL without decoding when there are no boxes', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 2,
    });

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.canvases).toHaveLength(0);
  });

  it('draws the decoded bitmap, paints each box, closes it, and re-encodes as PNG', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 2, left: 1, top: 1, width: 2 },
        { height: 0.6, left: 0.5, top: 0.25, width: 1.1 },
      ],
      dataUrl: DATA_URL,
      mediaType: 'image/jpeg',
      scale: 2,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(DATA_URL);
    expect(harness.canvases).toHaveLength(1);
    expect(harness.canvases[0]).toMatchObject({ height: 4, width: 4 });
    expect(harness.context.drawImage).toHaveBeenCalledWith(harness.bitmap, 0, 0);
    expect(harness.context.fillStyle).toBe('#000');
    expect(harness.fillRect).toHaveBeenNthCalledWith(1, 2, 2, 4, 4);
    // Scaled to [1, 3.2] x [0.5, 1.7], snapped outwards to [1, 4] x [0, 2].
    expect(harness.fillRect).toHaveBeenNthCalledWith(2, 1, 0, 3, 2);
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
    expect(harness.convertToBlob).toHaveBeenCalledWith({ type: 'image/png' });
  });

  it('ignores zero-area, negative-dimension, and non-finite boxes', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 0, left: 1, top: 1, width: 0 },
        { height: 2, left: 0, top: 0, width: 0 },
        { height: 2, left: 2, top: 2, width: -1 },
        { height: -1, left: 2, top: 2, width: 2 },
        { height: 2, left: Number.NaN, top: 0, width: 2 },
        { height: 2, left: 0, top: Infinity, width: 2 },
      ],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(harness.fillRect).not.toHaveBeenCalled();
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, Number.NaN, Infinity, -Infinity])(
    'paints nothing when scale is %s',
    async scale => {
      const harness = createHarness();

      const result = await maskScreenshotDataUrl({
        boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale,
      });

      expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
      expect(harness.fillRect).not.toHaveBeenCalled();
    }
  );

  it('reports a decode failure without returning a data URL', async () => {
    createHarness({ fetch: () => Promise.reject(new Error('broken image')) });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 10, left: 0, top: 0, width: 10 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
  });

  it('closes the bitmap and fails closed when the 2d context is missing', async () => {
    const harness = createHarness({ context: null });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
    expect(harness.convertToBlob).not.toHaveBeenCalled();
  });

  it('closes the bitmap and fails closed when drawImage fails', async () => {
    const harness = createHarness({
      drawImage: () => {
        throw new Error('draw failed');
      },
    });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
    expect(harness.fillRect).not.toHaveBeenCalled();
  });

  it('closes the bitmap and fails closed when PNG encoding fails', async () => {
    const harness = createHarness({
      convertToBlob: () => Promise.reject(new Error('cannot encode')),
    });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
    expect(harness.bitmap.close).toHaveBeenCalledTimes(1);
  });
});
