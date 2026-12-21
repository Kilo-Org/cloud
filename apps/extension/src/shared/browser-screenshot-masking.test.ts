/* eslint-disable vitest/max-expects, vitest/prefer-called-times, max-lines, max-classes-per-file -- the masking contract checks the encoded result, every snapped rect, bitmap lifecycle, and PNG re-encode together, and the bitmap/FileReader fakes model browser globals. */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MASK_FAILED_ERROR, maskScreenshotDataUrl } from './browser-screenshot-masking';

const DATA_URL = 'data:image/png;base64,AAAA';
const MASKED_BYTES = new TextEncoder().encode('masked');
const MASKED_DATA_URL = 'data:image/png;base64,bWFza2Vk';
const MASKED_BLOB = new Blob([MASKED_BYTES]);
const IMAGE_RESPONSE = { blob: () => Promise.resolve(new Blob([], { type: 'image/png' })) };

const createPngDataUrl = (width: number, height: number): string => {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([73, 72, 68, 82], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
};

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

type FileReaderMode = 'abort' | 'error' | 'invalid' | 'load';

const stubFileReader = (mode: FileReaderMode = 'load') => {
  const instances: { readAsDataURL: ReturnType<typeof vi.fn> }[] = [];

  class FakeFileReader {
    readonly listeners = new Map<string, (() => void)[]>();
    error: Error | null = null;
    result: string | null = null;

    addEventListener = vi.fn((type: string, listener: () => void) => {
      const handlers = this.listeners.get(type) ?? [];
      handlers.push(listener);
      this.listeners.set(type, handlers);
    });

    emit(type: string) {
      for (const listener of this.listeners.get(type) ?? []) {
        listener();
      }
    }

    readAsDataURL = vi.fn((blob: Blob) => {
      queueMicrotask(() => {
        if (mode === 'error') {
          this.error = new Error('read failed');
          this.emit('error');
          return;
        }
        if (mode === 'abort') {
          this.emit('abort');
          return;
        }
        this.result =
          mode === 'invalid' ? 'data:image/jpeg;base64,AAAA' : `data:${blob.type};base64,bWFza2Vk`;
        this.emit('load');
      });
    });

    constructor() {
      instances.push({ readAsDataURL: this.readAsDataURL });
    }
  }

  vi.stubGlobal('FileReader', FakeFileReader);

  return { instances };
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

  it('short-circuits PNG masking when no resolved box remains', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 0, left: 1, top: 1, width: 0 },
        { height: 2, left: 0, top: 0, width: 0 },
        { height: 2, left: 2, top: 2, width: -1 },
        { height: -1, left: 2, top: 2, width: 2 },
        { height: 2, left: Number.NaN, top: 0, width: 2 },
        { height: 2, left: 0, top: Infinity, width: 2 },
        { height: 2, left: -2, top: 0, width: 2 },
        { height: 2, left: 0, top: -2, width: 2 },
      ],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.canvases).toHaveLength(0);
    expect(harness.fillRect).not.toHaveBeenCalled();
  });

  it('short-circuits PNG masking from IHDR when boxes miss the image', async () => {
    const harness = createHarness();
    const pngDataUrl = createPngDataUrl(4, 4);

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 2, left: 4, top: 1, width: 2 },
        { height: 2, left: 1, top: 4, width: 2 },
        { height: 2, left: 5, top: 5, width: 2 },
      ],
      dataUrl: pngDataUrl,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: pngDataUrl, ok: true });
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.createImageBitmap).not.toHaveBeenCalled();
    expect(harness.canvases).toHaveLength(0);
    expect(harness.context.drawImage).not.toHaveBeenCalled();
    expect(harness.convertToBlob).not.toHaveBeenCalled();
  });

  it('closes the bitmap and short-circuits when decoded boxes miss the PNG', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 2, left: 4, top: 1, width: 2 },
        { height: 2, left: 1, top: 4, width: 2 },
        { height: 2, left: 5, top: 5, width: 2 },
      ],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(DATA_URL);
    expect(harness.createImageBitmap).toHaveBeenCalledOnce();
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
    expect(harness.canvases).toHaveLength(0);
    expect(harness.getContext).not.toHaveBeenCalled();
    expect(harness.context.drawImage).not.toHaveBeenCalled();
    expect(harness.convertToBlob).not.toHaveBeenCalled();
    expect(harness.fillRect).not.toHaveBeenCalled();
  });

  it('paints only intersecting rects with exact snapped bounds', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [
        { height: 2, left: 4, top: 1, width: 2 },
        { height: 2, left: -1, top: -1, width: 2 },
      ],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(harness.context.drawImage).toHaveBeenCalledWith(harness.bitmap, 0, 0);
    expect(harness.fillRect).toHaveBeenCalledExactlyOnceWith(-1, -1, 2, 2);
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
  });

  it('paints a box whose snapped bounds end exactly at the image edge', async () => {
    const harness = createHarness();

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 2, top: 2, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(harness.context.drawImage).toHaveBeenCalledWith(harness.bitmap, 0, 0);
    expect(harness.fillRect).toHaveBeenCalledExactlyOnceWith(2, 2, 2, 2);
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
  });

  it('re-encodes non-PNG input as PNG even when no box intersects the image', async () => {
    const harness = createHarness();
    const jpegDataUrl = 'data:image/jpeg;base64,AAAA';

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 10, top: 10, width: 2 }],
      dataUrl: jpegDataUrl,
      mediaType: 'image/jpeg',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(harness.fetch).toHaveBeenCalledWith(jpegDataUrl);
    expect(harness.canvases).toHaveLength(1);
    expect(harness.context.drawImage).toHaveBeenCalledWith(harness.bitmap, 0, 0);
    expect(harness.fillRect).not.toHaveBeenCalled();
    expect(harness.convertToBlob).toHaveBeenCalledWith({ type: 'image/png' });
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

  it.each([0, -1, Number.NaN, Infinity, -Infinity])(
    'fails closed for invalid scale %s before the no-boxes short-circuit',
    async scale => {
      const harness = createHarness();

      const result = await maskScreenshotDataUrl({
        boxes: [],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale,
      });

      expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
      expect(result).not.toHaveProperty('dataUrl');
      expect(harness.fetch).not.toHaveBeenCalled();
      expect(harness.canvases).toHaveLength(0);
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

  it('encodes the PNG blob directly through FileReader without copying bytes or btoa', async () => {
    const harness = createHarness({
      convertToBlob: () => Promise.resolve(new Blob([MASKED_BYTES], { type: 'image/png' })),
    });
    const { instances } = stubFileReader();
    const arrayBuffer = vi.spyOn(Blob.prototype, 'arrayBuffer');
    const fromCodePoint = vi.spyOn(String, 'fromCodePoint');
    const btoaSpy = vi.fn();
    vi.stubGlobal('btoa', btoaSpy);
    onTestFinished(() => {
      arrayBuffer.mockRestore();
      fromCodePoint.mockRestore();
    });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(instances).toHaveLength(1);
    expect(instances[0]?.readAsDataURL).toHaveBeenCalledOnce();
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(fromCodePoint).not.toHaveBeenCalled();
    expect(btoaSpy).not.toHaveBeenCalled();
    expect(harness.bitmap.close).toHaveBeenCalledOnce();
  });

  it('normalizes a non-PNG blob MIME type before reading it as a data URL', async () => {
    createHarness({
      convertToBlob: () =>
        Promise.resolve(new Blob([MASKED_BYTES], { type: 'application/octet-stream' })),
    });
    const { instances } = stubFileReader();
    const slice = vi.spyOn(Blob.prototype, 'slice');
    onTestFinished(() => {
      slice.mockRestore();
    });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: MASKED_DATA_URL, ok: true });
    expect(slice).toHaveBeenCalledWith(0, MASKED_BYTES.length, 'image/png');
    expect(instances[0]?.readAsDataURL).toHaveBeenCalledOnce();
  });

  it('returns an empty PNG data URL for a zero-byte blob without reading it', async () => {
    createHarness({
      convertToBlob: () => Promise.resolve(new Blob([], { type: 'image/png' })),
    });
    const { instances } = stubFileReader();

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({ dataUrl: 'data:image/png;base64,', ok: true });
    expect(instances).toHaveLength(0);
  });

  it.each(['error', 'abort', 'invalid'] as const)(
    'closes the bitmap and fails closed when FileReader reports %s',
    async mode => {
      const harness = createHarness({
        convertToBlob: () => Promise.resolve(new Blob([MASKED_BYTES], { type: 'image/png' })),
      });
      stubFileReader(mode);

      const result = await maskScreenshotDataUrl({
        boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      });

      expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
      expect(result).not.toHaveProperty('dataUrl');
      expect(harness.bitmap.close).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['all byte values', Uint8Array.from({ length: 256 }, (_value, index) => index)],
    ['zero bytes', new Uint8Array([0])],
    ['one remainder byte', new Uint8Array([255])],
    ['two remainder bytes', new Uint8Array([255, 254])],
    ['full triple', new Uint8Array([0, 128, 255])],
    ['four bytes', new Uint8Array([18, 52, 86, 120])],
  ])('encodes %s byte-exactly when FileReader is unavailable', async (_label, bytes) => {
    const fromCodePoint = vi.spyOn(String, 'fromCodePoint');
    const btoaSpy = vi.fn();
    vi.stubGlobal('btoa', btoaSpy);
    onTestFinished(() => {
      fromCodePoint.mockRestore();
    });
    createHarness({
      convertToBlob: () => Promise.resolve(new Blob([bytes], { type: 'image/png' })),
    });

    const result = await maskScreenshotDataUrl({
      boxes: [{ height: 2, left: 1, top: 1, width: 2 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    });

    expect(result).toStrictEqual({
      dataUrl: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
      ok: true,
    });
    expect(fromCodePoint).not.toHaveBeenCalled();
    expect(btoaSpy).not.toHaveBeenCalled();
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
