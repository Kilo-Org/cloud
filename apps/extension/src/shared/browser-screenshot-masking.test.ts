import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MASK_FAILED_ERROR,
  computeMaskRects,
  maskScreenshotDataUrl,
} from './browser-screenshot-masking';
import type { MaskCanvas, MaskContext } from './browser-screenshot-masking';

const DATA_URL = 'data:image/png;base64,AAAA';

describe('computeMaskRects', () => {
  it('scales CSS boxes by the device pixel ratio', () => {
    expect(computeMaskRects([{ height: 1, left: 1, top: 1, width: 1 }], 2, 8, 8)).toStrictEqual([
      { height: 2, left: 2, top: 2, width: 2 },
    ]);
  });

  it('snaps positive-area boxes outwards to whole pixels', () => {
    expect(
      computeMaskRects([{ height: 1.2, left: 1.3, top: 2.7, width: 1.6 }], 1, 8, 8)
    ).toStrictEqual([{ height: 2, left: 1, top: 2, width: 2 }]);
  });

  it('clamps boxes to the image bounds', () => {
    expect(
      computeMaskRects(
        [
          { height: 10, left: -2, top: -2, width: 3 },
          { height: 10, left: 6, top: 6, width: 10 },
        ],
        1,
        8,
        8
      )
    ).toStrictEqual([
      { height: 8, left: 0, top: 0, width: 1 },
      { height: 2, left: 6, top: 6, width: 2 },
    ]);
  });

  it('ignores invalid scales, non-finite coordinates, empty boxes, and off-canvas boxes', () => {
    const invalidBoxes = [{ height: 2, left: 1, top: 1, width: 2 }];

    expect(computeMaskRects(invalidBoxes, 0, 8, 8)).toStrictEqual([]);
    expect(computeMaskRects(invalidBoxes, -1, 8, 8)).toStrictEqual([]);
    expect(computeMaskRects(invalidBoxes, Number.NaN, 8, 8)).toStrictEqual([]);
    expect(computeMaskRects(invalidBoxes, Number.POSITIVE_INFINITY, 8, 8)).toStrictEqual([]);
    expect(computeMaskRects(invalidBoxes, 1, Number.NaN, 8)).toStrictEqual([]);
    expect(computeMaskRects(invalidBoxes, 1, 8, Number.POSITIVE_INFINITY)).toStrictEqual([]);
    expect(
      computeMaskRects([{ height: 2, left: Number.NaN, top: 0, width: 2 }], 1, 8, 8)
    ).toStrictEqual([]);
    expect(computeMaskRects([{ height: 2, left: 0, top: 0, width: 0 }], 1, 8, 8)).toStrictEqual([]);
    expect(computeMaskRects([{ height: -2, left: 0, top: 0, width: 2 }], 1, 8, 8)).toStrictEqual(
      []
    );
    expect(computeMaskRects([{ height: 2, left: -5, top: 0, width: 2 }], 1, 8, 8)).toStrictEqual(
      []
    );
    expect(computeMaskRects([{ height: 2, left: 9, top: 0, width: 2 }], 1, 8, 8)).toStrictEqual([]);
  });
});

const fakeCanvas = (
  width: number,
  height: number,
  options: { failEncode?: boolean } = {}
): { canvas: MaskCanvas; context: MaskContext & { fillRects: number[][]; fillStyle: string } } => {
  const fillRects: number[][] = [];
  const context = {
    fillRects,
    fillStyle: '',
    fillRect: (x: number, y: number, w: number, h: number) => {
      fillRects.push([x, y, w, h]);
    },
  };

  return {
    canvas: {
      context,
      height,
      toPngDataUrl: () =>
        options.failEncode
          ? Promise.reject(new Error('cannot encode'))
          : Promise.resolve('data:image/png;base64,bWFza2Vk'),
      width,
    },
    context,
  };
};

describe('masked screenshot data URLs', () => {
  it('returns the input data URL without opening a canvas when there are no boxes', async () => {
    const openCanvas = vi.fn(() => Promise.reject(new Error('open must not run')));

    const result = await maskScreenshotDataUrl(
      { boxes: [], dataUrl: DATA_URL, mediaType: 'image/png', scale: 2 },
      { openCanvas }
    );

    expect(result).toStrictEqual({ dataUrl: DATA_URL, ok: true });
    expect(openCanvas).not.toHaveBeenCalled();
  });

  it('reports a decode failure without returning a data URL', async () => {
    const result = await maskScreenshotDataUrl(
      {
        boxes: [{ height: 10, left: 0, top: 0, width: 10 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      },
      { openCanvas: () => Promise.reject(new Error('broken image')) }
    );

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
  });

  it('reports an encode failure without returning a data URL', async () => {
    const { canvas } = fakeCanvas(4, 4, { failEncode: true });

    const result = await maskScreenshotDataUrl(
      {
        boxes: [{ height: 1, left: 0, top: 0, width: 1 }],
        dataUrl: DATA_URL,
        mediaType: 'image/png',
        scale: 1,
      },
      { openCanvas: () => Promise.resolve(canvas) }
    );

    expect(result).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(result).not.toHaveProperty('dataUrl');
  });

  it('paints the computed rects opaque black and returns the encoded PNG', async () => {
    const { canvas, context } = fakeCanvas(8, 8);

    const result = await maskScreenshotDataUrl(
      {
        boxes: [{ height: 1, left: 1, top: 1, width: 1 }],
        dataUrl: DATA_URL,
        mediaType: 'image/jpeg',
        scale: 2,
      },
      { openCanvas: () => Promise.resolve(canvas) }
    );

    expect(result).toStrictEqual({ dataUrl: 'data:image/png;base64,bWFza2Vk', ok: true });
    expect(context.fillStyle).toBe('#000');
    expect(context.fillRects).toStrictEqual([[2, 2, 2, 2]]);
  });

  it('closes the decoded bitmap on success and on failure with the default canvas', async () => {
    const close = vi.fn();
    const fillRect = vi.fn();
    let drawImage = vi.fn();
    const convertToBlob = vi.fn(() => Promise.resolve(new Blob([new Uint8Array([1, 2, 3])])));

    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ blob: () => Promise.resolve(new Blob()) }))
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.resolve({ close, height: 4, width: 4 }))
    );
    let hasContext = true;

    vi.stubGlobal(
      'OffscreenCanvas',
      vi.fn(function () {
        return {
          convertToBlob,
          getContext: () => (hasContext ? { drawImage, fillRect } : null),
        };
      })
    );

    const input = {
      boxes: [{ height: 1, left: 1, top: 1, width: 1 }],
      dataUrl: DATA_URL,
      mediaType: 'image/png',
      scale: 1,
    };

    const okResult = await maskScreenshotDataUrl(input);

    expect(okResult.ok).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fillRect).toHaveBeenCalledWith(1, 1, 1, 1);

    close.mockClear();
    convertToBlob.mockClear();
    hasContext = false;

    const noContextResult = await maskScreenshotDataUrl(input);

    expect(noContextResult).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(close).toHaveBeenCalledTimes(1);
    expect(convertToBlob).not.toHaveBeenCalled();

    close.mockClear();
    hasContext = true;
    drawImage = vi.fn(() => {
      throw new Error('cannot draw');
    });

    const drawFailureResult = await maskScreenshotDataUrl(input);

    expect(drawFailureResult).toStrictEqual({ error: MASK_FAILED_ERROR, ok: false });
    expect(close).toHaveBeenCalledTimes(1);
    expect(fillRect).toHaveBeenCalledTimes(1);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
