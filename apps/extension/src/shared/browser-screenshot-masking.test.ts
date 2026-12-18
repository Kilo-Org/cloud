/* eslint-disable max-lines, vitest/max-expects, vitest/prefer-called-times -- the masking contract checks the encoded result, every snapped rect, bitmap lifecycle, and PNG re-encode together, and a single bitmap close reads clearer as once. */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MASK_FAILED_ERROR, maskScreenshotDataUrl } from './browser-screenshot-masking';

const DATA_URL = 'data:image/png;base64,AAAA';
const JPEG_DATA_URL = 'data:image/jpeg;base64,AAAA';

const pngDataUrl = (
  width: number,
  height: number,
  mutate?: (bytes: Uint8Array) => void
): string => {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([73, 72, 68, 82], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  mutate?.(bytes);

  return `data:image/png;base64,${btoa(String.fromCodePoint(...bytes))}`;
};

const corruptPngHeaderByte = (byteIndex: number): string =>
  pngDataUrl(4, 4, bytes => {
    bytes[byteIndex] = ((bytes[byteIndex] ?? 0) + 1) % 256;
  });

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

  it('returns the input data URL without decoding when there are no boxes even at an invalid scale', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 0,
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

  it('ignores zero-area, negative-dimension, and non-finite boxes without decoding', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 0, left: 1, top: 1, width: 0 },
        { height: 2, left: 0, top: 0, width: 0 },
        { height: 2, left: 2, top: 2, width: -1 },
        { height: -1, left: 2, top: 2, width: 2 },
        { height: 2, left: Number.NaN, top: 0, width: 2 },
        { height: 2, left: 0, top: Number.NaN, width: 2 },
        { height: 2, left: 0, top: Infinity, width: 2 },
        { height: 2, left: 0, top: 0, width: Infinity },
        { height: Infinity, left: 0, top: 0, width: 2 },
      ],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.fillRect).not.toHaveBeenCalled();
    expect(harness.canvases).toHaveLength(0);
  });

  it('discards degenerate boxes before decoding', async () => {
    const harness = createHarness();
    const dataUrl = pngDataUrl(4, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 0, left: 1, top: 1, width: 0 }],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { height: 2, left: -10, top: 0, width: 5 },
    { height: 2, left: 0, top: -10, width: 5 },
  ])('discards a box clipped at the origin %j without decoding', async box => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [box],
      dataUrl: JPEG_DATA_URL,
      mediaType: 'image/jpeg',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: JPEG_DATA_URL, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.canvases).toHaveLength(0);
  });

  it.each([
    { height: 2, left: 1, top: 0, width: 1e-20 },
    { height: 1e-20, left: 0, top: 1, width: 2 },
  ])('discards a box that snaps to zero pixels %j before decoding', async box => {
    const harness = createHarness();
    const dataUrl = pngDataUrl(4, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [box],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.canvases).toHaveLength(0);
  });

  it.each([
    { height: 2, left: 10, top: 0, width: 5 },
    { height: 2, left: 0, top: 10, width: 5 },
    { height: 5, left: 4, top: 0, width: 2 },
    { height: 2, left: 0, top: 4, width: 5 },
  ])('short-circuits a box past the image edge %j using the PNG header', async box => {
    const harness = createHarness();
    const dataUrl = pngDataUrl(4, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [box],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.canvases).toHaveLength(0);
    expect(harness.convertToBlob).not.toHaveBeenCalled();
  });

  it.each([
    { height: 2, left: 0, top: 4, width: 2 },
    { height: 2, left: 1, top: 5, width: 2 },
    { height: 2, left: 8, top: 1, width: 2 },
    { height: 2, left: 10, top: 1, width: 2 },
  ])('checks each axis of a non-square PNG header for off-screen box %j', async box => {
    const harness = createHarness();
    const dataUrl = pngDataUrl(8, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [box],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
  });

  it('masks a box touching the right edge of a non-square PNG', async () => {
    const harness = createHarness({
      createImageBitmap: () => Promise.resolve({ close: vi.fn(), height: 4, width: 8 }),
    });
    const dataUrl = pngDataUrl(8, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 6, top: 0, width: 2 }],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(dataUrl);
    expect(harness.fillRect).toHaveBeenCalledWith(6, 0, 2, 2);
  });

  it('masks a box that starts before the origin but overlaps the image', async () => {
    const harness = createHarness();
    const dataUrl = pngDataUrl(4, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 3, left: -1, top: -1, width: 3 }],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(dataUrl);
    expect(harness.fillRect).toHaveBeenCalledExactlyOnceWith(-1, -1, 3, 3);
  });

  it.each(
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(byteIndex => [
      byteIndex,
      corruptPngHeaderByte(byteIndex),
    ])
  )('falls back to decode when PNG header byte %i is wrong', async (_byteIndex, dataUrl) => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 10, top: 0, width: 5 }],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(dataUrl);
    expect(harness.createImageBitmap).toHaveBeenCalledOnce();
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
    expect(harness.canvases).toHaveLength(0);
  });

  it.each([
    ['zero IHDR width', pngDataUrl(0, 4), { height: 2, left: 10, top: 0, width: 5 }],
    ['zero IHDR height', pngDataUrl(4, 0), { height: 2, left: 10, top: 0, width: 5 }],
    [
      'an out-of-range IHDR width',
      pngDataUrl(2_147_483_648, 4),
      { height: 2, left: 0, top: 10, width: 5 },
    ],
    [
      'an out-of-range IHDR height',
      pngDataUrl(4, 2_147_483_648),
      { height: 2, left: 10, top: 0, width: 5 },
    ],
    [
      'a truncated PNG header',
      'data:image/png;base64,iVBORw0KGgo=',
      { height: 2, left: 10, top: 0, width: 5 },
    ],
    [
      'a header shorter than 24 bytes',
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQABA==',
      { height: 2, left: 10, top: 0, width: 5 },
    ],
    [
      'malformed base64',
      `data:image/png;base64,${'!'.repeat(32)}`,
      { height: 2, left: 10, top: 0, width: 5 },
    ],
  ])('falls back to decode and closes the bitmap for %s', async (_label, dataUrl, box) => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [box],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(dataUrl);
    expect(harness.createImageBitmap).toHaveBeenCalledOnce();
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
    expect(harness.canvases).toHaveLength(0);
    expect(harness.convertToBlob).not.toHaveBeenCalled();
  });

  it('treats a boundary-touching box as outside but a sub-pixel overlap as inside', async () => {
    const outsideHarness = createHarness();
    const outsideDataUrl = pngDataUrl(10, 10);

    const outside = await maskScreenshotDataUrl({
      boxes: [{ height: 5, left: 10, top: 0, width: 5 }],
      dataUrl: outsideDataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(outside).toStrictEqual({ dataUrl: outsideDataUrl, ok: true });
    expect(outsideHarness.fetch).not.toHaveBeenCalled();

    const insideHarness = createHarness({
      createImageBitmap: () => Promise.resolve({ close: vi.fn(), height: 10, width: 10 }),
    });

    const inside = await maskScreenshotDataUrl({
      boxes: [{ height: 1, left: 9.5, top: 0, width: 0.1 }],
      dataUrl: outsideDataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(inside).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(insideHarness.fetch).toHaveBeenCalledWith(outsideDataUrl);
    expect(insideHarness.fillRect).toHaveBeenCalledWith(9, 0, 1, 1);
  });

  it('reads only the PNG header prefix from a long payload', async () => {
    const harness = createHarness();
    const payload = `${pngDataUrl(4, 4).slice('data:image/png;base64,'.length)}${'A'.repeat(2048)}`;
    const dataUrl = `data:image/png;base64,${payload}`;
    const atobSpy = vi.spyOn(globalThis, 'atob');
    onTestFinished(() => {
      atobSpy.mockRestore();
    });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 10, top: 0, width: 5 }],
      dataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(atobSpy).toHaveBeenCalledExactlyOnceWith(payload.slice(0, 32));
    expect(harness.fetch).not.toHaveBeenCalled();
  });

  it('does not read PNG dimensions from a non-PNG data URL with a PNG-like payload', async () => {
    const harness = createHarness();
    const pngPayload = pngDataUrl(4, 4).slice('data:image/png;base64,'.length);
    const dataUrl = `data:image/bmp;base64,${pngPayload}`;

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 10, top: 0, width: 5 }],
      dataUrl,
      mediaType: 'image/bmp',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(dataUrl);
    expect(harness.createImageBitmap).toHaveBeenCalledOnce();
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
    expect(harness.canvases).toHaveLength(0);
  });

  it.each([
    { height: 4, width: 0 },
    { height: 0, width: 4 },
  ])('returns the input without decoding boxes outside a zero-dimension bitmap %j', async size => {
    const close = vi.fn();
    const harness = createHarness({
      createImageBitmap: () => Promise.resolve({ close, ...size }),
    });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 3, left: -1, top: -1, width: 3 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(DATA_URL);
    expect(close).toHaveBeenCalledOnce();
    expect(harness.canvases).toHaveLength(0);
    expect(harness.convertToBlob).not.toHaveBeenCalled();
  });

  it('falls back to decode for a non-PNG and short-circuits outside its bounds', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 10, top: 0, width: 5 }],
      dataUrl: JPEG_DATA_URL,
      mediaType: 'image/jpeg',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: JPEG_DATA_URL, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(JPEG_DATA_URL);
    expect(harness.createImageBitmap).toHaveBeenCalledOnce();
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
    expect(harness.canvases).toHaveLength(0);
    expect(harness.context.drawImage).not.toHaveBeenCalled();
    expect(harness.fillRect).not.toHaveBeenCalled();
    expect(harness.convertToBlob).not.toHaveBeenCalled();
  });

  it('paints only intersecting boxes when valid, invalid, and off-screen boxes mix', async () => {
    const harness = createHarness();
    const dataUrl = pngDataUrl(4, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 0, left: 0, top: 0, width: 0 },
        { height: 2, left: 20, top: 20, width: 2 },
        { height: 1, left: 0.5, top: 0.5, width: 0.75 },
      ],
      dataUrl,
      mediaType: 'image/png',
      scale: 2,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    // Scaled to [1, 2.5] x [1, 2.5], snapped outwards to [1, 3] x [1, 3].
    expect(harness.fillRect).toHaveBeenCalledExactlyOnceWith(1, 1, 2, 2);
  });

  it('fails closed on invalid scale even when every box is degenerate', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 0, left: 1, top: 1, width: 0 }],
      dataUrl: pngDataUrl(4, 4),
      mediaType: 'image/png',
      scale: 0,
    });

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(harness.fetch).not.toHaveBeenCalled();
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
