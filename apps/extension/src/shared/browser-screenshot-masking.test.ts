/* eslint-disable vitest/max-expects, vitest/prefer-called-times -- the masking contract checks the encoded result, every snapped rect, bitmap lifecycle, and PNG re-encode together, and a single bitmap close reads clearer as once. */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MASK_FAILED_ERROR, maskScreenshotDataUrl } from './browser-screenshot-masking';

const DATA_URL = 'data:image/png;base64,AAAA';
const MASKED_BYTES = new TextEncoder().encode('masked');
const MASKED_DATA_URL = 'data:image/png;base64,bWFza2Vk';
const MASKED_BLOB = new Blob([MASKED_BYTES]);
const IMAGE_RESPONSE = { blob: () => Promise.resolve(new Blob([], { type: 'image/png' })) };

interface FakeContext {
  drawImage: ReturnType<typeof vi.fn>;
  fillRect: ReturnType<typeof vi.fn>;
  fillStyle: string;
}

interface CanvasHarnessOptions {
  context?: FakeContext | null;
  convertToBlob?: () => Promise<Blob>;
  createImageBitmap?: () => Promise<unknown>;
  drawImageError?: Error;
  fetch?: (input: string) => Promise<unknown>;
}

const createHarness = (options: CanvasHarnessOptions = {}) => {
  const bitmap = { close: vi.fn(), height: 4, width: 4 };
  const fillRect = vi.fn();
  const drawImage = vi.fn(() => {
    if (options.drawImageError !== undefined) {
      throw options.drawImageError;
    }
  });
  const context: FakeContext = { drawImage, fillRect, fillStyle: '' };

  const canvases: { height: number; width: number }[] = [];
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
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });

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
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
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
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
  });

  it.each([0, -1, Number.NaN, Infinity, -Infinity])(
    'fails closed when scale is %s',
    async scale => {
      const harness = createHarness();

      const result = await maskScreenshotDataUrl({
        boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale,
      });

      expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
      expect(harness.fetch).not.toHaveBeenCalled();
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
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
    expect(harness.convertToBlob).not.toHaveBeenCalled();
  });

  it('closes the bitmap and fails closed when drawImage fails', async () => {
    const harness = createHarness({ drawImageError: new Error('draw failed') });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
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
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
  });
});
